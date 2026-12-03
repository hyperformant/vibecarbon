/**
 * A deploy never resizes a running HA pair. Both sides' ups run in parallel
 * (compose-ha's two stacks, k8s-ha's two clusters), so a new -server-type on
 * a pair that has run would resize the primary and the standby in place at
 * the same time. The wizard refuses it, before the token prompt, and names
 * `scale`. A -server-type the primary already runs is dropped, so the deploy
 * keeps every server's recorded type, as a deploy without the flag does.
 *
 * A first deploy (nothing has run: no deployedAt) still takes the flag, and
 * single compose and single k8s are untouched.
 *
 * Harness as in standby-default-prompts.test.ts; the chained cases hand the
 * wizard's args to each tier's provision effect, as the orchestrator does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

const clackMock = await vi.hoisted(async () => {
  const { clackFake } = await import('../../_shared/clack-fake.js');
  return clackFake({
    fns: ['select', 'cancel', 'text', 'password', 'note', 'intro'],
    log: ['step', 'info', 'warn', 'error', 'success', 'message'],
    spinner: true,
    with: { isCancel: vi.fn(() => false), confirm: vi.fn(async () => true) },
  });
});
vi.mock('@clack/prompts', () => clackMock);

const disk = vi.hoisted(() => ({ envConfig: {} as Record<string, unknown> }));
vi.mock('../../../src/lib/config.js', () => ({
  loadProjectConfig: () => ({
    projectName: 'pairapp',
    bucketSalt: 'abc123',
    environments: { prod: disk.envConfig },
  }),
}));
vi.mock('../../../src/lib/telemetry/update-check.js', () => ({ printUpdateNotice: vi.fn() }));
vi.mock('../../../src/lib/deploy/delta.js', () => ({
  collectDeployDelta: () => ({}),
  formatDeployDeltaLines: () => [],
}));
vi.mock('../../../src/lib/deploy/preflight.js', () => ({
  assertOperatorConfig: vi.fn(),
  projectUpgradeProblem: () => null,
}));
vi.mock('../../../src/lib/ci-setup.js', () => ({ ciAvailable: () => false }));

// compose-ha's provision effect stops right after its type decision.
vi.mock('../../../src/lib/deploy/utils.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/deploy/utils.js')>()),
  generateSSHKeyPair: () => {
    throw new Error('STOP_AFTER_SERVER_TYPE_DECISION');
  },
}));
// k8s-ha's fan-out runs no cluster deploy and no replication work.
const deployK3s = vi.hoisted(() =>
  vi.fn(async (_opts: Record<string, unknown>) => ({
    masterIp: '1.1.1.1',
    dbIp: '2.2.2.2',
    kubeconfig: '/tmp/kubeconfig',
  })),
);
vi.mock('../../../src/lib/deploy/k8s/k3s.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/deploy/k8s/k3s.js')>()),
  deployK3s,
}));
vi.mock('../../../src/lib/deploy/k8s/ha/index.js', () => ({
  prepareReplicationTransport: vi.fn(async () => {}),
  configurePrimaryForReplication: vi.fn(async () => {}),
  setupReplication: vi.fn(async () => ({ streaming: true, lastState: '' })),
}));
vi.mock('../../../src/lib/deploy/k8s/ha/image-copy.js', () => ({
  copyAppImageToStandby: vi.fn(async () => ({ digest: 'sha256:aa', skipped: true })),
}));

import { COMPOSE_HA_EFFECTS } from '../../../src/lib/deploy/effects/compose-ha.js';
import { K8S_HA_EFFECTS } from '../../../src/lib/deploy/effects/k8s-ha.js';
import { gatherDeploymentConfig } from '../../../src/lib/deploy/prompts.js';
import { haStacksFrom } from '../../../src/lib/deploy/standby-types.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { S3CompatibleProvider } from '../../../src/lib/providers/s3-base.js';

const restores: Array<() => void> = [];

/** Run the wizard for env `prod` with `envConfig` on record; returns the args it was given too. */
async function runPrompts({
  mode,
  args = {},
  envConfig,
}: {
  mode: 'compose' | 'k8s';
  args?: Record<string, unknown>;
  envConfig: Record<string, unknown>;
}) {
  disk.envConfig = { provider: 'hetzner', ...envConfig };
  const given: Record<string, unknown> = {
    env: 'prod',
    provider: 'hetzner',
    [mode]: true,
    yes: true,
    ...args,
  };
  const out = await gatherDeploymentConfig(given);
  return { out, args: given };
}

