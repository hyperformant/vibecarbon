/**
 * The pre-teardown S3-config/keys mismatch check. `envConfig.s3` records the
 * storage a destroy reaches (the Pulumi stack state, the buckets -purge
 * deletes), but its keys come only from the environment or a prompt. The
 * effects already record what they could not do (a skipped bucket as a leak,
 * unopenable state as unverified); this adds timing, so the operator can
 * supply the key while the servers are still alive. Its entries are leak-RISK:
 * reported, never exit-failing (see destroyExitCode in leak-ledger.js).
 * Pure: env and key names are injected, and keys are read through
 * `readOperatorVar` so a quoted or padded paste counts exactly as the
 * destroy's own credential resolution would.
 */

import { backupsTargetOf } from '../backups-bucket.js';
import { readOperatorVar } from '../operator-env.js';
import { retryDestroyCommand } from './retry-command.js';

/**
 * @param {object} params
 * @param {object} params.envConfig - persisted environment config.
 * @param {string[]} params.envKeys - `[accessKeyEnv, secretKeyEnv]`
 *   (`Provider.OBJECT_STORAGE_ENV`); empty means nothing to detect.
 * @param {Record<string, string|undefined>} [params.env] - environment to read (default: process env).
 * @param {string} [params.environment] - the environment's name, for the stack state line's rerun.
 * @param {string[]} [params.stackEnvs] - Pulumi stacks this destroy opens (planDestroyTargets);
 *   with `envConfig.s3` recorded, every destroy needs the keys, -purge or not.
 * @param {boolean} [params.purgeBackups] - `-purge`; without it only the stack state needs keys.
 * @param {boolean} [params.appBucketOwned] - the app bucket is this environment's own (ownsAppBucket).
 * @param {string[]} [params.backupsHolders] - other environments with backups in this bucket
 *   (backupsBucketHolders); with any, -purge deletes only this environment's folder.
 * @param {string} [params.backupsPrefix] - that folder, `backups/<project>/<env>/`.
 * @param {boolean} [params.canPrompt] - a real TTY can still supply the keys; wording only,
 *   and keeps the bucket lines beside the stack state line.
 * @returns {Array<{ resourceClass: string, resource: string, reason: string, hint: string }>}
 *   Leak-risk entries: the stack state when opened, then one per bucket -purge would delete.
 */
export function checkS3CredentialMismatch({
  envConfig,
  envKeys,
  env,
  environment = '<env>',
  stackEnvs = [],
  purgeBackups = false,
  appBucketOwned = true,
  backupsHolders = [],
  backupsPrefix = "this environment's folder",
  canPrompt = false,
}) {
  const [accessKeyEnv, secretKeyEnv] = envKeys ?? [];
  if (!accessKeyEnv || !secretKeyEnv) return [];

  const missing = [accessKeyEnv, secretKeyEnv].filter(
    (key) => !readOperatorVar(key, { env }).value,
  );
  if (missing.length === 0) return [];
  const keys = missing.join(' and ');
  const missingPhrase = `${keys} ${missing.length === 1 ? 'is' : 'are'} not set`;

  const buckets = purgeBackups
    ? bucketRisks({
        envConfig,
        appBucketOwned,
        backupsHolders,
        backupsPrefix,
        keys,
        missingPhrase,
        canPrompt,
      })
    : [];
  if (!envConfig?.s3 || stackEnvs.length === 0) return buckets;

  // The stack state, on every destroy that opens one. Without the keys the
  // destroy cannot open it: the compose tiers keep it (unverified
  // pulumi-stack lines), and the k8s tiers' `pulumi destroy` finds an empty
  // stack and is marked unverified. Either way the entry is kept, and that
  // rerun can run, so the hint names it, with -purge when this one has it.
  const rerun = retryDestroyCommand(environment, { purgeBackups });
  // Off a TTY nothing else can supply the keys, so the destroy cannot open
  // the stack state, which keeps the entry (on k8s, whenever the environment
  // records infrastructure: recordPulumiDestroyOutcome), and a kept entry
  // keeps every bucket under -purge (deleteAppBucketEffect,
  // handleBackupBucket). No bucket delete is tried, so none can be skipped,
  // and this one line says what happens to them. On a TTY the prompt may get
  // the keys for the stack state and then be declined for a bucket, so the
  // bucket lines stay.
  const keepsBuckets = !canPrompt && buckets.length > 0;
  const consequence = canPrompt
    ? "destroy will prompt for the credentials; declining the prompt keeps the stack state and the environment's entry in .vibecarbon/state.json for a rerun"
    : "destroy cannot open it, so the stack state and the environment's entry in .vibecarbon/state.json are kept for a rerun";
  const state = {
    resourceClass: 'pulumi-stack',
    resource: stackEnvs.join(', '),
    reason:
      `this environment keeps its Pulumi stack state in object storage but ${missingPhrase}: ` +
      consequence +
      (keepsBuckets ? '; -purge keeps its buckets for that rerun too' : ''),
    hint:
      `Set ${keys} (shell or the project's .env.local) before the destroy, so it can open ` +
      `the stack state. If this one runs without them, set them and run \`${rerun}\` again: ` +
      'the kept entry lets that rerun finish.',
  };
  return keepsBuckets ? [state] : [state, ...buckets];
}

