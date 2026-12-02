/**
 * The "This will permanently delete:" preview `vibecarbon destroy` shows
 * before it asks for confirmation.
 *
 * It is built from local evidence only, and says how good that evidence is.
 * A deploy saves its env entry (bucket names, deploy mode) BEFORE it creates
 * anything, deliberately: if it dies halfway, destroy still knows what may
 * have been left behind. So a recorded name is not proof the resource exists.
 * excitingai (2026-10-16) failed at its first S3 call and the old preview
 * still promised to delete an SSH key and a storage bucket that were never
 * created.
 *
 * Why labels and not a live probe: the preview runs before any credential is
 * resolved (the API token and S3 keys are asked for after the confirmation),
 * so probing would mean prompting for keys just to draw a list, and adding
 * network calls in front of a yes/no question. The teardown already probes
 * every resource and reports "not found" for the ones that are gone, so the
 * preview only has to be honest about which items are confirmed by a finished
 * deploy step and which are just recorded.
 *
 * A red bullet is a deletion this destroy performs for this environment; a
 * green one is kept, and a yellow one is kept but asks something of you.
 * tests/unit/destroy/destroy-preview-deletions.test.ts holds both directions:
 * every kind of red line to the teardown step that deletes it, and every
 * kind of thing a tier's teardown deletes (each resource its Pulumi programs
 * create, and what it deletes outside them) to a red line here. Some are
 * drawn as a group ("any load balancer the cluster's cloud controller
 * made"): the preview reads no API, so it says what destroy deletes of that
 * kind, not how many there are. GitHub gets a kept line:
 * destroy changes nothing there (it listed "Environment: <env>" as deleted
 * until proof run 3, a leftover of the delete #591 removed).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { backupsTargetOf } from '../backups-bucket.js';
import { c } from '../colors.js';
import { haSshKeyName } from '../deploy/k8s/ha-ssh-key.js';
import { tierOrNull } from '../deploy/tier-registry.js';
import { DNS_PROVIDERS, hasAutomatedDns } from '../dns-provider.js';
import { providerFor } from '../providers/index.js';

const MAY_NOT_EXIST = 'recorded in .vibecarbon/state.json, may not exist';

/**
 * Did the deploy's S3 step finish for this environment? Read from the
 * deploy-state file the orchestrator's StateTracker writes. Any read problem
 * means "not known to have finished".
 * @param {string} cwd
 * @param {string} envName
 * @returns {boolean}
 */
export function readS3SetupCompleted(cwd, envName) {
  const file = join(cwd, '.vibecarbon', `deploy-state-${envName}.json`);
  if (!existsSync(file)) return false;
  try {
    const state = JSON.parse(readFileSync(file, 'utf-8'));
    return state?.steps?.['s3-setup']?.status === 'completed';
  } catch {
    return false;
  }
}

/**
 * @param {object} opts
 * @param {object} opts.envConfig
 * @param {string} opts.projectName
 * @param {string} opts.envName
 * @param {boolean} [opts.purgeBackups]
 * @param {boolean} [opts.s3SetupCompleted]  From readS3SetupCompleted.
 * @param {boolean} [opts.appBucketOwned]  The app bucket is this env's own
 *   (destroyPreviewBucketFacts); a legacy shared bucket is never deleted.
 * @param {boolean} [opts.backupBucketHeld]  Another environment still keeps
 *   backups in the bucket, so -purge removes only this env's folder.
 * @param {string[]} [opts.backupBucketHolders]  Those environments, named
 *   (destroyPreviewBucketFacts).
 * @returns {string} the note body
 */