/** A compose-ha pair: the primary stack's server, then the standby's. */
function composeHaPair(primaryType: string, standbyType: string, extra = {}) {
  return {
    deployMode: 'compose-ha',
    region: 'nbg1',
    secondaryRegion: 'fsn1',
    serverType: primaryType,
    ha: { enabled: true, primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } },
    servers: [
      { stack: 'prod-primary', id: '1', serverType: primaryType, region: 'nbg1' },
      { stack: 'prod-standby', id: '2', serverType: standbyType, region: 'fsn1' },
    ],
    ...extra,
  };
}

/** A k8s-ha pair; `primary` and `standby` are each side's master, db and worker types. */
function k8sHaPair(
  primary: [string, string, string],
  standby: [string, string, string],
  extra: Record<string, unknown> = {},
) {
  const [master, db, worker] = primary;
  return {
    deployMode: 'kubernetes',
    region: 'nbg1',
    secondaryRegion: 'fsn1',
    masterServerType: master,
    dbServerType: db,
    workerServerType: worker,
    ha: {
      enabled: true,
      primary: {
        stack: 'prod-primary',
        region: 'nbg1',
        masterServerType: master,
        dbServerType: db,
        workerServerType: worker,
      },
      standby: {
        stack: 'prod-standby',
        region: 'fsn1',
        masterServerType: standby[0],
        dbServerType: standby[1],
      },
      standbyWorkerSpec: { count: 1, serverType: standby[2] },
    },
    ...extra,
  };
}

const RAN = { deployedAt: '2026-11-30T12:00:00.000Z', status: 'deployed' };

/** compose-ha's provision effect, fed as the orchestrator feeds it; the types it would place. */
async function composeHaTypes(
  gathered: Record<string, unknown>,
  args: Record<string, unknown>,
  envConfig: Record<string, unknown>,
) {
  const ctx: Record<string, unknown> = {
    projectConfig: { projectName: 'pairapp' },
    environment: 'prod',
    sshKeyPath: '/tmp/never-created',
    region: gathered.region,
    secondaryRegion: gathered.secondaryRegion,
    serverType: gathered.serverType,
    serverTypeRequested: !!args.serverType,
    apiToken: 'test-token',
    imageRef: 'ghcr.io/owner/repo:tag',
    envConfig: { provider: 'hetzner', ...envConfig },
    onProgress: () => {},
  };
  await expect(COMPOSE_HA_EFFECTS.haProvisionServers(ctx)).rejects.toThrow(
    'STOP_AFTER_SERVER_TYPE_DECISION',
  );
  return { primary: ctx.primaryStackServerType, standby: ctx.standbyServerType };
}

/** k8s-ha's fan-out, fed as the orchestrator feeds it; each cluster's types. */
async function k8sHaTypes(
  gathered: Record<string, unknown>,
  args: Record<string, unknown>,
  envConfig: Record<string, unknown>,
) {
  deployK3s.mockClear();
  await K8S_HA_EFFECTS.haK8sProvisionClusters({
    options: {
      projectName: 'pairapp',
      environment: 'prod',
      provider: 'hetzner',
      region: gathered.region,
      secondaryRegion: gathered.secondaryRegion,
      masterServerType: gathered.masterServerType,
      dbServerType: gathered.dbServerType,
      workerServerType: gathered.workerServerType,
      serverType: gathered.serverType,
      envConfig: { provider: 'hetzner', ...envConfig },
      haStacks: haStacksFrom(envConfig),
      serverTypeRequested: !!args.serverType,
    },
  });
  const side = (role: string) => {
    const call = deployK3s.mock.calls.map(([o]) => o).find((o) => o.role === role);
    return [call?.masterServerType, call?.dbServerType, call?.workerServerType];
  };
  return { primary: side('primary'), standby: side('standby') };
}

