/**
 * Shared e2e environment setup — the single source of truth for everything
 * the harness establishes before it (or any `vibecarbon` child it spawns)
 * touches the network.
 *
 * TWO CONSUMERS, ONE SETUP:
 *   - `tests/e2e/runner.ts`     — full lifecycle runs (`pnpm test:e2e*`)
 *   - `scripts/iter-step.js`    — Pattern-2 single-step iteration against a
 *                                 kept rig
 *
 * Before this module existed, iter-step hand-rolled a subset of the runner's
 * child env and inherited none of its process-level setup. The gap was not
 * theoretical: an iter-step `deploy` against a kept rig failed its public
 * health probe purely because it lacked the runner's staging-CA handling,
 * and every iter-step run silently used PRODUCTION Let's Encrypt (5 certs /
 * week / identifier) instead of staging. Both consumers now call
 * `setupE2EEnv()`, then `detectRunnerCidr()` once, then `e2eCliEnv()` per
 * child, so a change here reaches both by construction rather than by
 * remembering to copy it.
 *
 * PLAIN JS ON PURPOSE: `scripts/iter-step.js` runs under bare `node`, which
 * cannot import a `.ts` module. Types live in JSDoc; `tsconfig.e2e.json` sets
 * `allowJs: true`, so the TypeScript runner imports this unchanged.
 */

import { randomBytes, X509Certificate } from 'node:crypto';
import dns from 'node:dns';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import tls from 'node:tls';
import { applyNetworkDefaults } from '../../../src/lib/net-defaults.js';
import { fileURLToPath } from 'node:url';
import { pmScrubbedEnv } from '../../_shared/pm-env.js';
import { loadE2EEnvFile } from './e2e-env-file.js';

/** Repo root, resolved from this file (tests/e2e/utils/ → 3 up). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Vendored Let's Encrypt STAGING roots — see the header of that file. */
export const STAGING_CA_BUNDLE = join(
  REPO_ROOT,
  'tests',
  'e2e',
  'certs',
  'letsencrypt-staging-roots.pem',
);

/**
 * Force every deploy in the harness onto Let's Encrypt's staging ACME server.
 * Production LE caps at 5 certs / week / identifier and the matrix re-uses the
 * same {e3,e4}.appcarbon.dev names every run — by the 6th run the cert never
 * issues, the public probe times out, and the deploy fails (observed
 * 2026-04-26 matrix #8 k8s-ha: restore-redeploy stuck 20 min on TRAEFIK
 * DEFAULT CERT until probe timeout). Staging allows 30k/account/week.
 *
 * Read by:
 *   - src/lib/deploy/k8s/k3s.js → patches the Certificate's issuerRef to
 *     `letsencrypt-staging` (the ClusterIssuer already ships in
 *     cert-manager-resources).
 *   - src/lib/deploy/public-domain-probe.js probeTrustStore → adds the
 *     vendored staging roots to every deploy probe's trust store (the
 *     health and TLS gates, src/lib/deploy/effects/gates.js).
 */
export const ACME_STAGING_DIRECTORY = 'https://acme-staging-v02.api.letsencrypt.org/directory';

/** Let's Encrypt production directory: opt-in via E2E_ACME_CA=production. */
export const ACME_PRODUCTION_DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';

/**
 * THE one place the e2e harness chooses its CA. `E2E_ACME_CA` is `staging`
 * (default) or `production`; production exists for days when LE staging is
 * down (planned maintenance resets its directory connections) and is subject
 * to LE rate limits: 50 certificates per registered domain per week, 5
 * duplicates. Every consumer (compose `.env`, the k8s issuer choice the CLI
 * derives from ACME_CA_SERVER, trust-store wiring, preflight, check messages)
 * reads this, so none of them hard-codes a URL.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ca: 'staging'|'production', staging: boolean, directory: string, label: string }}
 */