export function destroyPreviewBody({
  envConfig,
  projectName,
  envName,
  purgeBackups = false,
  s3SetupCompleted = false,
  appBucketOwned = true,
  backupBucketHeld = false,
  backupBucketHolders = [],
}) {
  const finished = envConfig.status === 'deployed';
  const servers = envConfig.servers ?? [];
  // The SSH key is created before any server, so a recorded server proves it.
  const sshKeyKnown = finished || servers.length > 0;
  const bucketsKnown = finished || s3SetupCompleted;
  const caveat = (known) => (known ? '' : ` ${c.dim(`(${MAY_NOT_EXIST})`)}`);
  let anyCaveat = false;
  const mark = (known) => {
    if (!known) anyCaveat = true;
    return caveat(known);
  };

  const red = (text) => `    ${c.error('•')} ${text}`;
  // What the teardown deletes beyond the recorded servers depends on the
  // tier: a cluster's pulumi destroy and sweeps take its network, volumes
  // and the rest with it (destroyK8sTier). An unrecorded mode has no teardown.
  const tier = tierOrNull(envConfig);
  const cluster = tier === 'k8s' || tier === 'k8s-ha';
  const theCluster = tier === 'k8s-ha' ? "each cluster's" : "the cluster's";

  const serverList =
    [
      ...servers.map((s) => red(`${s.name} (${s.ip})`)),
      // cleanupAutoscalerWorkers, and pulumi destroy's placement group or tag.
      ...(cluster
        ? [
            red(`any worker ${theCluster} autoscaler added`),
            red(`any placement group or tag that groups ${theCluster} servers`),
          ]
        : []),
    ].join('\n') || '    None';
  const firewallList = servers.map((s) => red(`${s.name}-fw`)).join('\n') || '    None';

  // SSH-key line: every tier's real key name starts with this
  // `${projectName}-${envName}` slug (the suffix is tier-dependent: `-key`,
  // `-${location}-key`). A pair also shares one key both clusters boot
  // from, made outside pulumi, which destroy deletes by its own name.
  const sshKeyLine = [
    red(`${projectName}-${envName}${mark(sshKeyKnown)}`),
    ...(tier === 'k8s-ha'
      ? [red(`${haSshKeyName(projectName, envName)}, shared by both clusters${mark(sshKeyKnown)}`)]
      : []),
  ].join('\n');

  // A cluster's volumes (cleanupOrphanedVolumes, after pulumi destroy
  // detached them), and its network: the private network pulumi made, the
  // load balancers its cloud controller made (cleanupLoadBalancers), and any
  // floating or reserved IP. A compose server holds one only where the
  // provider gives it one (Scaleway's flexible IP, sweepTaggedReservedIps).
  const address = red('any floating or reserved IP the environment holds');
  const volumeBlock = cluster
    ? `${c.bold('Volumes:')}
${red(`every volume ${theCluster} pods claimed, the database's included`)}

`
    : '';
  const networkLines = cluster
    ? [
        red(`${theCluster} private network${mark(sshKeyKnown)}`),
        address,
        red(`any load balancer ${theCluster} cloud controller made`),
      ]
    : providerFor(envConfig).COMPOSE_FLOATING_IP === true
      ? [address]
      : [];
  const networkBlock =
    networkLines.length > 0
      ? `${c.bold('Networks:')}
${networkLines.join('\n')}

`
      : '';

  const dnsBlock = hasAutomatedDns(envConfig.dns?.provider)
    ? `${c.bold(`${DNS_PROVIDERS[envConfig.dns.provider].name} Resources:`)}
    ${c.error('•')} DNS records: ${envConfig.domain} (apex + wildcard)
    ${DNS_PROVIDERS[envConfig.dns.provider].healthChecks ? `${c.error('•')} Health checks` : ''}
`
    : '';

  // The env's own app bucket: plain destroy keeps it and its uploads (with
  // the env's backups), -purge deletes it. A pinned bucket or a legacy
  // per-project bucket may serve other environments, so destroy never
  // deletes either (deleteAppBucketEffect). The plain line says what -purge
  // would do in this destroy, not in a later one: once this destroy moves
  // the entry, no destroy reaches the bucket (keptAppBucketNext).
  const storageLine = envConfig.s3?.bucketPin
    ? `${c.success('•')} Bucket: ${envConfig.s3.bucket} (kept: pinned, delete manually)`
    : !appBucketOwned
      ? `${c.success('•')} Bucket: ${envConfig.s3?.bucket} (kept: legacy shared bucket, delete manually)`
      : purgeBackups
        ? `${c.error('•')} Bucket: ${envConfig.s3?.bucket} (WILL BE DELETED, because you passed -purge)`
        : `${c.success('•')} Bucket: ${envConfig.s3?.bucket} (kept; -purge would delete it)`;
  const storageBlock = envConfig.s3?.bucket
    ? `${c.bold('S3 Storage:')}
    ${storageLine}${mark(bucketsKnown)}
`
    : '';

  // The env's own app storage key (security plan R9): every destroy revokes
  // a minted one; a pasted Hetzner key can only be deleted in the console, so
  // its line is kept, with the step it asks of you.
  const appKey = envConfig.s3?.appKey;
  const appKeyBlock = appKey?.id
    ? `${c.bold('Storage Key:')}
    ${
      appKey.scoping === 'mint'
        ? `${c.error('•')} App storage key ${appKey.id} (WILL BE REVOKED)`
        : `${c.warning('•')} App storage key ${appKey.id} (pasted: stays denied in the bucket fences; delete it in the console, then forget it)`
    }
`
    : '';

  // One backups bucket per project and storage region: -purge deletes this
  // env's folder, and the bucket only when no other environment keeps backups
  // in it (handleBackupBucket), named here as the teardown names them. A
  // record with no region anywhere (nor an uploads region) names no store to
  // ask, so the teardown refuses it and the preview keeps it too.
  const backupTarget = backupsTargetOf(envConfig);
  const backupBucket = backupTarget?.bucket;
  const keepers =
    backupBucketHolders.length > 0 ? backupBucketHolders.join(', ') : 'the other environments';
  const backupBlock = backupBucket
    ? `${c.bold('S3 Backups:')}
    ${
      !purgeBackups
        ? `${c.success('•')} Bucket: ${backupBucket} (PRESERVED for recovery)`
        : !backupTarget?.region
          ? `${c.success('•')} Bucket: ${backupBucket} (kept: no region on record, so destroy cannot tell which store holds it; delete backups/${projectName}/${envName}/ manually)`
          : backupBucketHeld
            ? `${c.error('•')} Bucket: ${backupBucket} (backups/${projectName}/${envName}/ WILL BE DELETED, because you passed -purge; the bucket stays for ${keepers})`
            : `${c.error('•')} Bucket: ${backupBucket} (WILL BE DELETED, because you passed -purge)`
    }${mark(bucketsKnown)}
`
    : '';

  const footer = anyCaveat
    ? `\n${c.dim('Items marked "may not exist" are names the last deploy recorded before it stopped. Destroy checks each one and skips what is already gone.')}\n`
    : '';

  return `
${c.danger('This will permanently delete:')}

${c.bold('Servers:')}
${serverList}

${c.bold('Firewalls:')}
${firewallList}

${c.bold('SSH Keys:')}
${sshKeyLine}

${volumeBlock}${networkBlock}${dnsBlock}
${storageBlock}${appKeyBlock}${backupBlock}
${c.bold('GitHub:')}
    ${c.success('•')} left alone: destroy changes nothing there, so your repo, its environments, secrets and deploy keys stay
${footer}
${c.danger('WARNING: All data on these servers will be permanently lost!')}
  `;
}
