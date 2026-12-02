import { describe, expect, it, vi } from 'vitest';
import {
  formatEnvironmentsSummary,
  formatHealthLines,
  formatReplicationLine,
  formatServerLines,
  isEnvironmentUnhealthy,
  isEnvironmentUnreadable,
  renderEnvironment,
} from '../../../src/status.js';

const notes = vi.hoisted(() => [] as string[]);
vi.mock('@clack/prompts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@clack/prompts')>()),
  note: (message: string) => {
    notes.push(message);
  },
}));

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI stripping for assertions
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
const row = (container: string, health: string, label = health, detail = '') => ({
  name: container,
  container,
  health,
  label,
  detail,
  latencyMs: 0,
});
const servers = [
  { id: 'a', name: 'prod-primary', ip: '1.1.1.1', serverType: 'cpx31' },
  { id: 'b', name: 'prod-standby', ip: '2.2.2.2', serverType: 'cpx31' },
];

describe('formatServerLines', () => {
  it('healthy compose servers collapse to one rollup line each', () => {
    const lines = formatServerLines(servers, {
      containers: {
        'prod-primary': {
          kind: 'compose',
          ip: '1.1.1.1',
          rows: [row('db', 'healthy'), row('app', 'healthy')],
        },
        'prod-standby': {
          kind: 'compose',
          ip: '2.2.2.2',
          rows: [row('db', 'healthy'), row('app', 'healthy')],
        },
      },
    }).map(strip);
    expect(lines).toEqual([
      '  prod-primary     1.1.1.1         cpx31',
      '    containers ● 2/2 healthy',
      '  prod-standby     2.2.2.2         cpx31',
      '    containers ● 2/2 healthy',
    ]);
  });

  it('non-healthy rows expand under the rollup; done rows are neither counted nor shown', () => {
    const lines = formatServerLines([servers[0]], {
      containers: {
        'prod-primary': {
          kind: 'compose',
          ip: '1.1.1.1',
          rows: [
            row('db', 'healthy'),
            row('app', 'unhealthy', 'exited', 'Exited (128) 3 hours ago'),
            row('x-setup', 'done'),
            row('traefik', 'starting'),
          ],
        },
      },
    }).map(strip);
    expect(lines).toEqual([
      '  prod-primary     1.1.1.1         cpx31',
      '    containers ● 1/3 healthy',
      '      app                         ● exited  Exited (128) 3 hours ago',
      '      traefik                     ● starting  ',
    ]);
  });

  it('k8s rollup carries nodes and platform namespaces; a short namespace is an exception line', () => {
    const lines = formatServerLines([servers[0]], {
      containers: {
        'prod-primary': {
          kind: 'k8s',
          ip: '1.1.1.1',
          rows: [row('app', 'healthy'), row('db-0', 'healthy')],
          platform: {
            'flux-system': { healthy: 4, total: 4 },
            'cert-manager': { healthy: 2, total: 3 },
          },
          nodes: { ready: 3, total: 3 },
        },
      },
    }).map(strip);
    expect(lines).toEqual([
      '  prod-primary     1.1.1.1         cpx31',
      '    pods ● 2/2 healthy · nodes 3/3 ready · flux-system 4/4 · cert-manager 2/3',
      '      cert-manager                ○ 2/3 healthy  ',
    ]);
  });

  it('a short platform namespace lists each unhealthy pod with its reason', () => {
    const lines = formatServerLines([servers[0]], {
      containers: {
        'prod-primary': {
          kind: 'k8s',
          ip: '1.1.1.1',
          rows: [row('app', 'healthy')],
          platform: {
            'kube-system': {
              healthy: 5,
              total: 7,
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
            },
          },
          nodes: { ready: 2, total: 2 },
        },
      },
    }).map(strip);
    expect(lines.slice(1)).toEqual([
      '    pods ● 1/1 healthy · nodes 2/2 ready · kube-system 5/7',
      '      kube-system/cluster-autoscaler ● pending  0/2 nodes are available',
      '      kube-system/metrics-server  ● CrashLoopBackOff  restarts 4',
    ]);
  });

  // A read that failed is no verdict: yellow "unreadable" with its reason,
  // never red. The reason says what failed (a timeout, a refused connection).
  it('a failed read renders as unreadable in yellow, not as a red verdict', () => {
    const lines = formatServerLines([servers[0]], {
      containers: {
        'prod-primary': {
          kind: 'k8s',
          ip: '1.1.1.1',
          rows: [],
          error: 'cluster snapshot failed: ssh timeout',
        },
      },
    });
    expect(strip(lines[1])).toBe('    pods ● unreadable  cluster snapshot failed: ssh timeout');
    expect(lines[1]).toContain('\x1b[33m');
    expect(lines[1]).not.toContain('\x1b[31m');
  });

  it('without containers data the server line stands alone (unchanged behaviour)', () => {
    expect(formatServerLines([servers[0]], {}).map(strip)).toEqual([
      '  prod-primary     1.1.1.1         cpx31',
    ]);
  });

  it('keeps the provider status when serverInfo is present', () => {
    const lines = formatServerLines([servers[0]], {
      serverInfo: { a: { status: 'running', serverType: 'cpx31' } },
      containers: {
        'prod-primary': { kind: 'compose', ip: '1.1.1.1', rows: [row('db', 'healthy')] },
      },
    }).map(strip);
    expect(lines[0]).toBe('  prod-primary     1.1.1.1         ● running  cpx31');
  });

  it('colours the rollup green when all healthy, yellow otherwise', () => {
    const ok = formatServerLines([servers[0]], {
      containers: { 'prod-primary': { kind: 'compose', ip: '', rows: [row('db', 'healthy')] } },
    });
    const bad = formatServerLines([servers[0]], {
      containers: { 'prod-primary': { kind: 'compose', ip: '', rows: [row('db', 'starting')] } },
    });
    expect(ok[1]).toContain('\x1b[32m');
    expect(bad[1]).toContain('\x1b[33m');
    const nodesShort = formatServerLines([servers[0]], {
      containers: {
        'prod-primary': {
          kind: 'k8s',
          ip: '',
          rows: [row('app', 'healthy')],
          platform: {},
          nodes: { ready: 2, total: 3 },
        },
      },
    });
    expect(nodesShort[1]).toContain('\x1b[33m');
  });
});

