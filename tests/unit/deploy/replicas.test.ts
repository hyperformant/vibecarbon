/**
 * replicas.js: the app tier's counts, written only as a patch of
 * `spec.replicas` under the field manager Flux leaves alone, and the
 * template's Flux-applied Deployments declaring none (so Flux owns no count:
 * it fought the HPA, a k8s-ha standby's zero and restore's scale-down).
 */
import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import {
  ADDON_REPLICAS,
  APP_REPLICAS,
  FLUX_KEPT_FIELD_MANAGER,
  raiseReplicasTo,
  replicasCommand,
  replicasPatchArgv,
} from '../../../src/lib/deploy/k8s/replicas.js';
import { readRepoFile } from '../../_shared/source-files.js';

describe('replicasPatchArgv', () => {
  it('patches the count alone, under flux-client-side-apply', () => {
    expect(FLUX_KEPT_FIELD_MANAGER).toBe('flux-client-side-apply');
    expect(replicasPatchArgv({ name: 'app', replicas: 2 })).toEqual([
      '-n',
      'vibecarbon',
      'patch',
      'deployment/app',
      '--type=merge',
      '-p',
      '{"spec":{"replicas":2}}',
      '--field-manager=flux-client-side-apply',
    ]);
    expect(
      replicasPatchArgv({ namespace: 'obs', kind: 'StatefulSet', name: 'loki', replicas: 0 }),
    ).toEqual([
      '-n',
      'obs',
      'patch',
      'statefulset/loki',
      '--type=merge',
      '-p',
      '{"spec":{"replicas":0}}',
      '--field-manager=flux-client-side-apply',
    ]);
  });

  it('refuses a count that is not a whole number of pods', () => {
    for (const replicas of [-1, 1.5, Number.NaN, '2' as never, undefined as never]) {
      expect(() => replicasPatchArgv({ name: 'app', replicas }), String(replicas)).toThrow(
        /needs a whole count/,
      );
    }
  });

  it('replicasCommand is the same write as one line to paste', () => {
    expect(replicasCommand({ name: 'n8n', replicas: 1 })).toBe(
      `kubectl -n vibecarbon patch deployment/n8n --type=merge -p '{"spec":{"replicas":1}}' --field-manager=flux-client-side-apply`,
    );
  });

  it('the app floor is the HPA minimum', () => {
    const hpa = load(readRepoFile('carbon/k8s/base/app/hpa.yaml')) as {
      spec: { minReplicas: number };
    };
    expect(APP_REPLICAS).toBe(hpa.spec.minReplicas);
    expect(ADDON_REPLICAS).toBe(1);
  });
});

describe('raiseReplicasTo', () => {
  function cluster(live: Record<string, Record<string, number>>) {
    const calls: string[][] = [];
    const kubectl = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      if (argv[2] === 'get') {
        return Object.entries(live[argv[1]] ?? {})
          .map(([name, n]) => `${name}=${n}\n`)
          .join('');
      }
      return '';
    });
    return { calls, kubectl };
  }

  it('raises each workload below its floor, leaves the rest and skips one not there', async () => {
    const { calls, kubectl } = cluster({
      vibecarbon: { app: 1, redis: 0, n8n: 1, db: 1 },
      'vibecarbon-observability': { grafana: 0 },
    });
    const raised = await raiseReplicasTo({
      env: {},
      kubectl,
      workloads: [
        { name: 'app', replicas: 2 },
        { name: 'redis', replicas: 1 },
        { name: 'n8n', replicas: 1 },
        { name: 'metabase', replicas: 1 },
        { namespace: 'vibecarbon-observability', name: 'grafana', replicas: 1 },
      ],
    });
    expect(raised).toEqual([
      'vibecarbon/app',
      'vibecarbon/redis',
      'vibecarbon-observability/grafana',
    ]);
    // One read per namespace, then a patch for each one raised.
    expect(calls.filter((a) => a[2] === 'get').map((a) => a[1])).toEqual([
      'vibecarbon',
      'vibecarbon-observability',
    ]);
    expect(calls.filter((a) => a[2] === 'patch')).toEqual([
      replicasPatchArgv({ name: 'app', replicas: 2 }),
      replicasPatchArgv({ name: 'redis', replicas: 1 }),
      replicasPatchArgv({ namespace: 'vibecarbon-observability', name: 'grafana', replicas: 1 }),
    ]);
  });

  it('never lowers a count the HPA raised', async () => {
    const { calls, kubectl } = cluster({ vibecarbon: { app: 7 } });
    await expect(
      raiseReplicasTo({ env: {}, kubectl, workloads: [{ name: 'app', replicas: 2 }] }),
    ).resolves.toEqual([]);
    expect(calls.some((a) => a.includes('patch'))).toBe(false);
  });
});

describe('the Deployments Flux applies declare no count', () => {
  it.each([
    'carbon/k8s/base/app/deployment.yaml',
    'services/redis/k8s/deployment.yaml',
    'services/metabase/k8s/deployment.yaml',
    'services/n8n/k8s/deployment.yaml',
  ])('%s', (file) => {
    const doc = load(readRepoFile(file)) as { kind: string; spec: Record<string, unknown> };
    expect(doc.kind).toBe('Deployment');
    expect(doc.spec).not.toHaveProperty('replicas');
  });
});