/**
 * The buckets a -purge will actually TRY to delete: the app bucket when it
 * is this environment's own, and the backups bucket when a region names the
 * store to ask (one with none is refused before any store is asked). For a
 * backups bucket other environments keep backups in, only this
 * environment's folder is deleted, so that is the line. The dedicated
 * Pulumi state bucket is absent: a plain destroy keeps it
 * (retainStateBucket), and listing it produced a false AT-RISK entry on
 * every credential-less destroy (review finding, 2026-08-15). A -purge of
 * the last environment does delete it, under rules only retainStateBucket
 * applies (a pin, the other environments, a kept entry), and that purge
 * records its own leak, with the console steps, when it has no keys.
 */
function bucketRisks({
  envConfig,
  appBucketOwned,
  backupsHolders,
  backupsPrefix,
  keys,
  missingPhrase,
  canPrompt,
}) {
  // The backups bucket as every reader takes it: its own region (the uploads
  // region for a record an old CLI wrote without one).
  const backups = backupsTargetOf(envConfig);
  const region = envConfig?.s3?.region || backups?.region || null;
  const label = (name, bucketRegion) => (bucketRegion ? `${name} (${bucketRegion})` : name);

  // Never a destroy rerun in these hints: a delete is skipped for want of
  // keys only when the entry moves (a kept entry keeps its buckets for the
  // rerun, deleteAppBucketEffect and handleBackupBucket), so a rerun would
  // find no environment. The leak line that skip writes has the console steps.
  const bucket = (resource) => ({
    resourceClass: 'bucket',
    resource,
    reason:
      `this environment records an object-storage bucket but ${missingPhrase}: ` +
      (canPrompt
        ? 'destroy will prompt for the credentials; declining the prompt leaves the bucket in place, still billing'
        : 'the delete will be skipped and the bucket will survive, still billing'),
    hint: `If its delete is skipped, the leak report gives the console steps for it. Next time, set ${keys} (shell or the project's .env.local) before the destroy, so it can delete the bucket itself.`,
  });

  const targets = [];
  const appBucket = envConfig?.s3?.bucket;
  if (appBucket && appBucketOwned) targets.push(bucket(label(appBucket, region)));
  if (backups?.region && backupsHolders.length === 0) {
    targets.push(bucket(label(backups.bucket, backups.region)));
  }
  if (backups?.region && backupsHolders.length > 0) {
    const verb = backupsHolders.length === 1 ? 'keeps' : 'keep';
    targets.push({
      resourceClass: 'bucket',
      resource: `${backupsPrefix} in ${label(backups.bucket, backups.region)}`,
      reason:
        `this environment keeps its backups in a bucket where ${backupsHolders.join(', ')} ` +
        `${verb} backups too, but ${missingPhrase}: ` +
        (canPrompt
          ? "destroy will prompt for the credentials; declining the prompt leaves this environment's backups there, still billing"
          : "the delete will be skipped and this environment's backups stay there, still billing"),
      hint: `If the delete is skipped, the leak report gives the console steps for it. Next time, set ${keys} (shell or the project's .env.local) before the destroy, so it can delete this environment's backups itself.`,
    });
  }
  return targets;
}