describe('formatHealthLines', () => {
  it('renders the db detail from the real /ready shape', () => {
    const lines = formatHealthLines({
      url: 'https://x/api/health/ready',
      ok: true,
      status: 200,
      latencyMs: 42,
      data: {
        status: 'ready',
        timestamp: 't',
        services: { database: 'connected' },
      },
    }).map(strip);
    expect(lines).toEqual([
      'Health',
      '  https://x/api/health/ready',
      '  ● healthy  42ms  (db: connected, ready)',
    ]);
  });
  it('renders a failed probe with its error or status', () => {
    expect(
      formatHealthLines({ url: 'u', ok: false, status: 503, latencyMs: 0 }).map(strip)[2],
    ).toBe('  ● unhealthy  (HTTP 503)');
    expect(
      formatHealthLines({ url: 'u', ok: false, error: 'timeout', latencyMs: 0 }).map(strip)[2],
    ).toBe('  ● unhealthy  (timeout)');
  });
});

describe('isEnvironmentUnhealthy', () => {
  const healthyEntry = {
    config: {},
    checks: {
      remoteHealth: { ok: true },
      containers: {
        p: {
          kind: 'k8s',
          ip: '',
          rows: [row('app', 'healthy'), row('job', 'done')],
          platform: { 'flux-system': { healthy: 1, total: 1 } },
          nodes: { ready: 1, total: 1 },
        },
      },
    },
  };
  it('is false when the probe is ok and every server is clean', () => {
    expect(isEnvironmentUnhealthy(healthyEntry)).toBe(false);
  });
  it('is true on probe failure', () => {
    expect(
      isEnvironmentUnhealthy({
        ...healthyEntry,
        checks: { ...healthyEntry.checks, remoteHealth: { ok: false } },
      }),
    ).toBe(true);
  });
  it('is true on a non-healthy row, a platform shortfall or a node shortfall', () => {
    const with_ = (server: object) => ({
      ...healthyEntry,
      checks: { ...healthyEntry.checks, containers: { p: server } },
    });
    expect(
      isEnvironmentUnhealthy(with_({ kind: 'compose', ip: '', rows: [row('db', 'starting')] })),
    ).toBe(true);
    expect(
      isEnvironmentUnhealthy(
        with_({
          kind: 'k8s',
          ip: '',
          rows: [],
          platform: { 'cert-manager': { healthy: 2, total: 3 } },
          nodes: { ready: 1, total: 1 },
        }),
      ),
    ).toBe(true);
    expect(
      isEnvironmentUnhealthy(
        with_({ kind: 'k8s', ip: '', rows: [], platform: {}, nodes: { ready: 0, total: 1 } }),
      ),
    ).toBe(true);
  });
  it('a server that could not be read is unreadable, never unhealthy', () => {
    const unread = {
      ...healthyEntry,
      checks: {
        ...healthyEntry.checks,
        containers: {
          ...healthyEntry.checks.containers,
          s: { kind: 'k8s', ip: '', rows: [], error: 'cluster snapshot failed: ssh timeout' },
        },
      },
    };
    expect(isEnvironmentUnhealthy(unread)).toBe(false);
    expect(isEnvironmentUnreadable(unread)).toBe(true);
    expect(isEnvironmentUnreadable(healthyEntry)).toBe(false);
  });
  it('is false with no containers data and an ok probe (pre-existing behaviour)', () => {
    expect(isEnvironmentUnhealthy({ config: {}, checks: { remoteHealth: { ok: true } } })).toBe(
      false,
    );
    expect(isEnvironmentUnhealthy({ config: {}, checks: {} })).toBe(false);
  });
});

