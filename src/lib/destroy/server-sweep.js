/**
 * Destroy backstop: the compose tiers' environment-owned server sweep. A scale
 * killed mid-migration leaves its blue-green replacement
 * (`${project}-${env}[-${role}]-new`) running in no Pulumi state, so after the
 * per-stack deletes this reads the server listing ONCE and deletes every server
 * of this environment still standing: a failed delete is a LEAK, a listing not
 * read whole is UNVERIFIED (`listServersDetailed`, never the soft-failing
 * `listServers`). Ownership is the labels alone (isEnvironmentOwnedServer),
 * never the name. Every server vibecarbon creates carries them (stackIdentity,
 * tests/unit/iac/server-create-timeouts-census.test.ts; buildReplacementServerArgs).
 * The k8s tiers have their own sweep (destroy.js sweepOrphanedServers).
 * Why: docs/decisions/2026-12-02-destroy-s-compose-sweep-takes-a-server-by-its-labels-never.md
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
 * @param {ReturnType<typeof import('./leak-ledger.js').createLeakLedger>} args.leaks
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