export function resolveE2EAcmeCa(env = process.env) {
  const raw = String(env.E2E_ACME_CA ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'staging') {
    return { ca: 'staging', staging: true, directory: ACME_STAGING_DIRECTORY, label: "Let's Encrypt staging" };
  }
  if (raw === 'production') {
    return {
      ca: 'production',
      staging: false,
      directory: ACME_PRODUCTION_DIRECTORY,
      label: "Let's Encrypt production",
    };
  }
  // Its name only: the value may come from tests/.env.e2e, which holds secrets.
  throw new Error('E2E_ACME_CA must be "staging" (the default) or "production".');
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/**
 * `NODE_EXTRA_CA_CERTS` as Node saw it when THIS process booted — captured at
 * module load, before anything below reassigns it.
 *
 * Node reads that variable exactly once during process init, so its value here
 * is the only evidence of whether this process's own sockets already trust the
 * staging roots. Needed because `tls.getCACertificates()` (the other way to
 * check) only exists on Node >= 22.15, while the `pnpm test:e2e*` scripts set
 * the variable on every version.
 */
const STARTUP_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS;

/** Reset hook for unit tests — see `resetStagingTrustCacheForTests`. */
let inProcessTrustApplied = false;

/**
 * Read the vendored staging roots as individual PEM blocks.
 *
 * The bundle carries `#` provenance comments between blocks (OpenSSL and
 * Node's `NODE_EXTRA_CA_CERTS` loader both skip them), but
 * `tls.setDefaultCACertificates()` wants one certificate per array entry —
 * hence the split rather than passing the file wholesale.
 *
 * @param {string} [bundlePath]
 * @returns {string[]} One PEM-encoded certificate per entry.
 */
export function readStagingRootPems(bundlePath = STAGING_CA_BUNDLE) {
  const raw = readFileSync(bundlePath, 'utf-8');
  const blocks = raw.match(PEM_BLOCK);
  if (!blocks || blocks.length === 0) {
    throw new Error(`No PEM certificates found in staging CA bundle: ${bundlePath}`);
  }
  return blocks;
}

/**
 * Trust the Let's Encrypt staging roots — WITHOUT disabling TLS verification.
 *
 * Replaces the harness's former `NODE_TLS_REJECT_UNAUTHORIZED = '0'`, which
 * turned verification off process-wide and therefore also made a rig serving
 * a self-signed / expired / wrong-host certificate pass silently — the exact
 * class of misconfiguration these tests exist to catch. Adding four specific
 * roots keeps verification ON: staging chains validate, everything else still
 * fails.
 *
 * Two layers, because Node reads `NODE_EXTRA_CA_CERTS` exactly once at
 * process startup (verified empirically on Node 24.9: assigning
 * `process.env.NODE_EXTRA_CA_CERTS` at runtime has NO effect on this
 * process's own TLS):
 *
 *   1. `process.env.NODE_EXTRA_CA_CERTS` — for CHILD processes. Every
 *      `vibecarbon` CLI the harness spawns inherits it and starts with the
 *      staging roots already in its trust store.
 *   2. `tls.setDefaultCACertificates()` — for THIS process. Covers the
 *      runner's own in-process TLS (any in-process HTTPS or WebSocket client,
 *      any bare `fetch`) when the env var wasn't already set at startup,
 *      e.g. `tsx tests/e2e/runner.ts` invoked directly rather than through
 *      the `pnpm test:e2e*` scripts (which do set it).
 *
 * If an operator already exported `NODE_EXTRA_CA_CERTS` (corporate MITM CA,
 * etc.) we merge rather than clobber: Node accepts only ONE path in that
 * variable, so both bundles are concatenated into a temp file (named uniquely
 * per call, so concurrent harness processes can't clobber each other) and the
 * variable is pointed at that.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env] Env object to mutate (default `process.env`).
 * @param {string} [opts.bundlePath] Override the vendored bundle (tests).
 * @param {boolean} [opts.applyInProcess] Set false to skip layer 2 — used by
 *   unit tests that assert on the env plumbing without mutating this
 *   process's global CA store.
 * @param {(msg: string) => void} [opts.warn] Warning sink (default `console.warn`).
 * @returns {{ bundlePath: string, caCertsPath: string, merged: boolean,
 *            trustedAtStartup: boolean, appliedInProcess: boolean, rootCount: number }}
 */
export function trustLetsEncryptStagingRoots(opts = {}) {
  const {
    env = process.env,
    bundlePath = STAGING_CA_BUNDLE,
    applyInProcess = true,
    warn = (msg) => console.warn(msg),
  } = opts;

  if (!existsSync(bundlePath)) {
    throw new Error(
      `Let's Encrypt staging CA bundle missing: ${bundlePath}\n` +
        `The e2e harness cannot verify staging certificates without it. ` +
        `Restore it from git (tests/e2e/certs/) — do NOT work around this by ` +
        `setting NODE_TLS_REJECT_UNAUTHORIZED.`,
    );
  }

  const roots = readStagingRootPems(bundlePath);

  // --- Layer 1: env var for child processes -------------------------------
  const existing = env.NODE_EXTRA_CA_CERTS;
  let caCertsPath = bundlePath;
  let merged = false;
  if (existing && resolve(existing) !== resolve(bundlePath)) {
    if (existsSync(existing)) {
      // Node honours a single path only — concatenate so the operator's own
      // trust anchors survive alongside ours.
      //
      // Unique per call, NOT a fixed filename: a full matrix run and an
      // `iter-step.js` run against a kept rig are routinely in flight at the
      // same time on one machine, and a shared path means whichever process
      // writes last defines what the other's children trust (or, worse, they
      // interleave mid-write and both read a truncated bundle). Left in
      // tmpdir() for the process lifetime — children read it lazily at their
      // own startup, so it cannot be unlinked on our way out.
      caCertsPath = join(
        tmpdir(),
        `vibecarbon-e2e-ca-bundle-${process.pid}-${randomBytes(4).toString('hex')}.pem`,
      );
      writeFileSync(
        caCertsPath,
        `${readFileSync(existing, 'utf-8')}\n${readFileSync(bundlePath, 'utf-8')}`,
      );
      merged = true;
    } else {
      // The variable's name only, never its value: everything this reads
      // from the env may have come from tests/.env.e2e, which holds secrets.
      warn(
        "[e2e-env] NODE_EXTRA_CA_CERTS names a file that doesn't exist, so it's replaced " +
          "with the Let's Encrypt staging bundle. Point it at a real CA file to keep your own roots.",
      );
    }
  }
  env.NODE_EXTRA_CA_CERTS = caCertsPath;

  // Whether THIS process already had the roots when it started — either
  // because Node booted with the variable pointing at our bundle (the `pnpm
  // test:e2e*` scripts), or because the store demonstrably contains them.
  const trustedAtStartup =
    (Boolean(STARTUP_CA_CERTS) && resolve(String(STARTUP_CA_CERTS)) === resolve(bundlePath)) ||
    hasStagingRoots(roots);

  // --- Layer 2: in-process trust ------------------------------------------
  let appliedInProcess = false;
  if (applyInProcess && !trustedAtStartup && !inProcessTrustApplied) {
    // Still reachable despite `engines.node: ">=24.15.0"` — engines is advisory
    // (no `engine-strict` anywhere), so a contributor on Node 22 hits this
    // branch. Keep the fallback.
    if (typeof tls.setDefaultCACertificates === 'function') {
      const current =
        typeof tls.getCACertificates === 'function' ? tls.getCACertificates('default') : [];
      tls.setDefaultCACertificates([...current, ...roots]);
      appliedInProcess = true;
      inProcessTrustApplied = true;
    } else {
      warn(
        `[e2e-env] This Node (${process.version}) has no tls.setDefaultCACertificates(), and ` +
          `NODE_EXTRA_CA_CERTS was not set at startup — in-process TLS checks will reject ` +
          `Let's Encrypt staging certificates. Run via 'pnpm test:e2e' (which sets the ` +
          `variable) or export NODE_EXTRA_CA_CERTS=${bundlePath} before invoking node.`,
      );
    }
  }

  return {
    bundlePath,
    caCertsPath,
    merged,
    trustedAtStartup,
    appliedInProcess,
    rootCount: roots.length,
  };
}

/**
 * True when every PEM in `roots` is already present in this process's default
 * CA set. Compared by raw DER (via `X509Certificate.raw`) so re-encoded PEM
 * whitespace can't produce a false negative.
 *
 * @param {string[]} roots
 * @returns {boolean}
 */
function hasStagingRoots(roots) {
  if (typeof tls.getCACertificates !== 'function') return false;
  try {
    const present = new Set(
      tls.getCACertificates('default').map((pem) => new X509Certificate(pem).raw.toString('base64')),
    );
    return roots.every((pem) => present.has(new X509Certificate(pem).raw.toString('base64')));
  } catch {
    return false;
  }
}

/** Test-only: forget that in-process trust was applied. */
export function resetStagingTrustCacheForTests() {
  inProcessTrustApplied = false;
}

/**
 * Pin DNS resolution to Cloudflare + Google public resolvers.
 *
 * Scenarios destroy and recreate infrastructure constantly; the system
 * resolver caches NXDOMAIN for domains that no longer exist, which fails ALL
 * subsequent health checks and verification requests for the cache TTL.
 *
 * The harness makes its own connections, so it applies the CLI's network
 * defaults too. The bucket settle gate needs fully clean rounds, so a single
 * connect dropped by Node's default budget resets it: that alone failed a
 * healthy Hetzner bucket after 25 minutes.
 */
export function pinPublicDns() {
  try {
    applyNetworkDefaults();
    dns.setServers(['1.1.1.1', '8.8.8.8']);
  } catch {
    // setServers throws on an empty/invalid list — both are caller errors,
    // not runtime concerns. Fall through with whatever resolver is current.
  }
}

/**
 * Hard-disable any ssh-askpass / interactive password fallback for every
 * child ssh/scp the harness (and the CLI children it spawns) might invoke.
 * Mirrors the same guard in src/cli.js — see that file for the full why.
 * tl;dr: a single ssh callsite missing BatchMode=yes can pop a graphical
 * password dialog that hangs the entire matrix until the operator-run budget
 * fires, and the failure surfaces as some unrelated timeout ("k3s not ready",
 * "Canceled mid-step"). These three env vars make that impossible regardless
 * of any individual ssh's flags.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
function disableSshAskpass(env = process.env) {
  env.SSH_ASKPASS_REQUIRE = 'never';
  env.SSH_ASKPASS = '/bin/false';
  delete env.DISPLAY;
}

/**
 * Everything the e2e harness establishes at process level, in one call.
 * Idempotent — safe to call more than once.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {boolean} [opts.applyInProcess]
 * @param {(msg: string) => void} [opts.warn]
 * @returns {{ envFileKeys: string[], tls: ReturnType<typeof trustLetsEncryptStagingRoots> | null }}
 */
export function setupE2EEnv(opts = {}) {
  const { env = process.env, applyInProcess = true, warn = (msg) => console.warn(msg) } = opts;

  // Fold tests/.env.e2e (gitignored operator token file — see
  // tests/.env.e2e.example) into the env before any token is read. Real env
  // wins: a key already exported in the shell or set by CI (GitHub
  // Environments) is left untouched. Missing file is a no-op.
  const envFileKeys = [...loadE2EEnvFile(join(REPO_ROOT, 'tests', '.env.e2e'), env)];

  pinPublicDns();
  disableSshAskpass(env);
  const acme = resolveE2EAcmeCa(env);
  env.ACME_CA_SERVER = acme.directory;

  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    // Inherited from the operator's shell, not from us. Say so loudly: with
    // verification off, a rig serving a bogus certificate passes silently and
    // the suite's cert coverage is worthless.
    warn(
      `[e2e-env] NODE_TLS_REJECT_UNAUTHORIZED is set to "0" in your ` +
        `environment. TLS verification is DISABLED process-wide, so ` +
        `certificate misconfigurations on the rig will NOT be caught. Unset ` +
        `it — the harness trusts the Let's Encrypt staging roots explicitly.`,
    );
  }

  // Production chains validate against the system store: no extra roots.
  const tlsInfo = acme.staging ? trustLetsEncryptStagingRoots({ env, warn, applyInProcess }) : null;

  return { envFileKeys, tls: tlsInfo };
}