describe('formatEnvironmentsSummary', () => {
  const ok = { checks: { remoteHealth: { ok: true }, containers: {} } };
  const bad = { checks: { remoteHealth: { ok: false } } };
  const unread = {
    checks: {
      remoteHealth: { ok: true },
      containers: { p: { kind: 'k8s', ip: '', rows: [], error: 'cluster snapshot failed: x' } },
    },
  };
  it('counts unhealthy environments', () => {
    expect(strip(formatEnvironmentsSummary({ a: ok, b: bad }))).toBe(
      'Environments   2 deployed, 1 unhealthy',
    );
  });
  it('an environment it could not read is counted apart, never as healthy or unhealthy', () => {
    const line = formatEnvironmentsSummary({ a: ok, b: unread });
    expect(strip(line)).toBe('Environments   2 deployed, 0 unhealthy, 1 unreadable');
    expect(line).toContain('\x1b[33m1 unreadable');
  });
  it('none deployed', () => {
    expect(strip(formatEnvironmentsSummary({}))).toBe('Environments   none deployed');
  });
});

describe('formatReplicationLine', () => {
  it('streaming with its lag', () => {
    expect(
      strip(formatReplicationLine({ streaming: true, state: 'streaming', lagBytes: 2048 })),
    ).toBe('streaming (lag: 2 KiB)');
  });
  it('a standby that is not streaming is red: DR not guaranteed', () => {
    const line = formatReplicationLine({ streaming: false, state: 'no standby connected' });
    expect(strip(line)).toBe('no standby connected: DR not guaranteed');
    expect(line).toContain('\x1b[31m');
  });
  it('a probe that could not read says unreadable and why, in yellow', () => {
    const line = formatReplicationLine({
      streaming: false,
      state: 'unknown',
      error: 'cluster snapshot failed: ssh timeout',
    });
    expect(strip(line)).toBe('unreadable (cluster snapshot failed: ssh timeout)');
    expect(line).toContain('\x1b[33m');
    expect(line).not.toContain('\x1b[31m');
  });
});

/**
 * Add-ons start in the background after the core stack (services/
 * addon-start.js), so a deploy can finish with one still starting or failed.
 * status shows each one's state, and a failed one with its reason; a failed
 * add-on makes the environment need attention, a starting one does not.
 */
