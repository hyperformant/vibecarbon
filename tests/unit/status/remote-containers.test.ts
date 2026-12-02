import { describe, expect, it, vi } from 'vitest';
import { SNAPSHOT_ARGV, SNAPSHOT_TIMEOUT_MS } from '../../../src/lib/status/cluster-snapshot.js';
import {
  checkRemoteContainers,
  classifyPod,
  nodeReadiness,
  planContainerTargets,
  podDisplayName,
  rowsFromPods,
} from '../../../src/lib/status/remote-containers.js';
import { recordedEnv } from '../../_shared/recorded-env.js';
import { withSshContract } from '../../_shared/ssh-contract.js';

describe('planContainerTargets', () => {
  it('compose: the single server, kind compose', () => {
    expect(
      planContainerTargets({ deployMode: 'compose', servers: [{ name: 'prod', ip: '1.1.1.1' }] }),
    ).toEqual([{ serverName: 'prod', ip: '1.1.1.1', kind: 'compose' }]);
  });

  // Shapes below are what the product writes, not invented ones:
  //   compose-ha (effects/compose-ha.js)   { name: '<proj>-<env>-primary', ip, role: 'primary' }
  //   compose-ha (orchestrator.js ~1452)   { name: 'primary', ip, region, serverType }   (no role)
  //   kubernetes-ha (orchestrator.js ~1440) { name: 'primary', ip, dbIp, region }  (no role)
  //                                        + ha.primary.masterIp / ha.standby.masterIp
  it('compose-ha (effects shape): role-tagged primary and standby, both compose', () => {
    expect(
      planContainerTargets({
        deployMode: 'compose-ha',
        servers: [
          { name: 'letsgo-prod-primary', id: 1, ip: '1.1.1.1', region: 'fsn1', role: 'primary' },
          { name: 'letsgo-prod-standby', id: 2, ip: '2.2.2.2', region: 'hel1', role: 'standby' },
        ],
      }),
    ).toEqual([
      { serverName: 'letsgo-prod-primary', ip: '1.1.1.1', kind: 'compose' },
      { serverName: 'letsgo-prod-standby', ip: '2.2.2.2', kind: 'compose' },
    ]);
  });

  it('compose-ha (orchestrator shape): orchestrator primary and standby', () => {
    expect(
      planContainerTargets({
        deployMode: 'compose-ha',
        ha: { enabled: true, failoverRegion: 'hel1' },
        servers: [
          { name: 'primary', role: 'primary', ip: '1.1.1.1', region: 'fsn1', serverType: 'cpx31' },
          { name: 'standby', role: 'standby', ip: '2.2.2.2', region: 'hel1', serverType: 'cpx31' },
        ],
      }),
    ).toEqual([
      { serverName: 'primary', ip: '1.1.1.1', kind: 'compose' },
      { serverName: 'standby', ip: '2.2.2.2', kind: 'compose' },
    ]);
  });

  it('compose-ha after failover: role wins over the (unchanged) name suffix', () => {
    // failoverComposeHA flips `role` in place and never renames (ha.js ~1831).
    expect(
      planContainerTargets({
        deployMode: 'compose-ha',
        servers: [
          { name: 'letsgo-prod-primary', ip: '1.1.1.1', role: 'standby' },
          { name: 'letsgo-prod-standby', ip: '2.2.2.2', role: 'primary' },
        ],
      }),
    ).toEqual([
      { serverName: 'letsgo-prod-standby', ip: '2.2.2.2', kind: 'compose' },
      { serverName: 'letsgo-prod-primary', ip: '1.1.1.1', kind: 'compose' },
    ]);
  });

  it('kubernetes: only the master, kind k8s; workers and the db node omitted', () => {
    expect(
      planContainerTargets({
        deployMode: 'kubernetes',
        servers: [
          { name: 'master', ip: '1.1.1.1', dbIp: '3.3.3.3', role: 'master' },
          { name: 'db', ip: '3.3.3.3', role: 'db' },
          { name: 'worker-1', ip: '4.4.4.4', role: 'worker' },
        ],
      }),
    ).toEqual([{ serverName: 'master', ip: '1.1.1.1', kind: 'k8s' }]);
  });

  it('kubernetes with no roles recorded: falls back to servers[0]', () => {
    expect(
      planContainerTargets({
        deployMode: 'kubernetes',
        servers: [{ name: 'prod', ip: '1.1.1.1' }],
      }),
    ).toEqual([{ serverName: 'prod', ip: '1.1.1.1', kind: 'k8s' }]);
  });

  it('kubernetes-ha: primary and standby cluster masters, kind k8s', () => {
    expect(
      planContainerTargets(
        recordedEnv('k8s-ha', {
          servers: [
            { name: 'primary', role: 'primary', ip: '1.1.1.1', dbIp: '3.3.3.3', region: 'fsn1' },
            { name: 'standby', role: 'standby', ip: '2.2.2.2', dbIp: '4.4.4.4', region: 'hel1' },
          ],
        }),
      ),
    ).toEqual([
      { serverName: 'primary', ip: '1.1.1.1', kind: 'k8s' },
      { serverName: 'standby', ip: '2.2.2.2', kind: 'k8s' },
    ]);
  });

  it('kubernetes-ha after failover: ha.primary.masterIp picks the promoted entry first', () => {
    // swapHaRoles (failover.js) swaps ha.primary/ha.standby and the servers[] roles;
    // the primary is read from ha.primary.masterIp.
    expect(
      planContainerTargets(
        recordedEnv('k8s-ha', {
          ha: {
            enabled: true,
            primary: { masterIp: '2.2.2.2', dbIp: '4.4.4.4', region: 'hel1' },
            standby: { masterIp: '1.1.1.1', dbIp: '3.3.3.3', region: 'fsn1' },
          },
          servers: [
            { name: 'primary', ip: '1.1.1.1', dbIp: '3.3.3.3', region: 'fsn1' },
            { name: 'standby', ip: '2.2.2.2', dbIp: '4.4.4.4', region: 'hel1' },
          ],
        }),
      ),
    ).toEqual([
      { serverName: 'standby', ip: '2.2.2.2', kind: 'k8s' },
      { serverName: 'primary', ip: '1.1.1.1', kind: 'k8s' },
    ]);
  });

  it('returns [] with no servers', () => {
    expect(planContainerTargets({ deployMode: 'compose', servers: [] })).toEqual([]);
    expect(planContainerTargets({ deployMode: 'compose' })).toEqual([]);
  });
});

