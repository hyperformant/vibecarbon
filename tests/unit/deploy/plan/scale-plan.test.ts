import { describe, expect, it } from 'vitest';
import { planScale } from '../../../../src/lib/deploy/plan/scale-plan.js';
import { planStepNames } from '../../../../src/lib/deploy/plan/step.js';

// The scale plan is a pure, faithful decomposition of the (now removed)
// per-tier `SCALE_STRATEGIES[tier]` dispatch (scaleCompose / scaleK8s). Both
// compose tiers already ran ONE shared code path that branches on
// `isHATier(tier)` purely on ctx data (how many target servers, parallel vs
// sequential fan-out) — so compose and compose-ha share ONE step list here,
// exactly mirroring how planDestroy's k8s/k8s-ha share one teardown effect.
// k8s-ha runs the k8s effects once per side, in an order the plan states: the
// standby is resized and must be back and streaming before the primary is.
//
// The per-server blue-green replace-and-restore pipeline (backup, create,
// wait, setup, copy-files, logins, build, pull, compose-up, restore, DNS,
// recreate-services, backup-cron, destroy-old) is COHESIVE and internally
// fanned out (parallel for HA, sequential otherwise) with try/catch cleanup
// that deletes the new server on ANY failure — cracking it into barrier-
// synchronized steps across servers would change failure/cleanup semantics,
// so (mirroring the deployK3s / destroy-tier black-box precedent) it stays
// ONE step ('scale-servers') whose effect owns the fan-out.
const EXPECTED_COMPOSE_SEQUENCE = [
  'register-ssh-key',
  'scale-servers',
  'update-project-config',
  'finish-outro',
];

const EXPECTED_K8S_SEQUENCE = [
  'apply-scale-changes',
  'update-project-config',
  'verify-ready',
  'finish-outro',
];

const EXPECTED_K8S_HA_SEQUENCE = [
  'resize-standby',
  'record-standby',
  'standby-tunnel',
  'verify-standby-ready',
  'verify-standby-streaming',
  'resize-primary',
  'update-project-config',
  're-establish-ha-tunnel',
  'verify-ready',
  'verify-streaming',
  'finish-outro',
];

describe('planScale(compose)', () => {
  it('produces the compose scale step sequence', () => {
    expect(planStepNames(planScale('compose'))).toEqual(EXPECTED_COMPOSE_SEQUENCE);
  });

  it('starts with the ssh-key registration, then the server-replacement fan-out', () => {
    const [first, second] = planScale('compose');
    expect(first).toEqual({ name: 'register-ssh-key', effect: 'scaleRegisterSshKey' });
    expect(second).toEqual({ name: 'scale-servers', effect: 'scaleServers' });
  });
});

describe('planScale(compose-ha)', () => {
  it('shares the compose step sequence — the primary/standby fan-out is ctx-driven', () => {
    expect(planStepNames(planScale('compose-ha'))).toEqual(EXPECTED_COMPOSE_SEQUENCE);
    expect(planStepNames(planScale('compose-ha'))).toEqual(planStepNames(planScale('compose')));
  });

  it('uses the SAME scale-servers effect as compose (fan-out lives inside the effect)', () => {
    const composeHa = planScale('compose-ha');
    const compose = planScale('compose');
    expect(composeHa.find((s) => s.name === 'scale-servers').effect).toBe(
      compose.find((s) => s.name === 'scale-servers').effect,
    );
  });
});

describe('planScale(k8s)', () => {
  it('produces the k8s scale step sequence', () => {
    expect(planStepNames(planScale('k8s'))).toEqual(EXPECTED_K8S_SEQUENCE);
  });

  it('wraps Pulumi apply + cluster-autoscaler re-patch as one black-box step', () => {
    const [first] = planScale('k8s');
    expect(first).toEqual({ name: 'apply-scale-changes', effect: 'scaleApplyK8sChanges' });
  });
});

