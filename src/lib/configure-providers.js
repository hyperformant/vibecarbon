/**
 * Providers section of `vibecarbon configure` (see src/configure.js FEATURES[0]).
 *
 * Owner design (see
 * the providers-configure-env-local-credentials plan,
 * §B1/B2/B2a/B3): a single grouped sub-menu for
 * every cloud/DNS credential the CLI needs locally —
 *   Compute (every registered provider) → DNS (Cloudflare) → Docker Hub (info row)
 * — grouped by `PROVIDER_MENU` array order + hint prefixes (@clack/prompts has
 * no native grouped single-select).
 *
 * Compute entries are DERIVED from providers/index.js's `listProviders()` +
 * `getProviderClass()`, and every fact an entry uses is a provider static
 * (TOKEN_ENV, TOKEN_COMPANION_ENV, OBJECT_STORAGE_ENV, OBJECT_STORAGE_LABEL,
 * promptApiToken, promptObjectStorageCredentials), so a provider registered
 * there appears here without touching this file. Cloudflare (DNS)
 * has no registry entry of its own (it's not a compute/deploy provider), so
 * it's a static menu entry. Docker Hub is a pure informational row — its
 * credentials are operator-shell-level (DOCKER_HUB_USERNAME/TOKEN), outside
 * the project's .env.local store entirely (owner decision) — selecting it
 * never writes anything.
 *
 * Every credential this module resolves is `operator-secret` classified (see
 * config-registry.js) — `configure`'s write loop already derives `localOnly`
 * from `isOperatorKey()`, so returning a flat `{ ENV_KEY: value }` object
 * from `promptProviders` rides the standard write loop with no special
 * persistence contract, exactly like every other configure feature.
 */

import * as p from '@clack/prompts';
import { getApiToken as getCloudflareApiToken } from './cloudflare-guided-setup.js';
import { c, link } from './colors.js';
import { isSecretKey } from './config-registry.js';
import { envSummaryLines } from './env-summary.js';
import { readOperatorVar } from './operator-env.js';
import { getBootstrappedKeys } from './project.js';
import { getProviderClass, listProviders } from './providers/index.js';

// ============================================================================
// Per-entry summary
// ============================================================================

// Per-entry summary lines for the "already configured" note (promptProviders
// step 3). Hetzner is intentionally token-only in isConfigured (S3 is
// optional there), so its summary calls that out explicitly when unset.
function entrySummaryLines(env, entry) {
  const lines = envSummaryLines(env, entry.envKeys, isSecretKey);
  if (entry.id === 'hetzner' && !(env.HETZNER_ACCESS_KEY && env.HETZNER_SECRET_KEY)) {
    lines.push(c.dim('S3 credentials not set, needed for backups & uploads'));
  }
  return lines;
}

// ============================================================================
// Shell-override warning (A2 provenance)
// ============================================================================

// A key is a "shell override" when it's present in process.env but was NOT
// one bootstrapOperatorEnv() folded in from .env.local this run — i.e. the
// operator's shell/CI exported it, and that value wins over whatever (if
// anything) is saved in the project's store. Post-bootstrap, the provenance
// Set is the only way to tell those two cases apart.
function warnShellOverrides(entry) {
  const bootstrapped = getBootstrappedKeys();
  for (const key of entry.envKeys) {
    if (readOperatorVar(key).value && !bootstrapped.has(key)) {
      p.log.warn(`${key} is set in your shell and overrides what's saved to .env.local.`);
    }
  }
}

// ============================================================================
// Guided-prompt runners
// ============================================================================

async function runComputeEntry(Provider, storageKeys, projectName) {
  const token = await Provider.promptApiToken(projectName, { force: true, save: false });

  const vars = { [Provider.TOKEN_ENV]: token };

  // Multi-var credential seam (the Vultr `region` precedent, one level up):
  // TOKEN_COMPANION_ENV lists the companions a provider's token flow
  // collects with the token (Scaleway's SCALEWAY_ACCESS_KEY +
  // SCALEWAY_DEFAULT_PROJECT_ID travel with SCALEWAY_SECRET_KEY). The token
  // prompt already collected them into process.env (in-process coherence,
  // A2); without this fold they'd be silently dropped, since configure
  // passes save:false and persists only what run() returns.
  for (const key of Provider.TOKEN_COMPANION_ENV) {
    const value = readOperatorVar(key).value;
    if (value) vars[key] = value;
  }

  if (storageKeys.length === 2) {
    const wantStorage = await p.confirm({
      message: 'Also set up S3/Spaces keys now? (needed for backups & uploads)',
      initialValue: true,
    });
    // Ctrl-C here (isCancel) is treated the same as declining — this is an
    // optional follow-up to a compute token the operator already provided,
    // not a destructive or in-progress operation, so there's nothing to
    // abort back out of. A bare `no` falls through identically.
    if (!p.isCancel(wantStorage) && wantStorage) {
      const creds = await Provider.promptObjectStorageCredentials(projectName, {
        force: true,
        save: false,
      });
      vars[storageKeys[0]] = creds.accessKey;
      vars[storageKeys[1]] = creds.secretKey;
      // Optional third value, additive on the {accessKey, secretKey}
      // contract: a guided module returns `region` when the object-storage
      // region is part of the credential rather than derivable from the
      // compute region. Vultr is the only such provider today — its keys
      // are minted per subscription and a subscription is one cluster (see
      // vultr-guided-setup.js). Without this the operator would be
      // prompted for the cluster and have it silently dropped, since
      // configure passes save:false and persists only what run() returns.
      if (creds.region && Provider.S3_REGION_ENV) {
        vars[Provider.S3_REGION_ENV] = creds.region;
      }
    }
  }

  return vars;
}