/**
 * This machine's public address as a single-host CIDR (`/32`, or `/128` for
 * IPv6): the only source the e2e deploys open SSH (22) and the k8s API (6443)
 * to. Every e2e entry point calls this once per run, before its first CLI
 * child, and hands the result to `e2eCliEnv`.
 *
 * It uses the product's own detector and formatter (src/lib/operator-ip.js),
 * so the harness takes the address a customer's CLI would take. Loaded lazily
 * so the modules that only build a child env never pull in the provider
 * classes behind it.
 *
 * Throws, naming what failed, when the address cannot be detected: an e2e run
 * with no address to scope the firewall to does not start, the same way the
 * infra preflight stops a run before it provisions anything.
 *
 * @param {object} [opts]
 * @param {() => Promise<{ip: string, version: 4|6}>} [opts.detect] The
 *   detector (tests). Default: the product's `detectOperatorIp`.
 * @returns {Promise<string>} e.g. `203.0.113.7/32`
 */
export async function detectRunnerCidr(opts = {}) {
  const { detectOperatorIp, cidrFromIp } = await import('../../../src/lib/operator-ip.js');
  const detect = opts.detect ?? (() => detectOperatorIp());
  let found;
  try {
    found = await detect();
  } catch (err) {
    throw new Error(
      `Cannot detect this machine's public address, so the e2e firewall has nothing to ` +
        `open SSH and the k8s API to (${err instanceof Error ? err.message : String(err)}). ` +
        `Every e2e deploy admits only the address of the machine running it, as a ` +
        `customer's firewall admits only theirs. Check that https://api.ipify.org or ` +
        `https://icanhazip.com answers from here, then run again.`,
    );
  }
  const cidr = cidrFromIp(found.ip, found.version);
  assertHostCidr(cidr, 'the detected address');
  return cidr;
}

