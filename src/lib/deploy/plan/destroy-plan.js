/**
 * Pure destroy planner: `planDestroy(tier)` returns the ordered teardown
 * steps; all I/O lives in the effects (src/destroy.js). The targets come from
 * planDestroyTargets into ctx.plan.
 *
 * Safety rules:
 *   - buckets last: app, then Pulumi state, then backups, all after the
 *     teardown. The state bucket is the Pulumi backend; never before destroy.
 *   - k8s and k8s-ha share one teardown effect; the two-cluster fan-out is
 *     data (ctx.plan.stackEnvs), not a step.
 *   - the plan never derives resource names; the teardown helpers do.
 *   - the orphan-stack and prod type-to-confirm gates run in destroy.js main()
 *     before the plan, never as steps.
 */
import { isComposeTier, isK8sTier } from '../tier-registry.js';
import { defineStep } from './step.js';

// The shared teardown tail (decomposed from the former `finishDestroy`), in the
// exact order finishDestroy ran its blocks. `print-summary` was k8s-only in
// finishDestroy (the showSummary boolean), so it appears only in the k8s tail.
// No tail deletes a GitHub Environment: vibecarbon creates none, so one there
// is the operator's own.
const composeTail = () => [
  // The env's app storage key goes before its bucket, on every destroy, and
  // before the stack state below: a key that is not revoked keeps the
  // environment's entry (its id is recorded nowhere else), so it must be
  // decided before the stack state is.
  defineStep({ name: 'revoke-app-storage-key', effect: 'revokeAppStorageKey' }),
  // Stack-state reconciliation: the compose teardown reaps its
  // Pulumi-provisioned resources via direct provider APIs (no `pulumi
  // destroy`), and the retained state bucket would otherwise carry a stack
  // file describing deleted infra into the next deploy of this environment,
  // which fails on providers whose refresh cannot prune deleted resources
  // (vultr firewall rules, e2e run 32309395314). The effect keeps the stack
  // exactly when the environment's entry is kept (entryKeptReason in
  // src/destroy.js), so it sits after the last step that can add a line that
  // keeps the entry; the steps after it only add lines that keep nothing
  // (ENTRY_KEEP_BY_CLASS), so the entry and the stack state cannot disagree.
  // The k8s tail needs no twin: destroyStack already runs `pulumi destroy` +
  // `removeStack` per stackEnv.
  defineStep({ name: 'remove-stack-state', effect: 'removePulumiStackState' }),
  // Under -purge the three bucket steps keep their buckets while this
  // destroy keeps the entry (entryKeptReason), so the rerun finds them; they
  // too sit after every step that can add a line that keeps it.
  defineStep({ name: 'delete-app-bucket', effect: 'deleteAppBucket' }),
  defineStep({ name: 'retain-state-bucket', effect: 'retainStateBucket' }),
  defineStep({ name: 'handle-backup-bucket', effect: 'handleBackupBucket' }),
  defineStep({ name: 'update-project-config', effect: 'updateProjectConfig' }),
  defineStep({ name: 'cleanup-local-files', effect: 'cleanupLocalFiles' }),
  defineStep({ name: 'finish-outro', effect: 'finishOutro' }),
];

const k8sTail = () => [
  defineStep({ name: 'revoke-app-storage-key', effect: 'revokeAppStorageKey' }),
  // As in the compose tail: under -purge the bucket steps keep their buckets
  // while this destroy keeps the entry, after every step that can keep it.
  defineStep({ name: 'delete-app-bucket', effect: 'deleteAppBucket' }),
  // Ungated, unlike the deletion it replaces. That step carried
  // `when: (ctx) => !ctx.results.pulumiDestroyFailed` (M3 Task 9f round 1),
  // because the state bucket holds the ONLY evidence a retry — or an operator,
  // by hand — can use to find what is still deployed, and deleting it in the
  // same run that failed to verify a teardown destroyed the evidence alongside
  // the failure. The step must still run on such a destroy: it is where the
  // bucket is reported kept. The effect itself keeps the bucket, -purge or
  // not, whenever this destroy keeps the environment's entry
  // (entryKeptReason in src/destroy.js; which lines keep it is the class
  // table ENTRY_KEEP_BY_CLASS there), so the retry finds it; only a clean
  // -purge deletes it.
  defineStep({ name: 'retain-state-bucket', effect: 'retainStateBucket' }),
  defineStep({ name: 'handle-backup-bucket', effect: 'handleBackupBucket' }),
  defineStep({ name: 'update-project-config', effect: 'updateProjectConfig' }),
  defineStep({ name: 'cleanup-local-files', effect: 'cleanupLocalFiles' }),
  defineStep({ name: 'print-summary', effect: 'printSummary' }),
  defineStep({ name: 'finish-outro', effect: 'finishOutro' }),
];

/**
 * @param {'compose'|'compose-ha'|'k8s'|'k8s-ha'|'unrecorded'} tier
 * @returns {import('./step.js').Step[]}
 */
export function planDestroy(tier) {
  if (isComposeTier(tier)) {
    // One teardown for both compose tiers: compose-ha's two stacks are carried
    // by ctx.plan.stackEnvs, as the k8s tiers' are.
    return [
      defineStep({ name: 'destroy-compose-services', effect: 'destroyComposeServices' }),
      ...composeTail(),
    ];
  }
  if (isK8sTier(tier)) {
    // One black-box teardown effect for both k8s tiers — the primary+standby
    // fan-out is carried by ctx.plan.stackEnvs, exactly as the removed
    // DESTROY_STRATEGIES table shared destroyK8sTier across k8s and k8s-ha.
    return [defineStep({ name: 'destroy-k8s-infra', effect: 'destroyK8sInfra' }), ...k8sTail()];
  }
  if (tier === 'unrecorded') {
    // Deploy never reached provisioning (no deployMode ever persisted): no
    // remote teardown to run, no buckets recorded. Remove the local env entry
    // and finish cleanly — the caller warns the operator before running this.
    return [
      defineStep({ name: 'update-project-config', effect: 'updateProjectConfig' }),
      defineStep({ name: 'cleanup-local-files', effect: 'cleanupLocalFiles' }),
      defineStep({ name: 'finish-outro', effect: 'finishOutro' }),
    ];
  }
  throw new Error(`planDestroy: unknown/unsupported tier ${tier}`);
}