// ============================================================================
// PROVIDER_MENU
// ============================================================================

function buildComputeEntries() {
  return listProviders().map(({ id }) => {
    const Provider = getProviderClass(id);
    // Multi-var credential companions (see runComputeEntry's
    // TOKEN_COMPANION_ENV fold), part of the entry's env surface for
    // summaries + overrides.
    const extraKeys = Provider.TOKEN_COMPANION_ENV;
    // The object-storage pair, unless the token flow already collects it
    // (Scaleway: one IAM pair signs compute and S3, so nothing more to offer).
    const tokenKeys = [Provider.TOKEN_ENV, ...extraKeys];
    const storageKeys = Provider.OBJECT_STORAGE_ENV.every((k) => tokenKeys.includes(k))
      ? []
      : Provider.OBJECT_STORAGE_ENV;
    const label = Provider.NAME;

    return {
      id,
      label,
      hint: storageKeys.length
        ? `Compute · API token + ${Provider.OBJECT_STORAGE_LABEL} credentials`
        : extraKeys.length > 0
          ? 'Compute · API key set (S3 reuses the same keys)'
          : 'Compute · API token',
      envKeys: [Provider.TOKEN_ENV, ...extraKeys, ...storageKeys],
      isConfigured: (env) => {
        const hasToken = Boolean(env[Provider.TOKEN_ENV]);
        // DO's Spaces keys are load-bearing for the tiers it supports (no
        // separate object-storage story), so it's only "configured" with
        // both; Hetzner's S3 is optional (backups/uploads only) — token
        // alone counts, and the summary notes S3 is unset (OWNER-PINNED
        // asymmetry, not an oversight). A provider with TOKEN_COMPANION_ENV
        // (Scaleway's triple) is only configured when the WHOLE set is
        // present — a partial triple fails at deploy start by design
        // (buildIacEnv), so advertising it as configured would lie.
        if (id === 'digitalocean') {
          return hasToken && storageKeys.every((k) => Boolean(env[k]));
        }
        return hasToken && extraKeys.every((k) => Boolean(env[k]));
      },
      run: (projectName) => runComputeEntry(Provider, storageKeys, projectName),
    };
  });
}

const cloudflareEntry = {
  id: 'cloudflare',
  label: 'Cloudflare',
  hint: 'DNS · API token (Hetzner DNS reuses your Hetzner compute token)',
  envKeys: ['CLOUDFLARE_API_TOKEN'],
  isConfigured: (env) => Boolean(env.CLOUDFLARE_API_TOKEN),
  run: async (projectName) => {
    const token = await getCloudflareApiToken(projectName, { force: true, save: false });
    return { CLOUDFLARE_API_TOKEN: token };
  },
};

// Informational row, not a per-project credential (OWNER-PINNED): Docker Hub
// creds are operator-shell-level, outside the .env.local store entirely.
// isConfigured is always false (nothing here is ever "configured" in the
// project's store) and run() writes nothing.
const dockerHubEntry = {
  id: 'docker-hub',
  label: 'Docker Hub',
  hint: 'Registry · env var only, operator-level (not stored here)',
  envKeys: [],
  isConfigured: () => false,
  run: async () => {
    p.note(
      [
        'Docker Hub credentials are operator-level, not project-level, ',
        'they live in your shell/CI env, never in .env.local.',
        '',
        `Export ${c.bold('DOCKER_HUB_USERNAME')} and ${c.bold('DOCKER_HUB_TOKEN')} in your`,
        'shell (or CI secrets, or tests/.env.e2e for e2e runs).',
        '',
        `${c.bold('Create a token:')} ${c.boldCyanUnderline(link('https://hub.docker.com/settings/security'))}`,
      ].join('\n'),
      'Docker Hub: informational',
    );
    return {};
  },
};

/** Grouped provider menu: Compute → DNS → Docker Hub (info row). */
export const PROVIDER_MENU = [...buildComputeEntries(), cloudflareEntry, dockerHubEntry];

// ============================================================================
// promptProviders — the Providers feature's promptFn (see configure.js)
// ============================================================================

/**
 * `promptFn` for the "Providers" configure feature. Returns a flat
 * `{ ENV_KEY: value, … }` object riding the standard write loop (values are
 * all operator-secret keys, so `configure`'s loop writes them `.env.local`
 * only), or `null` on cancel/decline. Values are never logged.
 *
 * @param {Record<string, string>} env - Current `.env.local` snapshot.
 * @param {{ projectConfig?: { projectName?: string } }} [ctx]
 * @returns {Promise<Record<string, string>|null>}
 */
export async function promptProviders(env, ctx = {}) {
  const projectName = ctx.projectConfig?.projectName;

  const selected = await p.select({
    message: 'Which provider?',
    options: PROVIDER_MENU.map((entry) => ({
      value: entry.id,
      label: entry.isConfigured(env) ? `${entry.label} ${c.success('✓ configured')}` : entry.label,
      hint: entry.hint,
    })),
  });
  if (p.isCancel(selected)) return null;

  const entry = PROVIDER_MENU.find((e) => e.id === selected);

  warnShellOverrides(entry);

  if (entry.isConfigured(env)) {
    const lines = entrySummaryLines(env, entry);
    p.note(
      lines.length ? lines.join('\n') : c.dim('(configured)'),
      `${entry.label}: current settings`,
    );

    const overwrite = await p.confirm({
      message: `${entry.label} is already configured. Re-configure and overwrite these settings?`,
      initialValue: false,
    });
    if (p.isCancel(overwrite) || !overwrite) return null;
  }

  return entry.run(projectName);
}