/**
 * Throw unless `cidr` names exactly one host: an IPv4 address with `/32` or
 * an IPv6 address with `/128`. This is what keeps a world-open `0.0.0.0/0`
 * (or any wider range) out of an e2e firewall.
 *
 * @param {unknown} cidr
 * @param {string} what Names the value in the error.
 */
function assertHostCidr(cidr, what) {
  const [addr, bits, ...rest] = String(cidr ?? '').split('/');
  const host =
    rest.length === 0 && ((isIPv4(addr) && bits === '32') || (isIPv6(addr) && bits === '128'));
  if (!host) {
    throw new Error(
      `${what} must be one host address (a.b.c.d/32 or an IPv6 address with /128), got ` +
        `"${String(cidr ?? '')}". E2E opens SSH and the k8s API to the machine running it ` +
        `and nothing wider.`,
    );
  }
}

/**
 * Passphrase variables an e2e child must not inherit: the project's own
 * (each scenario's `create` makes one) and the two Pulumi spellings a shell
 * export for another project would put ahead of it.
 */
const INHERITED_STATE_PASSPHRASE_KEYS = [
  'VIBECARBON_STATE_PASSPHRASE',
  'PULUMI_CONFIG_PASSPHRASE',
  'PULUMI_CONFIG_PASSPHRASE_FILE',
];

