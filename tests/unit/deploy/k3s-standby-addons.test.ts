/**
 * k8s-ha pilot-light standby and its add-ons (primary-only add-ons, Task 5).
 *
 * The pilot standby runs only its db. Every declared add-on is zeroed there
 * (primary-only ones write to the primary database; with-app-tier ones follow
 * the zeroed app tier), by a patch of `spec.replicas` alone under the field
 * manager Flux leaves alone (replicasPatchArgv), which rolls no pods.
 * The zero lands straight after the app's own zero patch, so the window between
 * `apply -k` and the zero is the app's. The observability step only clears
 * the retired grafana-tls Certificate now; the scaling comes from the
 * declaration.
 */
import { describe, expect, it } from 'vitest';
import {
  settleObservabilityOnStandby,
  zeroWorkloadsOnStandby,
} from '../../../src/lib/deploy/k8s/k3s.js';
import { replicasPatchArgv } from '../../../src/lib/deploy/k8s/replicas.js';
import { k8sStandbyZeroedWorkloads } from '../../../src/lib/services/standby-policy.js';
import { readRepoFile } from '../../_shared/source-files.js';

const K3S_SRC = readRepoFile('src/lib/deploy/k8s/k3s.js');

/** A kubectl stand-in: the named objects exist, every call is recorded. */
function fakeKubectl(existing: string[]) {
  const calls: string[][] = [];
  const kubectl = async (argv: string[]) => {
    calls.push(argv);
    // The observability IngressRoute list: none name grafana-tls.
    if (argv.includes('ingressroute') && argv.includes('get')) return '{"items":[]}';
    const at = argv.indexOf('get');
    if (at !== -1) {
      const name = argv[at + 2];
      return existing.includes(name) ? `${argv[at + 1]}.apps/${name}\n` : '';
    }
    return '';
  };
  return { calls, kubectl };
}

describe('zeroWorkloadsOnStandby', () => {
  it('zeroes only the workloads that exist, with a replicas patch Flux keeps', async () => {
    const { calls, kubectl } = fakeKubectl(['n8n']);
    const zeroed = await zeroWorkloadsOnStandby({
      env: {},
      workloads: k8sStandbyZeroedWorkloads(['n8n', 'metabase']),
      kubectl,
    });
    expect(zeroed).toEqual(['n8n']);
    const mutating = calls.filter((a) => !a.includes('get'));
    expect(mutating).toEqual([replicasPatchArgv({ name: 'n8n', replicas: 0 })]);
    expect(mutating[0]).toContain('--field-manager=flux-client-side-apply');
    expect(calls).toContainEqual([
      '-n',
      'vibecarbon',
      'get',
      'deployment',
      'metabase',
      '--ignore-not-found',
      '-o',
      'name',
    ]);
    // Nothing but the count: no pod template field, so no pod rolls.
    expect(JSON.parse(mutating[0][mutating[0].indexOf('-p') + 1])).toEqual({
      spec: { replicas: 0 },
    });
  });

  it('zeroes the observability Deployments in their own namespace', async () => {
    const { calls, kubectl } = fakeKubectl(['grafana', 'prometheus', 'loki']);
    const zeroed = await zeroWorkloadsOnStandby({
      env: {},
      workloads: k8sStandbyZeroedWorkloads(['observability']),
      kubectl,
    });
    expect(zeroed).toEqual(['grafana', 'prometheus', 'loki']);
    expect(calls).toContainEqual(
      replicasPatchArgv({ namespace: 'vibecarbon-observability', name: 'grafana', replicas: 0 }),
    );
  });

  it('an empty list returns [] and makes no call', async () => {
    const { calls, kubectl } = fakeKubectl([]);
    expect(await zeroWorkloadsOnStandby({ env: {}, workloads: [], kubectl })).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('settleObservabilityOnStandby', () => {
  it('without the observability namespace it is a no-op', async () => {
    const { calls, kubectl } = fakeKubectl([]);
    expect(await settleObservabilityOnStandby({ env: {}, kubectl })).toBe(false);
    expect(calls.every((a) => a.includes('get'))).toBe(true);
  });

  it('deletes the retired grafana-tls Certificate and Secret, patches and scales nothing', async () => {
    const { calls, kubectl } = fakeKubectl(['vibecarbon-observability']);
    expect(await settleObservabilityOnStandby({ env: {}, kubectl })).toBe(true);
    expect(calls.some((a) => a.includes('scale'))).toBe(false);
    expect(calls.some((a) => a.includes('patch'))).toBe(false);
    expect(calls).toContainEqual([
      '-n',
      'vibecarbon-observability',
      'delete',
      'certificate',
      'grafana-tls',
      '--ignore-not-found',
    ]);
    expect(calls).toContainEqual([
      '-n',
      'vibecarbon-observability',
      'delete',
      'secret',
      'grafana-tls',
      '--ignore-not-found',
    ]);
  });
});

describe('settleObservabilityOnStandby with a leftover stack', () => {
  it('zeroes the leftover Deployments once the namespace is found', async () => {
    const { calls, kubectl } = fakeKubectl(['vibecarbon-observability', 'grafana', 'loki']);
    await settleObservabilityOnStandby({
      env: {},
      leftoverWorkloads: k8sStandbyZeroedWorkloads(['observability']),
      kubectl,
    });
    const scaled = calls.filter((a) => a.includes('patch')).map((a) => a[3]);
    expect(scaled).toEqual(['deployment/grafana', 'deployment/loki']);
  });

  it('without the namespace nothing is read for the leftovers', async () => {
    const { calls, kubectl } = fakeKubectl([]);
    await settleObservabilityOnStandby({
      env: {},
      leftoverWorkloads: k8sStandbyZeroedWorkloads(['observability']),
      kubectl,
    });
    expect(calls).toHaveLength(1);
  });
});

describe('applyK3sManifests pilot-standby block (source order)', () => {
  const body = K3S_SRC.slice(K3S_SRC.indexOf('export async function applyK3sManifests('));

  it('zeroes the declared add-ons straight after the app zero patch', () => {
    const appZero = body.indexOf("'applyK3sManifests: zero app deployment (pilot standby)'");
    const addonZero = body.indexOf('zeroWorkloadsOnStandby(');
    const reap = body.indexOf('Reap stale worker Node OBJECTS');
    expect(appZero).toBeGreaterThan(-1);
    expect(addonZero).toBeGreaterThan(appZero);
    expect(addonZero).toBeLessThan(reap);
    expect(body.slice(addonZero, reap)).toContain('workloads: standbyAddonWorkloads');
    expect(body).toMatch(
      /const standbyAddonWorkloads = pilotStandby\s*\?\s*k8sStandbyZeroedWorkloads\(enabledK8sAddonNames\(projectDir\)\)/,
    );
  });

  it('the observability branch only settles the namespace; nothing scales a whole namespace', () => {
    expect(body).toMatch(/await settleObservabilityOnStandby\(\{\s*env,[^}]*leftoverWorkloads:/);
    expect(K3S_SRC).not.toContain('repointObservabilityCertOnStandby');
    expect(K3S_SRC).not.toContain('demoteObservabilityOnStandby');
    expect(K3S_SRC).not.toMatch(/'scale',\s*'deployment',\s*'--all'/);
  });
});