describe('formatServerLines: background add-ons', () => {
  const sc = (addons: Array<{ name: string; state: string; reason: string }>) => ({
    containers: {
      'prod-primary': {
        kind: 'compose',
        ip: '1.1.1.1',
        rows: [row('db', 'healthy'), row('app', 'healthy')],
        addons,
      },
    },
  });

  it('all running: one rollup line', () => {
    const lines = formatServerLines(
      [servers[0]],
      sc([
        { name: 'observability', state: 'running', reason: '' },
        { name: 'n8n', state: 'running', reason: '' },
      ]),
    ).map(strip);
    expect(lines).toContain('    add-ons ● 2/2 running');
  });

  it('starting and failed add-ons get their own line, a failure with its reason', () => {
    const checks = sc([
      { name: 'observability', state: 'starting', reason: '' },
      { name: 'n8n', state: 'failed', reason: 'did not become healthy: n8n exited (1)' },
    ]);
    const lines = formatServerLines([servers[0]], checks).map(strip);
    expect(lines).toContain('    add-ons ● 0/2 running');
    expect(lines).toContain('      observability               ● starting  ');
    expect(lines).toContain(
      '      n8n                         ● failed  did not become healthy: n8n exited (1)',
    );
    expect(isEnvironmentUnhealthy({ checks })).toBe(true);
  });

  it('a stopped add-on needs attention too, with its reason', () => {
    const checks = sc([{ name: 'n8n', state: 'stopped', reason: 'no n8n container' }]);
    const lines = formatServerLines([servers[0]], checks).map(strip);
    expect(lines).toContain('      n8n                         ● stopped  no n8n container');
    expect(isEnvironmentUnhealthy({ checks })).toBe(true);
  });

  it('starting alone does not make the environment unhealthy', () => {
    const checks = sc([{ name: 'observability', state: 'starting', reason: '' }]);
    expect(isEnvironmentUnhealthy({ checks })).toBe(false);
  });
});

/**
 * M-C1: a failed first k8s-ha deploy can leave only the early DNS write's
 * floating IPs under ha.primary/standby. That is not an HA environment yet:
 * a side counts only once its stack is recorded.
 */
describe('isHaConfigured', () => {
  it('floating IPs alone are not HA', async () => {
    const { isHaConfigured } = await import('../../../src/status.js');
    expect(
      isHaConfigured({
        ha: { primary: { floatingIp: '203.0.113.1' }, standby: { floatingIp: '203.0.113.2' } },
      }),
    ).toBe(false);
    expect(isHaConfigured({ ha: { writeFence: {} } })).toBe(false);
    expect(isHaConfigured({})).toBe(false);
  });

  // Minor 5: the deploy skeleton (orchestrator.js saveSkeletonEnv) writes
  // `ha: { enabled, failoverRegion, ...standby types or pendingStandby }`
  // before anything is provisioned. A first deploy that died there is not HA.
  it('the deploy skeleton alone is not HA (k8s-ha and compose-ha shapes)', async () => {
    const { isHaConfigured } = await import('../../../src/status.js');
    expect(
      isHaConfigured({
        deployMode: 'kubernetes',
        secondaryRegion: 'hel1',
        ha: {
          enabled: true,
          failoverRegion: 'hel1',
          standby: { masterServerType: 'cx23', dbServerType: 'cx23' },
          standbyWorkerSpec: { serverType: 'cpx21' },
        },
      }),
    ).toBe(false);
    expect(
      isHaConfigured({
        deployMode: 'compose-ha',
        ha: {
          enabled: true,
          failoverRegion: 'hel1',
          pendingStandby: { region: 'hel1', serverType: 'cx23' },
        },
      }),
    ).toBe(false);
  });

  it('a recorded stack is, on either HA tier: ha.primary / ha.standby name one', async () => {
    const { isHaConfigured } = await import('../../../src/status.js');
    expect(
      isHaConfigured({ ha: { primary: { stack: 'e4-primary', floatingIp: '203.0.113.1' } } }),
    ).toBe(true);
    expect(
      isHaConfigured({
        deployMode: 'compose-ha',
        ha: {
          enabled: true,
          failoverRegion: 'hel1',
          primary: { stack: 'e2-primary' },
          standby: { stack: 'e2-standby' },
        },
        servers: [
          { name: 'q-e2-primary', ip: '1.1.1.1', stack: 'e2-primary' },
          { name: 'q-e2-standby', ip: '2.2.2.2', stack: 'e2-standby' },
        ],
      }),
    ).toBe(true);
    // A presence check: an ambiguous pair is still a pair, and never throws.
    expect(
      isHaConfigured({
        ha: { primary: { stack: 'e2-primary' }, standby: { stack: 'e2-primary' } },
      }),
    ).toBe(true);
  });
});

