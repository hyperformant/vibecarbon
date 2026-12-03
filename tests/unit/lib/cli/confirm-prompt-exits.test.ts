/**
 * The yes/no confirmation of each command that asks one and then stops the
 * run on anything but a yes: `backup`, `restore`, `failover` (k8s-ha,
 * compose-ha and `-abort`) and the compose `scale`.
 *
 * Each real command function is driven up to its prompt, and four answers are
 * pinned per site:
 *   - "no" exits 1 and prints "Aborted: not confirmed."
 *   - Ctrl-C/ESC exits 130 and prints "Operation cancelled."
 *   - "yes" goes on to the work
 *   - `-y` goes on without opening the prompt at all
 * plus the exact options clack receives (the message and nothing else, so the
 * highlighted answer stays clack's default).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordedEnv } from '../../../_shared/recorded-env.js';
import { createTempDir } from '../../../_shared/temp-dir.js';

/** Thrown by the first seam after each prompt: the run went on. */
class Past extends Error {}

const h = vi.hoisted(() => ({
  CANCEL: Symbol('clack:cancel'),
  confirm: vi.fn(),
  cancel: vi.fn(),
  projectConfig: {} as Record<string, unknown>,
  envConfig: {} as Record<string, unknown>,
  keyPath: '',
}));

vi.mock('@clack/prompts', async (orig) => {
  const quiet = () => {};
  return {
    ...(await orig<typeof import('@clack/prompts')>()),
    confirm: h.confirm,
    isCancel: (v: unknown) => v === h.CANCEL,
    cancel: h.cancel,
    intro: quiet,
    outro: quiet,
    note: quiet,
    spinner: () => ({ start: quiet, stop: quiet, message: quiet }),
    log: {
      info: quiet,
      warn: quiet,
      error: quiet,
      step: quiet,
      success: quiet,
      message: quiet,
    },
  };
});
vi.mock('../../../../src/lib/project-guard.js', () => ({
  assertInProjectDir: () => h.projectConfig,
}));
vi.mock('../../../../src/lib/cli/intro.js', () => ({ introCommand: () => {} }));
vi.mock('../../../../src/lib/cli/env-context.js', () => ({
  resolveEnvContext: async () => ({
    envName: 'prod',
    envConfig: h.envConfig,
    serverIp: '10.0.0.1',
  }),
}));
// No firewall refresh: nothing here reaches a provider API.
vi.mock('../../../../src/lib/operator-ip-gate.js', () => ({
  requireOperatorIpAccess: async () => {},
  requireEnvOperatorIpAccess: async () => {},
}));
vi.mock('../../../../src/lib/ssh.js', async (orig) => ({
  ...(await orig<typeof import('../../../../src/lib/ssh.js')>()),
  sshKeyPathFor: () => h.keyPath,
}));
// restore: one base backup in the bucket, and a db that binds the wal-g role.
vi.mock('../../../../src/lib/walg/restore-base.js', async (orig) => ({
  ...(await orig<typeof import('../../../../src/lib/walg/restore-base.js')>()),
  readEnvBaseBackups: async () => ({
    s3Config: { bucket: 'myapp-backups' },
    location: 's3://myapp-backups/backups/myapp/prod/walg/1',
    lineage: '1',
    backups: [
      {
        name: 'base_000000010000000000000002',
        timeline: 1,
        finishTime: new Date('2026-10-20T01:00:00Z'),
        sizeBytes: 1024,
        uncompressedBytes: 4096,
      },
    ],
  }),
}));
vi.mock('../../../../src/lib/deploy/walg-role.js', async (orig) => ({
  ...(await orig<typeof import('../../../../src/lib/deploy/walg-role.js')>()),
  composeDbMountsWalgRoleDir: async () => true,
}));
// restore's first step after its confirmations.
vi.mock('../../../../src/lib/tracker.js', () => ({
  createTracker: () => {
    throw new Past();
  },
}));
// scale: the Pulumi backend lookup, before its prompt.
vi.mock('../../../../src/lib/deploy/compose/server-state-sync.js', async (orig) => ({
  ...(await orig<typeof import('../../../../src/lib/deploy/compose/server-state-sync.js')>()),
  resolveServerStateOptions: async () => ({}),
}));

const { c } = await import('../../../../src/lib/colors.js');
const backup = await import('../../../../src/backup.js');
const restore = await import('../../../../src/restore.js');
const failover = await import('../../../../src/failover.js');
const scale = await import('../../../../src/scale.js');
const composeHa = await import('../../../../src/lib/deploy/compose/ha.js');
const { HetznerProvider } = await import('../../../../src/lib/providers/hetzner.js');
const { seedCatalog } = await import('../../helpers/catalog-fixtures.js');

const keyDir = createTempDir('vc-confirm-exits-');
h.keyPath = join(keyDir, 'id_ed25519');
writeFileSync(h.keyPath, 'not-a-key');

/** A spinner whose first use says the run went on (backup's first step). */
const pastSpinner = () => ({
  start: () => {
    throw new Past();
  },
  stop() {},
  message() {},
});
/** Both failover flows take their spinner right after the prompt. */
const pastTracker = {
  spinner: () => {
    throw new Past();
  },
};

const HA_SERVERS = {
  primary: { ip: '10.0.0.1', region: 'nbg1' },
  standby: { ip: '10.0.0.2', region: 'hel1' },
};