describe('deploy -server-type on a running HA pair', () => {
  beforeEach(() => {
    vi.spyOn(console, 'clear').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(HetznerProvider, 'promptApiToken').mockResolvedValue('a'.repeat(64));
    // The seeded catalog stands in for the live fetch.
    vi.spyOn(HetznerProvider, 'fetchServerTypes').mockResolvedValue(undefined as never);
    vi.spyOn(HetznerProvider, 'promptObjectStorageCredentials').mockResolvedValue({
      accessKey: 'ABCDEFGHIJ0123456789',
      secretKey: 'x'.repeat(40),
      source: 'prompt',
    } as never);
    vi.spyOn(S3CompatibleProvider.prototype, 'validateCredentials').mockResolvedValue({
      valid: true,
    });
    restores.push(seedCatalog(HetznerProvider, '2026-10-22/hetzner'));
  });

  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
    vi.restoreAllMocks();
    clackMock.log.error.mockClear();
  });

  describe('a new type is refused before anything, naming scale', () => {
    const refusal = (tier: string, type: string) =>
      `prod runs ${tier}, and a deploy never changes a running pair's server type: it would ` +
      'resize the primary and the standby in place at the same time, with nothing to fail over ' +
      `to while both are down. to move it to ${type}, use scale, which never resizes both ` +
      `sides at once:\nvibecarbon scale prod -type ${type}`;

    it('compose-ha', async () => {
      await expect(
        runPrompts({
          mode: 'compose',
          args: { ha: true, serverType: 'cpx32' },
          envConfig: { ...composeHaPair('cpx22', 'cpx22'), ...RAN },
        }),
      ).rejects.toThrow(/exit 1/);
      expect(String(clackMock.log.error.mock.calls[0][0])).toBe(refusal('compose-ha', 'cpx32'));
      // Refused ahead of the token prompt: nothing was asked, read or created.
      expect(HetznerProvider.promptApiToken).not.toHaveBeenCalled();
    });

    it('k8s-ha', async () => {
      await expect(
        runPrompts({
          mode: 'k8s',
          args: { ha: true, serverType: 'cpx32' },
          envConfig: {
            ...k8sHaPair(['cpx22', 'cpx12', 'cpx22'], ['cpx22', 'cpx12', 'cpx22']),
            ...RAN,
          },
        }),
      ).rejects.toThrow(/exit 1/);
      expect(String(clackMock.log.error.mock.calls[0][0])).toBe(refusal('k8s-ha', 'cpx32'));
      expect(HetznerProvider.promptApiToken).not.toHaveBeenCalled();
    });

    it('k8s-ha: one role on another type is a change (the flag sizes every role)', async () => {
      // master and worker run cpx22, the db cpx12: -server-type cpx22 would resize the db.
      await expect(
        runPrompts({
          mode: 'k8s',
          args: { ha: true, serverType: 'cpx22' },
          envConfig: {
            ...k8sHaPair(['cpx22', 'cpx12', 'cpx22'], ['cpx22', 'cpx12', 'cpx22']),
            ...RAN,
          },
        }),
      ).rejects.toThrow(/exit 1/);
      expect(String(clackMock.log.error.mock.calls[0][0])).toContain(
        'vibecarbon scale prod -type cpx22',
      );
    });

    it('compose-ha after a failover: the type is read from the role primary', async () => {
      // ha.primary names the -standby stack, whose server runs cpx32; the
      // retired birth primary and the env-level type are cpx22.
      const failedOver = {
        ...composeHaPair('cpx22', 'cpx32', {
          ha: {
            enabled: true,
            primary: { stack: 'prod-standby' },
            standby: { stack: 'prod-primary' },
          },
        }),
        ...RAN,
      };
      await expect(
        runPrompts({
          mode: 'compose',
          args: { ha: true, serverType: 'cpx22' },
          envConfig: failedOver,
        }),
      ).rejects.toThrow(/exit 1/);
      const { args } = await runPrompts({
        mode: 'compose',
        args: { ha: true, serverType: 'cpx32' },
        envConfig: failedOver,
      });
      expect(args.serverType).toBeNull();
    });

    it('the refusal has no em dash', async () => {
      await expect(
        runPrompts({
          mode: 'compose',
          args: { ha: true, serverType: 'cpx32' },
          envConfig: { ...composeHaPair('cpx22', 'cpx22'), ...RAN },
        }),
      ).rejects.toThrow(/exit 1/);
      expect(String(clackMock.log.error.mock.calls[0][0])).not.toContain('—');
    });
  });

  describe('the type the primary runs resizes nothing, on either side', () => {
    it('compose-ha: both stacks keep their recorded types (the standby was scaled alone)', async () => {
      const envConfig = { ...composeHaPair('cpx22', 'cpx42'), ...RAN };
      const { out, args } = await runPrompts({
        mode: 'compose',
        args: { ha: true, serverType: 'cpx22' },
        envConfig,
      });
      expect(args.serverType).toBeNull();
      // With the flag kept, the standby would have been resized back to cpx22.
      expect(await composeHaTypes(out, args, envConfig)).toEqual({
        primary: 'cpx22',
        standby: 'cpx42',
      });
    });

    it('k8s-ha after a failover: both clusters keep their recorded types', async () => {
      // The promoted side runs cpx32 everywhere; the top-level types are the
      // birth primary's cpx22. With the flag kept, the serving primary would
      // have been resized to them.
      const envConfig = {
        ...k8sHaPair(['cpx22', 'cpx22', 'cpx22'], ['cpx22', 'cpx22', 'cpx22']),
        ...RAN,
      };
      const ha = envConfig.ha as Record<string, Record<string, unknown>>;
      ha.primary = {
        stack: 'prod-standby',
        region: 'fsn1',
        masterServerType: 'cpx32',
        dbServerType: 'cpx32',
        workerServerType: 'cpx32',
      };
      ha.standby = {
        stack: 'prod-primary',
        region: 'nbg1',
        masterServerType: 'cpx22',
        dbServerType: 'cpx22',
      };
      envConfig.region = 'fsn1';
      envConfig.secondaryRegion = 'nbg1';
      const { out, args } = await runPrompts({
        mode: 'k8s',
        args: { ha: true, serverType: 'cpx32' },
        envConfig,
      });
      expect(args.serverType).toBeNull();
      expect(await k8sHaTypes(out, args, envConfig)).toEqual({
        primary: ['cpx32', 'cpx32', 'cpx32'],
        standby: ['cpx22', 'cpx22', 'cpx22'],
      });
    });
  });

  describe('unchanged', () => {
    it('a redeploy without -server-type: compose-ha keeps both recorded types', async () => {
      const envConfig = { ...composeHaPair('cpx22', 'cpx42'), ...RAN };
      const { out, args } = await runPrompts({ mode: 'compose', args: { ha: true }, envConfig });
      expect(await composeHaTypes(out, args, envConfig)).toEqual({
        primary: 'cpx22',
        standby: 'cpx42',
      });
    });

    it('a redeploy without -server-type: k8s-ha keeps both recorded types', async () => {
      const envConfig = {
        ...k8sHaPair(['cpx22', 'cpx12', 'cpx22'], ['cpx32', 'cpx12', 'cpx32']),
        ...RAN,
      };
      const { out, args } = await runPrompts({ mode: 'k8s', args: { ha: true }, envConfig });
      expect(await k8sHaTypes(out, args, envConfig)).toEqual({
        primary: ['cpx22', 'cpx12', 'cpx22'],
        standby: ['cpx32', 'cpx12', 'cpx32'],
      });
    });

    it('a first deploy of compose-ha takes -server-type for both stacks', async () => {
      const { out, args } = await runPrompts({
        mode: 'compose',
        args: { ha: true, serverType: 'cpx32', region: 'nbg1', secondaryRegion: 'fsn1' },
        envConfig: {},
      });
      expect(args.serverType).toBe('cpx32');
      expect(out.serverType).toBe('cpx32');
      expect(await composeHaTypes(out, args, {})).toEqual({ primary: 'cpx32', standby: 'cpx32' });
    });

    it('a rerun of a first compose-ha deploy that stopped part way still takes it', async () => {
      // Its servers exist (persist-pending-config recorded them), but it never
      // finished: no deployedAt, nothing serves yet.
      const envConfig = { ...composeHaPair('cpx22', 'cpx22'), status: 'deploying' };
      const { out, args } = await runPrompts({
        mode: 'compose',
        args: { ha: true, serverType: 'cpx32' },
        envConfig,
      });
      expect(args.serverType).toBe('cpx32');
      expect(await composeHaTypes(out, args, envConfig)).toEqual({
        primary: 'cpx32',
        standby: 'cpx32',
      });
    });

    it('a first deploy of k8s-ha takes -server-type for both clusters', async () => {
      const { out, args } = await runPrompts({
        mode: 'k8s',
        args: { ha: true, serverType: 'cpx32', region: 'nbg1', secondaryRegion: 'fsn1' },
        envConfig: {},
      });
      expect(args.serverType).toBe('cpx32');
      expect(await k8sHaTypes(out, args, {})).toEqual({
        primary: ['cpx32', 'cpx32', 'cpx32'],
        standby: ['cpx32', 'cpx32', 'cpx32'],
      });
    });

    it('single compose and single k8s keep the flag', async () => {
      for (const [mode, envConfig] of [
        ['compose', { deployMode: 'compose', region: 'nbg1', serverType: 'cpx22', ...RAN }],
        [
          'k8s',
          {
            deployMode: 'kubernetes',
            region: 'nbg1',
            masterServerType: 'cpx22',
            dbServerType: 'cpx12',
            workerServerType: 'cpx22',
            ...RAN,
          },
        ],
      ] as const) {
        const { args } = await runPrompts({ mode, args: { serverType: 'cpx32' }, envConfig });
        expect(args.serverType).toBe('cpx32');
      }
    });
  });
});