describe('planScale(k8s-ha)', () => {
  it('produces the k8s-ha scale step sequence', () => {
    expect(planStepNames(planScale('k8s-ha'))).toEqual(EXPECTED_K8S_HA_SEQUENCE);
  });

  it('resizes the primary only after the standby is resized, recorded, ready and streaming', () => {
    const steps = planScale('k8s-ha');
    const at = (name: string) => steps.findIndex((s) => s.name === name);
    const resizes = steps.filter((s) => s.effect === 'scaleApplyK8sChanges');
    expect(resizes.map((s) => s.args)).toEqual([{ side: 'standby' }, { side: 'primary' }]);
    for (const before of [
      'resize-standby',
      'record-standby',
      'standby-tunnel',
      'verify-standby-ready',
      'verify-standby-streaming',
    ]) {
      expect(at(before), before).toBeLessThan(at('resize-primary'));
    }
    // No step is when-gated: a skipped streaming check would let the primary go.
    expect(steps.every((s) => s.when === undefined)).toBe(true);
  });

  it('runs the same per-cluster effects as k8s, each with its side', () => {
    const byName = Object.fromEntries(planScale('k8s-ha').map((s) => [s.name, s]));
    expect(byName['record-standby']).toEqual({
      name: 'record-standby',
      effect: 'scaleUpdateK8sConfig',
      args: { side: 'standby' },
    });
    expect(byName['verify-standby-ready'].args).toEqual({ side: 'standby' });
    expect(byName['verify-ready'].args).toEqual({ side: 'primary' });
    expect(byName['resize-primary'].effect).toBe(
      planScale('k8s').find((s) => s.name === 'apply-scale-changes')?.effect,
    );
    // The final save writes the env's fields and both sides.
    expect(byName['update-project-config'].args).toBeUndefined();
  });

  it('proves the standby streams again once the primary resize is recorded, with the same effect', () => {
    const steps = planScale('k8s-ha');
    const at = (name: string) => steps.findIndex((s) => s.name === name);
    const proofs = steps.filter((s) => s.effect === 'scaleVerifyStandbyStreaming');
    expect(proofs.map((s) => s.name)).toEqual(['verify-standby-streaming', 'verify-streaming']);
    expect(proofs[1].args).toEqual({ after: 'primary' });
    // After the record, so a degraded verdict never loses the primary's new types.
    expect(at('verify-streaming')).toBeGreaterThan(at('update-project-config'));
    expect(at('verify-streaming')).toBeLessThan(at('finish-outro'));
  });
});

describe('planScale(k8s, k8s-ha): each resize is recorded before any wait', () => {
  // A redeploy builds each cluster from its record: a resize a failed or
  // killed readiness wait left unrecorded would be resized back.
  it.each([
    ['k8s', [['apply-scale-changes', 'update-project-config']]],
    [
      'k8s-ha',
      [
        ['resize-standby', 'record-standby'],
        ['resize-primary', 'update-project-config'],
      ],
    ],
  ] as const)('%s', (tier, pairs) => {
    const names = planStepNames(planScale(tier));
    for (const [resize, record] of pairs) {
      expect(names[names.indexOf(resize) + 1], resize).toBe(record);
    }
  });
});

describe('planScale — purity + validity', () => {
  it('is pure: repeated calls produce structurally identical plans', () => {
    for (const tier of ['compose', 'compose-ha', 'k8s', 'k8s-ha'] as const) {
      const shape = () =>
        planScale(tier).map((s) => ({
          name: s.name,
          effect: s.effect,
          gated: typeof s.when === 'function',
        }));
      expect(shape()).toEqual(shape());
    }
  });

  it('every step references an effect that exists in the scale registry', async () => {
    const { SCALE_EFFECTS } = await import('../../../../src/scale.js');
    for (const tier of ['compose', 'compose-ha', 'k8s', 'k8s-ha'] as const) {
      for (const step of planScale(tier)) {
        expect(typeof SCALE_EFFECTS[step.effect]).toBe('function');
      }
    }
  });

  it('throws for an unknown tier', () => {
    expect(() => planScale('nope')).toThrow('planScale: unknown/unsupported tier nope');
  });
});