/**
 * Env for a spawned `vibecarbon` CLI child.
 *
 * Shared by `runCli` (tests/e2e/utils/cli-runner.ts) and
 * `scripts/iter-step.js` so a step iterated against a kept rig runs under the
 * same env as the same step inside a full lifecycle run.
 *
 * Precedence: defaults < process.env < pins < `extra`. The real environment
 * overriding a default is deliberate (an operator can turn perf logging off
 * from the shell); per-call `extra` wins over both. VIBECARBON_API_BASE and
 * ALLOWED_SSH_IPS are PINS, set after the inherited spread, so a shell export
 * can neither send a child's telemetry at production nor open its firewall
 * wider than this machine; see their comments below.
 *
 * @param {Record<string, string | undefined>} [extra] Per-call overrides.
 *   ALLOWED_SSH_IPS is refused here: pass `runnerCidr` instead.
 * @param {NodeJS.ProcessEnv} [base] Env to inherit (default `process.env`).
 * @param {object} [opts]
 * @param {string} [opts.provider] The scenario's compute provider. Only
 *   'hetzner' gets `HCLOUD_TOKEN`; for any other value (or none) an inherited
 *   `HCLOUD_TOKEN` is stripped so one cloud's token never rides into another's run.
 * @param {string} [opts.runnerCidr] REQUIRED: this machine's public address
 *   as one host CIDR, from `detectRunnerCidr()` at the entry point. Missing,
 *   or anything wider than one host, throws.
 * @returns {Record<string, string>}
 */