// Minimal pod fixtures: only the fields classifyPod/rowsFromPods read.
const pod = (over: Record<string, unknown>) => ({
  metadata: {
    name: 'app-7d9f8b5c6-abcde',
    namespace: 'vibecarbon',
    ownerReferences: [{ kind: 'ReplicaSet', name: 'app-7d9f8b5c6' }],
  },
  status: {
    phase: 'Running',
    containerStatuses: [{ ready: true, restartCount: 0, state: { running: {} } }],
  },
  ...over,
});

describe('classifyPod', () => {
  it('Running with every container ready → healthy', () => {
    expect(classifyPod(pod({}))).toEqual({ health: 'healthy', label: 'healthy', detail: '' });
  });

  it('Running with a container not ready and no waiting reason → starting with ready count', () => {
    const p = pod({
      status: {
        phase: 'Running',
        containerStatuses: [
          { ready: true, restartCount: 0, state: { running: {} } },
          { ready: false, restartCount: 0, state: { running: {} } },
        ],
      },
    });
    expect(classifyPod(p)).toEqual({ health: 'starting', label: 'starting', detail: 'ready 1/2' });
  });

  it('Running with no containerStatuses reported yet → starting, ready 0/0', () => {
    // kubelet has accepted the pod as Running but hasn't populated
    // containerStatuses yet — a brief kubelet-accepted-but-unreported window.
    const p = pod({
      status: {
        phase: 'Running',
        containerStatuses: [],
      },
    });
    expect(classifyPod(p)).toEqual({ health: 'starting', label: 'starting', detail: 'ready 0/0' });
  });

  it('a waiting reason becomes the label; restarts become the detail', () => {
    const p = pod({
      status: {
        phase: 'Running',
        containerStatuses: [
          { ready: false, restartCount: 12, state: { waiting: { reason: 'CrashLoopBackOff' } } },
        ],
      },
    });
    expect(classifyPod(p)).toEqual({
      health: 'unhealthy',
      label: 'CrashLoopBackOff',
      detail: 'restarts 12',
    });
  });

  it('ImagePullBackOff with zero restarts has an empty detail', () => {
    const p = pod({
      status: {
        phase: 'Pending',
        containerStatuses: [
          { ready: false, restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff' } } },
        ],
      },
    });
    expect(classifyPod(p)).toEqual({ health: 'unhealthy', label: 'ImagePullBackOff', detail: '' });
  });

  it('ContainerCreating / PodInitializing / ErrImagePull are transient → starting', () => {
    for (const reason of ['ContainerCreating', 'PodInitializing', 'ErrImagePull']) {
      const p = pod({
        status: {
          phase: 'Pending',
          containerStatuses: [{ ready: false, restartCount: 0, state: { waiting: { reason } } }],
        },
      });
      expect(classifyPod(p)).toEqual({ health: 'starting', label: reason, detail: '' });
    }
  });

  it('a transient waiting reason still carries restarts in the detail', () => {
    const p = pod({
      status: {
        phase: 'Running',
        containerStatuses: [
          { ready: false, restartCount: 2, state: { waiting: { reason: 'PodInitializing' } } },
        ],
      },
    });
    expect(classifyPod(p)).toEqual({
      health: 'starting',
      label: 'PodInitializing',
      detail: 'restarts 2',
    });
  });

  it('Succeeded with a lingering waiting status → done', () => {
    const p = pod({
      status: {
        phase: 'Succeeded',
        containerStatuses: [
          { ready: false, restartCount: 0, state: { waiting: { reason: 'ContainerCreating' } } },
        ],
      },
    });
    expect(classifyPod(p)).toEqual({ health: 'done', label: 'done', detail: '' });
  });

  it('Pending without a waiting reason → starting/pending with the scheduling message', () => {
    const p = pod({
      status: {
        phase: 'Pending',
        conditions: [{ type: 'PodScheduled', status: 'False', message: '0/3 nodes are available' }],
      },
    });
    expect(classifyPod(p)).toEqual({
      health: 'starting',
      label: 'pending',
      detail: '0/3 nodes are available',
    });
  });

  it('Succeeded → done', () => {
    expect(classifyPod(pod({ status: { phase: 'Succeeded' } }))).toEqual({
      health: 'done',
      label: 'done',
      detail: '',
    });
  });

  it('Failed → unhealthy/failed with the terminated reason', () => {
    const p = pod({
      status: {
        phase: 'Failed',
        containerStatuses: [
          { ready: false, restartCount: 0, state: { terminated: { reason: 'Error' } } },
        ],
      },
    });
    expect(classifyPod(p)).toEqual({ health: 'unhealthy', label: 'failed', detail: 'Error' });
  });

  it('Unknown → unknown', () => {
    expect(classifyPod(pod({ status: { phase: 'Unknown' } }))).toEqual({
      health: 'unknown',
      label: 'unknown',
      detail: '',
    });
  });
});

describe('podDisplayName', () => {
  it('strips the ReplicaSet hash for Deployment pods', () => {
    expect(podDisplayName(pod({}))).toBe('app');
    expect(
      podDisplayName(
        pod({
          metadata: {
            name: 'metabase-5f6d7c8b9-xyz12',
            namespace: 'vibecarbon',
            ownerReferences: [{ kind: 'ReplicaSet', name: 'metabase-5f6d7c8b9' }],
          },
        }),
      ),
    ).toBe('metabase');
  });

  it('keeps the ordinal for StatefulSet pods', () => {
    expect(
      podDisplayName(
        pod({
          metadata: {
            name: 'db-0',
            namespace: 'vibecarbon',
            ownerReferences: [{ kind: 'StatefulSet', name: 'db' }],
          },
        }),
      ),
    ).toBe('db-0');
  });

  it('falls back to the pod name with no owner', () => {
    expect(podDisplayName(pod({ metadata: { name: 'lonely', namespace: 'vibecarbon' } }))).toBe(
      'lonely',
    );
  });

  it('strips a real (non-hex) pod-template hash via the label', () => {
    const p = pod({
      metadata: {
        name: 'app-5b8f9c7dxz-q2w4r',
        namespace: 'vibecarbon',
        labels: { 'pod-template-hash': '5b8f9c7dxz' },
        ownerReferences: [{ kind: 'ReplicaSet', name: 'app-5b8f9c7dxz' }],
      },
    });
    expect(podDisplayName(p)).toBe('app');
  });

  it('strips a non-hex hash by alphabet when the label is missing', () => {
    const p = pod({
      metadata: {
        name: 'traefik-7xk9pq2mvs-abc',
        namespace: 'vibecarbon',
        ownerReferences: [{ kind: 'ReplicaSet', name: 'traefik-7xk9pq2mvs' }],
      },
    });
    expect(podDisplayName(p)).toBe('traefik');
  });

  it('does not strip a short non-hash suffix', () => {
    const p = pod({
      metadata: {
        name: 'web-abc-x',
        namespace: 'vibecarbon',
        ownerReferences: [{ kind: 'ReplicaSet', name: 'web-abc' }],
      },
    });
    expect(podDisplayName(p)).toBe('web-abc');
  });

  it('leaves a StatefulSet pod name exactly as it is', () => {
    const p = pod({
      metadata: {
        name: 'db-0',
        namespace: 'vibecarbon',
        ownerReferences: [{ kind: 'StatefulSet', name: 'db' }],
      },
    });
    expect(podDisplayName(p)).toBe('db-0');
  });
});

describe('rowsFromPods', () => {
  const list = {
    items: [
      pod({}),
      pod({
        metadata: {
          name: 'db-0',
          namespace: 'vibecarbon',
          ownerReferences: [{ kind: 'StatefulSet', name: 'db' }],
        },
      }),
      pod({
        metadata: {
          name: 'redis-9b7c2z-q',
          namespace: 'vibecarbon',
          ownerReferences: [{ kind: 'ReplicaSet', name: 'redis-9b7c2z' }],
        },
        status: {
          phase: 'Running',
          containerStatuses: [
            { ready: false, restartCount: 12, state: { waiting: { reason: 'CrashLoopBackOff' } } },
          ],
        },
      }),
      pod({
        metadata: {
          name: 'source-controller-x',
          namespace: 'flux-system',
          ownerReferences: [{ kind: 'ReplicaSet', name: 'source-controller' }],
        },
      }),
      pod({
        metadata: {
          name: 'kustomize-controller-x',
          namespace: 'flux-system',
          ownerReferences: [{ kind: 'ReplicaSet', name: 'kustomize-controller' }],
        },
        status: { phase: 'Pending' },
      }),
      pod({ metadata: { name: 'cert-manager-x', namespace: 'cert-manager' } }),
      pod({
        metadata: { name: 'helm-install-traefik-abc', namespace: 'kube-system' },
        status: { phase: 'Succeeded' },
      }),
      pod({ metadata: { name: 'coredns-x', namespace: 'kube-system' } }),
    ],
  };

  it('puts vibecarbon-namespace pods in app rows, sorted by name, with the row shape', () => {
    const { app } = rowsFromPods(list);
    expect(app).toEqual([
      {
        name: 'app',
        container: 'app',
        health: 'healthy',
        label: 'healthy',
        detail: '',
        latencyMs: 0,
      },
      {
        name: 'db-0',
        container: 'db-0',
        health: 'healthy',
        label: 'healthy',
        detail: '',
        latencyMs: 0,
      },
      {
        name: 'redis',
        container: 'redis',
        health: 'unhealthy',
        label: 'CrashLoopBackOff',
        detail: 'restarts 12',
        latencyMs: 0,
      },
    ]);
  });

  it('rolls other namespaces up as healthy/total, excluding done pods from both', () => {
    const { platform } = rowsFromPods(list);
    expect(platform).toEqual({
      'flux-system': {
        healthy: 1,
        total: 2,
        unhealthy: [
          { name: 'kustomize-controller', reason: 'pending', detail: '', health: 'starting' },
        ],
      },
      'cert-manager': { healthy: 1, total: 1, unhealthy: [] },
      'kube-system': { healthy: 1, total: 1, unhealthy: [] },
    });
  });

  it('names each unhealthy platform pod by workload with the reason classifyPod gives', () => {
    const { platform } = rowsFromPods({
      items: [
        pod({
          metadata: {
            name: 'cluster-autoscaler-6d9f8b5c6-abcde',
            namespace: 'kube-system',
            labels: { 'pod-template-hash': '6d9f8b5c6' },
            ownerReferences: [{ kind: 'ReplicaSet', name: 'cluster-autoscaler-6d9f8b5c6' }],
          },
          status: {
            phase: 'Pending',
            conditions: [
              { type: 'PodScheduled', status: 'False', message: '0/2 nodes are available' },
            ],
          },
        }),
        pod({
          metadata: {
            name: 'metrics-server-7c8d9f5b4-zzzzz',
            namespace: 'kube-system',
            labels: { 'pod-template-hash': '7c8d9f5b4' },
            ownerReferences: [{ kind: 'ReplicaSet', name: 'metrics-server-7c8d9f5b4' }],
          },
          status: {
            phase: 'Running',
            containerStatuses: [
              { ready: false, restartCount: 4, state: { waiting: { reason: 'CrashLoopBackOff' } } },
            ],
          },
        }),
        pod({ metadata: { name: 'coredns-x', namespace: 'kube-system' } }),
      ],
    });
    expect(platform['kube-system']).toEqual({
      healthy: 1,
      total: 3,
      unhealthy: [
        {
          name: 'cluster-autoscaler',
          reason: 'pending',
          detail: '0/2 nodes are available',
          health: 'starting',
        },
        {
          name: 'metrics-server',
          reason: 'CrashLoopBackOff',
          detail: 'restarts 4',
          health: 'unhealthy',
        },
      ],
    });
  });

  it('handles an empty list', () => {
    expect(rowsFromPods({ items: [] })).toEqual({ app: [], platform: {} });
  });
});

describe('nodeReadiness', () => {
  it('counts Ready=True nodes over all nodes', () => {
    const nodes = {
      items: [
        { status: { conditions: [{ type: 'Ready', status: 'True' }] } },
        { status: { conditions: [{ type: 'Ready', status: 'False' }] } },
        { status: { conditions: [{ type: 'MemoryPressure', status: 'False' }] } },
      ],
    };
    expect(nodeReadiness(nodes)).toEqual({ ready: 1, total: 3 });
  });

  it('handles an empty list', () => {
    expect(nodeReadiness({ items: [] })).toEqual({ ready: 0, total: 0 });
  });
});

/** checkRemoteContainers with its injected sshRun held to ssh.js's argv contract. */
const checkWithContract = (
  env: string,
  cfg: Parameters<typeof checkRemoteContainers>[1],
  project: string | undefined,
  deps: Record<string, unknown>,
) =>
  checkRemoteContainers(env, cfg, project, {
    ...deps,
    ...(deps.sshRun ? { sshRun: withSshContract(deps.sshRun as () => unknown) } : {}),
  } as Parameters<typeof checkRemoteContainers>[3]);

describe('checkRemoteContainers', () => {
  // effects/compose-ha.js shape, names shortened for the assertions below
  const composeHa = {
    deployMode: 'compose-ha',
    servers: [
      { name: 'p', id: 1, ip: '1.1.1.1', region: 'fsn1', role: 'primary' },
      { name: 's', id: 2, ip: '2.2.2.2', region: 'hel1', role: 'standby' },
    ],
  };
  const base = () => ({
    sshKeyPathFor: vi.fn(() => '/tmp/key'),
    existsSync: vi.fn(() => true),
    sshKubectl: vi.fn(async () => '{}'),
  });

  it('returns null with no project name or no servers', async () => {
    expect(await checkWithContract('prod', composeHa, undefined, base())).toBeNull();
    expect(
      await checkWithContract('prod', { deployMode: 'compose', servers: [] }, 'letsgo', base()),
    ).toBeNull();
  });

  const ATTEMPT = 'a1b2c3d4e5f6';
  const withAddons = (extra: Record<string, unknown> = {}) => ({
    deployMode: 'compose',
    services: { observability: true, n8n: true, redis: true },
    lastAttemptId: ATTEMPT,
    servers: [{ name: 'p', id: 1, ip: '1.1.1.1', role: 'primary' }],
    ...extra,
  });
  const addonRun = (statusText: string, ps: string) =>
    vi.fn(async (_ip: string, _k: string, argv: string[]) => (argv[0] === 'sh' ? statusText : ps));

  it('compose with background add-ons: reads the current add-on status file', async () => {
    const sshRun = addonRun(
      `#attempt ${ATTEMPT}\nobservability\trunning\t\nn8n\tfailed\tsetup n8n-setup exited 1\n`,
      'letsgo-app\trunning\tUp 1h (healthy)\n',
    );
    const out = await checkWithContract('prod', withAddons(), 'letsgo', { ...base(), sshRun });
    expect(sshRun.mock.calls.map((c) => c[2][0])).toEqual(['docker', 'sh']);
    expect(sshRun.mock.calls[1][2][2]).toContain('cat /opt/letsgo/.vc-addons/status');
    expect(out?.p.addons).toEqual([
      { name: 'observability', state: 'running', reason: '' },
      { name: 'n8n', state: 'failed', reason: 'setup n8n-setup exited 1' },
    ]);
  });

  // I-A1: a promoted node that never ran the job has no file; after a
  // failback the node can hold one from before the failover. Either way the
  // add-ons' own containers decide.
  it('no status file: the add-ons read from their containers', async () => {
    const sshRun = addonRun(
      '',
      'letsgo-app\trunning\tUp 1h (healthy)\nletsgo-grafana\trunning\tUp 2m (healthy)\n' +
        'letsgo-loki\trunning\tUp 2m\nletsgo-prometheus\trunning\tUp 2m\n' +
        'letsgo-alloy\trunning\tUp 2m\nletsgo-postgres-exporter\trunning\tUp 2m\n',
    );
    const out = await checkWithContract('prod', withAddons(), 'letsgo', { ...base(), sshRun });
    expect(out?.p.addons).toEqual([
      { name: 'observability', state: 'running', reason: '' },
      { name: 'n8n', state: 'stopped', reason: 'no n8n container' },
    ]);
  });

  it('a file from another attempt (the failover minted a new id) is stale: containers decide', async () => {
    const sshRun = addonRun(
      `#attempt ${ATTEMPT}\nobservability\trunning\t\nn8n\trunning\t\n`,
      'letsgo-app\trunning\tUp 1h (healthy)\n',
    );
    const out = await checkWithContract(
      'prod',
      withAddons({ lastAttemptId: 'f00f00f00f00' }),
      'letsgo',
      { ...base(), sshRun },
    );
    expect(out?.p.addons?.map((a: { state: string }) => a.state)).toEqual(['stopped', 'stopped']);
  });

  it('reports "no ssh key" for every server without touching the network', async () => {
    const sshRun = vi.fn();
    const deps = { ...base(), existsSync: vi.fn(() => false), sshRun: withSshContract(sshRun) };
    const out = await checkWithContract('prod', composeHa, 'letsgo', deps);
    expect(out).toEqual({
      p: { kind: 'compose', ip: '1.1.1.1', rows: [], error: 'no ssh key' },
      s: { kind: 'compose', ip: '2.2.2.2', rows: [], error: 'no ssh key' },
    });
    expect(sshRun).not.toHaveBeenCalled();
  });

  it('compose: runs docker ps -a per server and classifies rows', async () => {
    const sshRun = vi.fn(async (ip: string) =>
      ip === '1.1.1.1'
        ? 'letsgo-db\trunning\tUp 1h (healthy)\nletsgo-app\trunning\tUp 1h (healthy)\n'
        : 'letsgo-db\trunning\tUp 1h (healthy)\nletsgo-app\texited\tExited (128) 3 hours ago\n',
    );
    const out = await checkWithContract('prod', composeHa, 'letsgo', { ...base(), sshRun });
    expect(sshRun).toHaveBeenCalledTimes(2);
    expect(sshRun.mock.calls[0][2]).toEqual([
      'docker',
      'ps',
      '-a',
      '--filter',
      'name=^letsgo-',
      '--format',
      '{{.Names}}\t{{.State}}\t{{.Status}}',
    ]);
    expect(sshRun.mock.calls[0][3]).toEqual({
      silent: true,
      timeout: 10_000,
      transportRetry: false,
    });
    expect(out).not.toBeNull();
    expect(out?.p).toEqual({
      kind: 'compose',
      ip: '1.1.1.1',
      rows: [
        {
          name: 'PostgreSQL',
          container: 'db',
          health: 'healthy',
          label: 'healthy',
          detail: '',
          latencyMs: 0,
        },
        {
          name: 'App',
          container: 'app',
          health: 'healthy',
          label: 'healthy',
          detail: '',
          latencyMs: 0,
        },
      ],
    });
    expect(out?.s.rows[1]).toMatchObject({
      container: 'app',
      health: 'unhealthy',
      label: 'exited',
      detail: 'Exited (128) 3 hours ago',
    });
  });

  it('one server failing does not affect the other', async () => {
    const sshRun = vi.fn(async (ip: string) => {
      if (ip === '2.2.2.2') {
        throw Object.assign(
          new Error(
            'Command failed: ssh -i /k -- root@2.2.2.2 docker ps\nssh: connect to host 2.2.2.2 port 22: Connection timed out',
          ),
          { stderr: 'ssh: connect to host 2.2.2.2 port 22: Connection timed out\nmore' },
        );
      }
      return 'letsgo-db\trunning\tUp 1h (healthy)\n';
    });
    const out = await checkWithContract('prod', composeHa, 'letsgo', { ...base(), sshRun });
    expect(out).not.toBeNull();
    expect(out?.p.error).toBeUndefined();
    expect(out?.p.rows).toHaveLength(1);
    expect(out?.s).toEqual({
      kind: 'compose',
      ip: '2.2.2.2',
      rows: [],
      error: 'ssh: connect to host 2.2.2.2 port 22: Connection timed out',
    });
  });

  it('skips ssh warning/banner lines in stderr and reports the real reason', async () => {
    const sshRun = vi.fn(async (ip: string) => {
      if (ip === '2.2.2.2') {
        throw Object.assign(new Error('Command failed: ssh -i /k -- root@2.2.2.2 docker ps'), {
          stderr:
            "Warning: Permanently added '2.2.2.2' (ED25519) to the list of known hosts.\n" +
            'ssh: connect to host 2.2.2.2 port 22: Connection refused',
        });
      }
      return 'letsgo-db\trunning\tUp 1h (healthy)\n';
    });
    const out = await checkWithContract('prod', composeHa, 'letsgo', { ...base(), sshRun });
    expect(out).not.toBeNull();
    expect(out?.s.error).toBe('ssh: connect to host 2.2.2.2 port 22: Connection refused');
  });

  it('falls through to the message when stderr is only warnings', async () => {
    const sshRun = vi.fn(async () => {
      throw Object.assign(new Error('Command failed: ssh -i /k -- root@1.1.1.1 docker ps'), {
        stderr:
          '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n' +
          "Warning: Permanently added '1.1.1.1' (ED25519) to the list of known hosts.\n",
      });
    });
    const out = await checkWithContract(
      'prod',
      { deployMode: 'compose', servers: [{ name: 'p', ip: '1.1.1.1' }] },
      'letsgo',
      { ...base(), sshRun },
    );
    expect(out).not.toBeNull();
    expect(out?.p.error).toBe('Command failed: ssh -i /k -- root@1.1.1.1 docker ps');
  });

  it('a timed-out server (wrapper timeout, empty stderr) reports "ssh timeout"', async () => {
    const sshRun = vi.fn(async (ip: string) => {
      if (ip === '2.2.2.2') {
        throw Object.assign(new Error('Command failed: ssh -i /k -- root@2.2.2.2 docker ps'), {
          timedOut: true,
          stderr: '',
        });
      }
      return 'letsgo-db\trunning\tUp 1h (healthy)\n';
    });
    const out = await checkWithContract('prod', composeHa, 'letsgo', { ...base(), sshRun });
    expect(out).not.toBeNull();
    expect(out?.s).toEqual({ kind: 'compose', ip: '2.2.2.2', rows: [], error: 'ssh timeout' });
  });

  it('a server with no ip is reported, not queried', async () => {
    const sshRun = vi.fn();
    const out = await checkWithContract(
      'prod',
      { deployMode: 'compose', servers: [{ name: 'p' }] },
      'letsgo',
      { ...base(), sshRun },
    );
    expect(out).toEqual({ p: { kind: 'compose', ip: '', rows: [], error: 'no ip recorded' } });
    expect(sshRun).not.toHaveBeenCalled();
  });

  it('bounds each server by timeoutMs', async () => {
    const sshRun = vi.fn(() => new Promise(() => {}));
    const out = await checkWithContract(
      'prod',
      { deployMode: 'compose', servers: [{ name: 'p', ip: '1.1.1.1' }] },
      'letsgo',
      {
        ...base(),
        sshRun,
        timeoutMs: 20,
      },
    );
    expect(out).not.toBeNull();
    expect(out?.p.error).toBe('ssh timeout');
  });

  it('k8s: one snapshot of the master, app rows and platform rollups', async () => {
    const items = [
      {
        kind: 'Pod',
        metadata: {
          name: 'app-bcd12-x',
          namespace: 'vibecarbon',
          ownerReferences: [{ kind: 'ReplicaSet', name: 'app-bcd12' }],
        },
        status: {
          phase: 'Running',
          containerStatuses: [{ ready: true, restartCount: 0, state: { running: {} } }],
        },
      },
      {
        kind: 'Pod',
        metadata: { name: 'source-controller-x', namespace: 'flux-system' },
        status: {
          phase: 'Running',
          containerStatuses: [{ ready: true, restartCount: 0, state: { running: {} } }],
        },
      },
      { kind: 'Node', status: { conditions: [{ type: 'Ready', status: 'True' }] } },
      { kind: 'Job', metadata: { name: 'backup-1', namespace: 'vibecarbon' } },
    ];
    const sshKubectl = vi.fn(async () => JSON.stringify({ kind: 'List', items }));
    const out = await checkWithContract(
      'prod',
      { deployMode: 'kubernetes', servers: [{ name: 'm', ip: '1.1.1.1', role: 'master' }] },
      'letsgo',
      {
        ...base(),
        sshKubectl,
        sshRun: vi.fn(),
      },
    );
    expect(sshKubectl.mock.calls.map((c) => c[2])).toEqual([SNAPSHOT_ARGV]);
    expect(sshKubectl.mock.calls[0][3]).toMatchObject({
      timeout: SNAPSHOT_TIMEOUT_MS,
      transportRetry: false,
    });
    expect(out).not.toBeNull();
    expect(out?.m).toEqual({
      kind: 'k8s',
      ip: '1.1.1.1',
      rows: [
        {
          name: 'app',
          container: 'app',
          health: 'healthy',
          label: 'healthy',
          detail: '',
          latencyMs: 0,
        },
      ],
      platform: { 'flux-system': { healthy: 1, total: 1, unhealthy: [] } },
      nodes: { ready: 1, total: 1 },
    });
  });

  it('k8s: rows read a snapshot shared with the rest of the run, never their own', async () => {
    const sshKubectl = vi.fn();
    const snapshot = {
      nodes: [{ status: { conditions: [{ type: 'Ready', status: 'False' }] } }],
      pods: [],
      jobs: [],
    };
    const snapshots = { get: vi.fn(async () => snapshot) };
    const out = await checkWithContract(
      'prod',
      { deployMode: 'kubernetes', servers: [{ name: 'm', ip: '1.1.1.1', role: 'master' }] },
      'letsgo',
      { ...base(), sshKubectl, sshRun: vi.fn(), snapshots },
    );
    expect(snapshots.get).toHaveBeenCalledWith('1.1.1.1');
    expect(sshKubectl).not.toHaveBeenCalled();
    expect(out?.m).toMatchObject({ rows: [], platform: {}, nodes: { ready: 0, total: 1 } });
  });

  it('k8s: a failed snapshot is an unreadable row with its one reason', async () => {
    const out = await checkWithContract(
      'prod',
      { deployMode: 'kubernetes', servers: [{ name: 'm', ip: '1.1.1.1', role: 'master' }] },
      'letsgo',
      {
        ...base(),
        sshKubectl: vi.fn(async () => {
          throw Object.assign(new Error('Command failed: ssh'), { timedOut: true, stderr: '' });
        }),
        sshRun: vi.fn(),
      },
    );
    expect(out?.m).toEqual({
      kind: 'k8s',
      ip: '1.1.1.1',
      rows: [],
      error: 'cluster snapshot failed: ssh timeout',
    });
  });

  it('k8s: unparseable kubectl output is an error row', async () => {
    const out = await checkWithContract(
      'prod',
      { deployMode: 'kubernetes', servers: [{ name: 'm', ip: '1.1.1.1', role: 'master' }] },
      'letsgo',
      {
        ...base(),
        sshKubectl: vi.fn(async () => 'error: You must be logged in'),
        sshRun: vi.fn(),
      },
    );
    expect(out).not.toBeNull();
    expect(out?.m).toEqual({
      kind: 'k8s',
      ip: '1.1.1.1',
      rows: [],
      error: 'cluster snapshot failed: kubectl output unparseable',
    });
  });
});