interface Site {
  name: string;
  message: string;
  /** Drive the command to its prompt. Rejects with Past once the run goes on. */
  run: (yes: boolean) => Promise<unknown>;
}

const SITES: Site[] = [
  {
    name: 'backup: create',
    message: `Create a database backup for ${c.bold('prod')} (10.0.0.5)?`,
    run: (yes) =>
      backup.runCreate({
        s: pastSpinner(),
        isCompose: true,
        s3Config: { bucket: 'bkt' },
        serverIp: '10.0.0.5',
        sshKeyPath: '/k',
        projectName: 'myapp',
        envName: 'prod',
        backupRetain: 3,
        yes,
        deps: {},
      } as never),
  },
  {
    name: 'restore',
    message: `Restore ${c.bold('base_000000010000000000000002')} to ${c.bold('prod')}?`,
    run: (yes) => {
      h.envConfig = { deployMode: 'compose', provider: 'hetzner', servers: [{ ip: '10.0.0.1' }] };
      h.projectConfig = { projectName: 'myapp', environments: { prod: h.envConfig } };
      return restore.run(
        [...(yes ? ['-y'] : []), 'prod', '-source', 'latest', '-confirm', 'prod'],
        {
          readWalGap: async () => null,
        },
      );
    },
  },
  {
    name: 'failover: k8s-ha',
    message: `Execute failover for ${c.bold('prod')}?`,
    run: (yes) =>
      failover.failoverHA(
        'prod',
        { domain: 'app.example.com' },
        { projectName: 'myapp' },
        { yes },
        pastTracker,
        { updateDns: false },
        { identify: () => HA_SERVERS, getKeyPath: () => '/k', keyExists: () => true },
      ),
  },
  {
    name: 'failover: -abort',
    message: `Call off the failover of ${c.bold('prod')} and keep the old primary?`,
    run: (yes) =>
      failover.runFailoverAbort(
        {
          envName: 'prod',
          envConfig: recordedEnv('k8s-ha', {
            ha: { failoverInFlight: { startedAt: '2026-12-01T00:00:00Z' } },
          }),
          projectConfig: { projectName: 'myapp' },
          parsed: { yes },
        },
        {
          backend: {},
          abort: async () => {
            throw new Past();
          },
        },
      ),
  },
  {
    name: 'failover: compose-ha',
    message: `Execute failover for ${c.bold('prod')}?`,
    run: (yes) =>
      composeHa.failoverComposeHA(
        'prod',
        recordedEnv('compose-ha', {
          ha: { primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } },
          servers: [
            { stack: 'prod-primary', ...HA_SERVERS.primary },
            { stack: 'prod-standby', ...HA_SERVERS.standby },
          ],
        }),
        { projectName: 'myapp' },
        { yes },
        pastTracker,
        { keyExists: () => true },
      ),
  },
  {
    name: 'scale: compose',
    message: 'Scale 1 server from cpx12 to cpx32?',
    run: async (yes) => {
      h.projectConfig = {
        projectName: 'myapp',
        environments: {
          prod: {
            status: 'deployed',
            provider: 'hetzner',
            deployMode: 'compose',
            region: 'nbg1',
            servers: [{ id: 1, ip: '203.0.113.10' }],
          },
        },
      };
      try {
        await scale.run([...(yes ? ['-y'] : []), 'prod', '-type', 'cpx32']);
      } catch (err) {
        // The first thing after the prompt reads the public key next to the
        // SSH key, and this test wrote none.
        if (String((err as Error).message).includes('id_ed25519.pub')) throw new Past();
        throw err;
      }
    },
  },
];

let restoreCatalog: () => void;
beforeEach(() => {
  h.confirm.mockReset();
  h.cancel.mockReset();
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`EXIT:${code}`);
  }) as never);
  restoreCatalog = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
  vi.spyOn(HetznerProvider, 'promptApiToken').mockResolvedValue('tok' as never);
  // The catalog is already seeded: no network.
  vi.spyOn(HetznerProvider, 'fetchServerTypes').mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  restoreCatalog();
});

describe.each(SITES)('$name: the confirmation prompt', ({ message, run }) => {
  it("asks its question with the message alone, so the default answer is clack's", async () => {
    h.confirm.mockResolvedValue(false);
    await run(false).catch(() => {});
    expect(h.confirm.mock.calls).toEqual([[{ message }]]);
  });

  it('"no" exits 1 and says the run was not confirmed', async () => {
    h.confirm.mockResolvedValue(false);
    await expect(run(false)).rejects.toThrow('EXIT:1');
    expect(process.exit).toHaveBeenCalledTimes(1);
    expect(h.cancel.mock.calls).toEqual([['Aborted: not confirmed.']]);
  });

  it('Ctrl-C exits 130 and says the operation was cancelled', async () => {
    h.confirm.mockResolvedValue(h.CANCEL);
    await expect(run(false)).rejects.toThrow('EXIT:130');
    expect(process.exit).toHaveBeenCalledTimes(1);
    expect(h.cancel.mock.calls).toEqual([['Operation cancelled.']]);
  });

  it('"yes" goes on', async () => {
    h.confirm.mockResolvedValue(true);
    await expect(run(false)).rejects.toBeInstanceOf(Past);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('-y goes on without asking', async () => {
    await expect(run(true)).rejects.toBeInstanceOf(Past);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
  });
});