export function e2eCliEnv(extra = {}, base = process.env, opts = {}) {
  const { provider, runnerCidr } = opts;
  // H-2: e2e deploys run with -y, which needs a populated operatorCidrs list
  // or ALLOWED_SSH_IPS. In CI (CI=true) the CLI does not detect the
  // operator's address itself (shouldAutoDetectOperatorIp in
  // src/lib/operator-ip.js), so this value IS the firewall's SSH (22) and
  // k8s API (6443) source list: the first deploy seeds operatorCidrs from it
  // and every later command keeps that list. A laptop run detects its own
  // address in the CLI too and gets the same /32.
  //
  // It used to be '0.0.0.0/0,::/0', which no customer runs. Linode hands
  // the same public IPs back to an account, and one of them reset sshd's key
  // exchange outside any restart, four times across two runs and three
  // different servers, while every other address reset only during its own
  // restart (runs 44623637422 and 44653733007, docs/mitigations.yml
  // ssh-transport-blips). Something on the internet keeps hitting that
  // address, and a world-open port 22 let it reach sshd. Scoped to the
  // runner, e2e sees what a customer's firewall lets through and nothing else.
  if (Object.hasOwn(extra ?? {}, 'ALLOWED_SSH_IPS')) {
    throw new Error(
      'e2eCliEnv: ALLOWED_SSH_IPS is not a per-call value. The firewall opens to the ' +
        'runnerCidr the entry point detected, and nothing else.',
    );
  }
  if (runnerCidr === undefined || runnerCidr === null || runnerCidr === '') {
    throw new Error(
      "e2eCliEnv: no runnerCidr. Every e2e entry point detects this machine's public " +
        'address once (detectRunnerCidr in tests/e2e/utils/e2e-env.js) and passes it here, ' +
        'so SSH and the k8s API open to that address only. There is no world-open fallback.',
    );
  }
  assertHostCidr(runnerCidr, 'e2eCliEnv runnerCidr');

  const env = {
    // VIBECARBON_PERF=1 turns on the [perf] stderr lines emitted by every
    // deploy sub-step (setupServer, buildImageOnServer, pullComposeImages,
    // composeUp, migrations, ...) so the e2e log captures per-stage
    // wall-clock timings. Off-by-default outside e2e.
    VIBECARBON_PERF: '1',
    // `create` infers the package manager from npm_config_user_agent, and this
    // harness is launched by `pnpm test:e2e` — so spreading the raw environment
    // made every e2e project pnpm-based. The matrix then never exercised the
    // npm default a customer actually gets, and the first real-infra run after
    // the npm template migration died in the pnpm path it should never have
    // been on (2026-07-31: `pnpm install --frozen-lockfile` in the generated
    // project's Dockerfile). Scrub it so the harness tests the default.
    // A scenario wanting pnpm/bun must pass `-pm` explicitly, which wins.
    ...pmScrubbedEnv(base),
    // AFTER the spread, because it must beat the inherited environment
    // rather than lose to it.
    //
    // VIBECARBON_API_BASE is the host the CLI sends its anonymous telemetry
    // and update check to. Pinned to a closed port, so a test child never
    // reports to production and a shell-exported value cannot send it there;
    // the calls fail fast and are swallowed.
    VIBECARBON_API_BASE: 'http://127.0.0.1:9',
    // A pin for the same reason: an inherited ALLOWED_SSH_IPS (a shell
    // export for another project) must not widen an e2e firewall.
    ALLOWED_SSH_IPS: runnerCidr,
    ...extra,
  };

  // Provider CLI token alias, per provider. `HCLOUD_TOKEN` is the Hetzner
  // CLI/SDK variable: a Hetzner scenario gets it (aliased from
  // HETZNER_API_TOKEN when absent, never overriding an explicit value) so an
  // iterated step sees the same child env as a lifecycle step. Every other
  // provider (or an unknown one) gets NONE: any inherited HCLOUD_TOKEN is
  // stripped, so a shell holding both clouds' tokens never hands Hetzner's to
  // a DigitalOcean child, and DO deploy children also receive no
  // DIGITALOCEAN_TOKEN so DO runs prove the customer path (B8-3, see
  // _run-lifecycle.ts).
  if (provider === 'hetzner') {
    if (!env.HCLOUD_TOKEN && env.HETZNER_API_TOKEN) {
      env.HCLOUD_TOKEN = env.HETZNER_API_TOKEN;
    }
  } else {
    delete env.HCLOUD_TOKEN;
  }

  // Each e2e project makes its own state passphrase. Dropped AFTER `extra`
  // is applied for the inherited names only: a scenario passing its own
  // VIBECARBON_STATE_PASSPHRASE explicitly keeps it.
  for (const key of INHERITED_STATE_PASSPHRASE_KEYS) {
    if (!(key in extra)) delete env[key];
  }

  // Drop undefined values — spawn() rejects them on some platforms.
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined));
}
