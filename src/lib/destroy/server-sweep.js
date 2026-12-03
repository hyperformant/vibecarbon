/**
 * DESTROY BACKSTOP: the compose tiers' environment-owned server sweep.
 *
 * The compose tiers reap each stack's server by its recorded id, else by its
 * stack's name (destroyComposeTier). `scale` makes a server neither knows: its
 * blue-green replacement, created outside Pulumi under a temporary
 * `${project}-${env}[-${role}]-new` name and renamed only at the end of a
 * successful migration. A scale killed in between leaves it running, in no
 * Pulumi state. Live receipt (2026-08-10, all-provider orphan audit): a killed
 * mid-scale compose-ha run left `<project>-e2-primary-new` and
 * `<project>-e2-standby-new` running, and the next destroy printed "No leaked
 * resources" with both in the listing it had just read.
 *
 * So after the per-stack deletes, this reads the provider's server listing
 * ONCE and accounts for every server still standing that belongs to this
 * environment. Anything found is deleted; a delete that fails is a LEAK; a
 * listing that could not be read in full is UNVERIFIED.
 *
 * Ownership is the labels alone (isEnvironmentOwnedServer), never the name.
 * Names are `<project>-<env>...`, and hyphens make two pairs one name: project
 * `a-b` env `c` and project `a` env `b-c` both make `a-b-c`, and a server made
 * by hand can carry any name (#651). Every server vibecarbon creates carries
 * the labels: the Pulumi programs through stackIdentity
 * (tests/unit/iac/server-create-timeouts-census.test.ts) and scale's
 * replacement through buildReplacementServerArgs.
 *
 * The k8s tiers have their own label-only sweep (destroy.js's
 * sweepOrphanedServers).
 *
 * `listServersDetailed`, never `listServers`: the latter soft-fails to `[]`,
 * and "the account is empty" and "we could not read the account" must not
 * render as the same verdict (PR #236's principle, applied here).
 */

import { tierOrNull } from '../deploy/tier-registry.js';
import { describeResource } from './leak-ledger.js';
import { retryDestroyCommand } from './retry-command.js';

/**
 * The values this environment's servers can carry in their `environment`
 * label. compose-ha runs one Pulumi stack per node and labels each with its
 * stack (`e2-primary`, `e2-standby`); scale's replacement is labelled with the
 * plain environment (`e2`, buildReplacementServerArgs), and keeps it after its
 * rename. A compose server, Pulumi's or scale's, carries the plain environment.
 *
 * @param {{environment: string, deployMode?: string}} args
 * @returns {string[]}
 */
function environmentLabelValues({ environment, deployMode }) {
  if (tierOrNull({ deployMode }) === 'compose-ha') {
    return [environment, `${environment}-primary`, `${environment}-standby`];
  }
  return [environment];
}

/**
 * Does this server belong to the environment being destroyed? Only by its
 * labels: `managed-by=vibecarbon`, this project, and one of this
 * environment's label values. A server without them is never this
 * environment's, whatever its name (see the header).
 *
 * The decoded labels are compared to `labelValue(key, raw)`, the provider's
 * hook: Linode squeezes a tag past 50 characters, so a long project name is
 * stored as its squeezed value.
 *
 * @param {Record<string, string>} labels - provider.serverLabels(server)
 * @param {{projectName: string, environment: string, deployMode?: string,
 *   labelValue: (key: string, value: string) => string}} args
 * @returns {boolean}
 */
function isEnvironmentOwnedServer(labels, { projectName, environment, deployMode, labelValue }) {
  if (!projectName || !environment) return false;
  return (
    labels['managed-by'] === 'vibecarbon' &&
    labels.project === labelValue('project', projectName) &&
    environmentLabelValues({ environment, deployMode })
      .map((value) => labelValue('environment', value))
      .includes(labels.environment)
  );
}

