/**
 * Pure scale planner: `planScale(tier)` returns the ordered steps; all I/O and
 * runtime choices live in the SCALE_EFFECTS registry (src/scale.js). The
 * interactive prep (prompts, confirmation, credentials) runs in scale.js
 * before the plan, as deploy.js does for planDeploy.
 *
 * compose and compose-ha: one step, 'scale-servers'. Its per-server
 * blue-green pipeline is one try/catch that deletes the new server on any
 * failure, so splitting it into steps would change cleanup semantics.
 *
 * k8s and k8s-ha: resize, record the new sizes at once (a redeploy builds
 * from the record), then wait to settle. k8s-ha does the standby first and
 * needs it streaming before the primary; a standby not streaming after the
 * primary's resize records degraded, never a failed scale.
 * Why: docs/decisions/2026-12-02-ha-scale-resizes-the-standby-first-and-settles-each-side-s.md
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
