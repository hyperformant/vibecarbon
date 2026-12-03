/**
 * Pure scale planner. `planScale(tier) → Step[]` returns the ordered
 * list of step descriptors for a tier's post-deploy scale. It is PURE: no
 * SSH/Pulumi/kubectl calls, no Date.now, no I/O of any kind — every runtime
 * decision (which servers to touch, HA fan-out parallel-vs-sequential,
 * whether infra actually changed) is deferred to the effects (the
 * `SCALE_EFFECTS` registry in src/scale.js), which runPlan executes against
 * the live ctx. Scale's plan shape is fixed per tier-family.
 *
 * This is the scale analogue of deploy-plan.js / destroy-plan.js. The
 * interactive prep that used to open `scaleCompose` / `scaleK8s` (env/target/
 * type prompts, confirmation, operator-IP-access gate, credential loading) is
 * NOT part of the plan — exactly as planDeploy defers the config-gathering
 * step to the caller (deploy.js) and only expresses the ordered EXECUTION
 * sequence. scale.js's run() still gathers the operator's choices and builds
 * ctx before calling `runPlan(planScale(tier), ctx, SCALE_EFFECTS)`.
 *
 * ── compose / compose-ha share ONE step list ──
 * scaleCompose already ran ONE code path for both tiers, branching on
 * `isHATier(tier)` purely as CTX DATA (how many target servers were selected,
 * parallel-vs-sequential fan-out) — never as a different SEQUENCE of
 * operations. The per-server blue-green replace-and-restore pipeline (backup
 * old → create new → wait for SSH → provision → copy files → registry logins
 * → optional remote build → pull images → compose up → restore from S3 →
 * update DNS → reset ACME state → recreate services → backup cron → destroy
 * old server) is COHESIVE: every step after server-creation is wrapped in ONE
 * try/catch that deletes the new server on ANY failure, so cracking it into
 * barrier-synchronized steps across servers would change failure/cleanup
 * semantics (and, for HA, the fan-out is per-server-independent parallelism,
 * not phase-barrier parallelism). Mirroring the deployK3s / destroy-tier
 * black-box precedent, it stays ONE step ('scale-servers') whose effect owns
 * the whole fan-out — exactly as compose-ha's DEPLOY plan wraps its own
 * multi-node phases, except here the "phase" IS the whole per-server
 * pipeline.
 *
 * ── k8s and k8s-ha ──
 * Each resizes a cluster with the same per-cluster routine
 * (`scaleApplyK8sChanges`: Pulumi preview + master-replace defense + upStack
 * + cluster-autoscaler re-patch), records its new sizes, then waits for it to
 * settle (API healthz → CSI DaemonSet rollout → pod-Ready, with the standby's
 * skip-pod-ready exception). Single k8s does that once. k8s-ha does it per
 * side, standby first: the standby is resized, recorded, its tunnel rebuilt,
 * and it must be back and streaming before the primary is touched. Resizing
 * both at once (the standby's converge overlapping the primary's reboot) left
 * a window with nothing serving and nothing to fail over to. Each record is
 * saved straight after its up, before any wait: a redeploy builds each side
 * from its record, so a resize a failed or killed wait left unrecorded would
 * be resized back.
 * Once the primary's resize is recorded, the standby is read streaming again:
 * that resize rebooted the other end of the stream. Not streaming then
 * records replication degraded and does not fail the scale (the primary
 * serves); the effect says why.
 */
import { isComposeTier, isHATier, isK8sTier } from '../tier-registry.js';
import { defineStep } from './step.js';

const composeScaleSteps = () => [
  defineStep({ name: 'register-ssh-key', effect: 'scaleRegisterSshKey' }),
  defineStep({ name: 'scale-servers', effect: 'scaleServers' }),
  defineStep({ name: 'update-project-config', effect: 'scaleUpdateComposeConfig' }),
  defineStep({ name: 'finish-outro', effect: 'scaleFinishComposeOutro' }),
];

const k8sScaleSteps = () => [
  defineStep({ name: 'apply-scale-changes', effect: 'scaleApplyK8sChanges' }),
  defineStep({ name: 'update-project-config', effect: 'scaleUpdateK8sConfig' }),
  defineStep({ name: 'verify-ready', effect: 'scaleVerifyK8sReady' }),
  defineStep({ name: 'finish-outro', effect: 'scaleFinishK8sOutro' }),
];

// The re-establish steps (item I-1) recreate wg0 and bounce the crash-looped
// repl-gateway after a database-node resize, BEFORE the readiness wait: a
// crash-looping gateway otherwise wedges the primary's `kubectl wait
// --for=Ready pods --all` for 10 min. The effect no-ops unless the database
// node was resized.
const k8sHaScaleSteps = () => [
  defineStep({ name: 'resize-standby', effect: 'scaleApplyK8sChanges', args: { side: 'standby' } }),
  defineStep({ name: 'record-standby', effect: 'scaleUpdateK8sConfig', args: { side: 'standby' } }),
  defineStep({ name: 'standby-tunnel', effect: 'scaleReestablishHaTunnel' }),
  defineStep({
    name: 'verify-standby-ready',
    effect: 'scaleVerifyK8sReady',
    args: { side: 'standby' },
  }),
  defineStep({ name: 'verify-standby-streaming', effect: 'scaleVerifyStandbyStreaming' }),
  defineStep({ name: 'resize-primary', effect: 'scaleApplyK8sChanges', args: { side: 'primary' } }),
  defineStep({ name: 'update-project-config', effect: 'scaleUpdateK8sConfig' }),
  defineStep({ name: 're-establish-ha-tunnel', effect: 'scaleReestablishHaTunnel' }),
  defineStep({ name: 'verify-ready', effect: 'scaleVerifyK8sReady', args: { side: 'primary' } }),
  defineStep({
    name: 'verify-streaming',
    effect: 'scaleVerifyStandbyStreaming',
    args: { after: 'primary' },
  }),
  defineStep({ name: 'finish-outro', effect: 'scaleFinishK8sOutro' }),
];

/**
 * @param {'compose'|'compose-ha'|'k8s'|'k8s-ha'} tier
 * @returns {import('./step.js').Step[]}
 */
export function planScale(tier) {
  if (isComposeTier(tier)) {
    return composeScaleSteps();
  }
  if (isK8sTier(tier)) {
    return isHATier(tier) ? k8sHaScaleSteps() : k8sScaleSteps();
  }
  throw new Error(`planScale: unknown/unsupported tier ${tier}`);
}