describe('renderEnvironment: the HA row names the standby region', () => {
  // Every HA deploy records `secondaryRegion` (and repeats it as
  // `ha.failoverRegion`). Nothing writes a top-level `failoverRegion`.
  const pair = {
    deployMode: 'compose-ha',
    provider: 'hetzner',
    ha: {
      enabled: true,
      failoverRegion: 'hel1',
      primary: { stack: 'production-primary' },
      standby: { stack: 'production-standby' },
    },
    servers: [
      { name: 'q-primary', ip: '1.1.1.1', stack: 'production-primary' },
      { name: 'q-standby', ip: '2.2.2.2', stack: 'production-standby' },
    ],
  };

  it('from secondaryRegion', () => {
    notes.length = 0;
    renderEnvironment('production', { ...pair, secondaryRegion: 'hel1' }, {});
    expect(strip(notes.join('\n'))).toContain('HA             Enabled (failover: hel1)');
  });

  it('and says only Enabled for a record without one', () => {
    notes.length = 0;
    renderEnvironment('production', pair, {});
    expect(strip(notes.join('\n'))).toMatch(/^HA {13}Enabled$/m);
  });
});

describe('renderEnvironment: restart rows', () => {
  it('prints the Restart due row when checks.hostState holds a due server', () => {
    notes.length = 0;
    renderEnvironment(
      'production',
      { deployMode: 'compose', provider: 'hetzner', servers: [] },
      {
        hostState: [
          {
            name: 'master',
            reporting: true,
            state: {
              host: 'master',
              rebootRequired: true,
              since: '2026-11-15T03:12:00Z',
              packages: ['linux-image-6.8.0-90-generic'],
            },
          },
        ],
      },
    );
    expect(strip(notes.join('\n'))).toContain(
      'Restart due    master needs a restart for linux-image-6.8.0-90-generic (since Nov 15), run vibecarbon update production to install it',
    );
  });

  it('prints nothing about restarts when no server is due', () => {
    notes.length = 0;
    renderEnvironment(
      'production',
      { deployMode: 'compose', provider: 'hetzner', servers: [] },
      {
        hostState: [
          {
            name: 'master',
            reporting: true,
            state: { host: 'master', rebootRequired: false, since: null, packages: [] },
          },
        ],
      },
    );
    expect(strip(notes.join('\n'))).not.toContain('Restart');
  });
});

describe('renderEnvironment: git sync where flux ships the code', () => {
  const gitSync = {
    branch: 'main',
    current: { sha: 'b'.repeat(40), message: 'newer' },
    deployed: { sha: 'a'.repeat(40), message: 'older' },
    commitsAhead: 3,
  };
  const render = (envConfig: Record<string, unknown>, sync: unknown = gitSync) => {
    notes.length = 0;
    renderEnvironment(
      'prod',
      { provider: 'hetzner', servers: [], ...envConfig },
      { gitSync: sync },
    );
    const text = strip(notes.join('\n'));
    return text.slice(text.indexOf('Git Sync'));
  };

  it('a cluster flux runs: says ci/cd ships the code and how to see the last build, and asks for no redeploy', () => {
    const text = render(
      { deployMode: 'kubernetes', cicd: true },
      { branch: 'main', current: null, deployed: null, commitsAhead: null },
    );
    expect(text.split('\n').map((l) => l.trim())).toEqual([
      'Git Sync',
      'ci/cd ships the code here: a green build of main is the deploy',
      'see the last one with:',
      'gh run list --workflow vibecarbon-build.yml --branch main --limit 1',
    ]);
    expect(text).not.toMatch(/redeploy/i);
  });

  it('a stale commit an older version recorded beside the marker is not shown as what runs', () => {
    const text = render({ deployMode: 'kubernetes', cicd: true, deployedCommit: 'a'.repeat(40) });
    expect(text).toContain('ci/cd ships the code here');
    expect(text).not.toContain('Deployed');
    expect(text).not.toContain('Current');
  });

  it('a compose env with the marker still shows its deployed commit: only a k8s cluster has flux', () => {
    const text = render({ deployMode: 'compose', cicd: true, deployedCommit: 'a'.repeat(40) });
    expect(text).toContain('Deployed   aaaaaaa "older"');
    expect(text).toContain('Current    bbbbbbb "newer" (+3 commits ahead)');
    expect(text).not.toContain('ci/cd ships');
  });

  it('no commit on record and no flux: says what records one, never to redeploy', () => {
    const text = render(
      { deployMode: 'kubernetes' },
      { branch: 'main', current: null, deployed: null, commitsAhead: null },
    );
    expect(text).toContain(
      'no deployed commit on record: a deploy from a git checkout records the one it builds',
    );
    expect(text).not.toMatch(/redeploy/i);
  });
});