/**
 * Sweep every server still standing that belongs to `environment`.
 *
 * @param {object} args
 * @param {object} args.provider - provider instance (listServersDetailed,
 *   deleteServer, serverName, serverLabels, serverRegion, labelValue)
 * @param {ReturnType<import('./leak-ledger.js').createLeakLedger>} args.leaks
 * @param {string} args.projectName
 * @param {string} args.environment
 * @param {{purgeBackups?: boolean}} [args.args] - this destroy's flags, for
 *   the retry line (retryDestroyCommand).
 * @param {string} [args.deployMode] - selects the environment LABEL family
 *   (compose-ha's Pulumi nodes are labelled with the per-stack env).
 * @param {Array<string|number>} [args.alreadyHandledIds] - ids this destroy has
 *   already deleted. Provider listings lag their own deletes, so a row that is
 *   already accounted for must not be re-deleted (noisy) or reported (false).
 * @param {string} [args.providerName] - display name for hints.
 * @param {(message: string) => void} [args.onProgress]
 * @returns {Promise<{deleted: string[], scanned: boolean}>}
 */
export async function sweepEnvironmentServers({
  provider,
  leaks,
  projectName,
  environment,
  args,
  deployMode,
  alreadyHandledIds = [],
  providerName = 'provider',
  onProgress = () => {},
}) {
  const scope = `${projectName}-${environment}`;
  // A server line keeps the environment's entry (ENTRY_KEEP_BY_CLASS in
  // destroy.js), so the re-run this offers can run, and it runs this sweep.
  const consoleHint =
    `Run \`${retryDestroyCommand(environment, args)}\` again to retry: the environment stays in ` +
    `.vibecarbon/state.json, and the re-run looks for this environment's servers again. Or delete it ` +
    `in the ${providerName} console: a server left by a killed \`vibecarbon scale\` is ` +
    'outside Pulumi state, and its name blocks the next deploy with "name is already used".';

  let listing;
  try {
    listing = await provider.listServersDetailed();
  } catch (error) {
    leaks.unverified({
      resourceClass: 'server',
      resource: `environment-server sweep: ${scope}`,
      reason: `server listing failed: ${error.message}, servers left behind by a killed scale or a partial provision cannot be ruled out`,
      hint: consoleHint,
    });
    return { deleted: [], scanned: false };
  }

  const { items = [], complete } = listing ?? {};
  const handled = new Set(alreadyHandledIds.map((id) => String(id)));
  const survivors = items.filter(
    (server) =>
      !handled.has(String(server.id)) &&
      isEnvironmentOwnedServer(provider.serverLabels(server), {
        projectName,
        environment,
        deployMode,
        labelValue: (key, value) => provider.labelValue(key, value),
      }),
  );

  if (survivors.length === 0) {
    if (!complete) {
      // An empty result off a truncated walk is not evidence of an empty
      // account — it is the absence of evidence, and the ledger says so.
      leaks.unverified({
        resourceClass: 'server',
        resource: `environment-server sweep: ${scope}`,
        reason:
          'the server listing came back incomplete, so "no surviving servers" could not be established',
        hint: consoleHint,
      });
    }
    return { deleted: [], scanned: Boolean(complete) };
  }

  const deleted = [];
  for (const server of survivors) {
    // By serverName: Vultr and Linode keep the name in `label`, and a raw
    // `server.name` read "id 123" there (the k8s sweep printed "undefined",
    // e2e run 46477456182).
    const name = provider.serverName(server);
    onProgress(`Deleting surviving server: ${name || `id ${server.id}`}`);
    try {
      await provider.deleteServer(server.id, {
        waitUntilGone: true,
        onLeftover: (line) => leaks.leak(line),
      });
      deleted.push(name ?? String(server.id));
    } catch (error) {
      leaks.leak({
        resourceClass: 'server',
        resource: describeResource({
          name,
          id: server.id,
          region: provider.serverRegion(server),
        }),
        reason: `surviving environment server: delete failed: ${error.message}`,
        hint: consoleHint,
      });
    }
  }
  return { deleted, scanned: Boolean(complete) };
}
