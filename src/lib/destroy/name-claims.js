import { listingWhole } from '../providers/base.js';

/**
 * Refuse a delete by name when another project's or environment's server
 * claims the same name. Hyphens make two pairs one name (project `a-b` env `c`
 * and project `a` env `b-c` both make `a-b-c-firewall`), and firewalls, VPCs
 * and SSH keys carry no owner of their own, so the owner is read off the
 * servers' `project`/`environment` labels (an autoscaler worker's `cluster`).
 * Only a live foreign claim stops a delete.
 * Why: docs/decisions/2026-12-02-destroy-sweeps-and-lookups-never-read-an-error-as-gone-or.md
 *
 * @param {object} provider - listServersDetailed, serverLabels, labelValue
 * @param {string} projectName
 * @param {string[]} stackEnvs - the environments (Pulumi stacks) being destroyed
 * @param {string} what - what the caller is about to delete, for the message
 * @returns {Promise<void>}
 * @throws when a foreign server claims the name, or the servers cannot be read whole
 */
export async function assertNoForeignNameClaim(provider, projectName, stackEnvs, what) {
  const servers = listingWhole(await provider.listServersDetailed(), 'server');
  for (const server of servers) {
    const labels = provider.serverLabels(server);
    for (const env of stackEnvs) {
      const name = `${projectName}-${env}`;
      const claimed =
        labels.cluster === provider.labelValue('cluster', name) ||
        (labels.project &&
          labels.environment &&
          `${labels.project}-${labels.environment}` === name);
      if (claimed && labels.environment !== provider.labelValue('environment', env)) {
        throw new Error(
          `${what} is not deleted by name: server ${provider.serverName(server) ?? server.id} ` +
            `(project ${labels.project ?? 'unknown'}, environment ${labels.environment ?? 'unknown'}) ` +
            `also makes the name ${name}, so it may be that project's`,
        );
      }
    }
  }
}

/**
 * The server called `name` that is this environment's, or undefined. The
 * lookup is strict: a refused or short listing rejects instead of answering
 * "not found". And the server must carry this project's and environment's
 * labels, since `a-b` env `c` and `a` env `b-c` both name a server `a-b-c`.
 * @param {object} provider - findServersByName, serverLabels, labelValue
 * @param {string} projectName
 * @param {string} environment
 * @param {string} name - the server's provider name
 * @returns {Promise<object|undefined>}
 * @throws when the listing could not be read whole
 */
export async function findOwnServerByName(provider, projectName, environment, name) {
  const found = await provider.findServersByName(name, { strict: true });
  return found.find((server) => {
    const labels = provider.serverLabels(server);
    return (
      labels.project === provider.labelValue('project', projectName) &&
      labels.environment === provider.labelValue('environment', environment)
    );
  });
}
