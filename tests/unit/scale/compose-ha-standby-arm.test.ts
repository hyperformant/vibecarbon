/**
 * compose-ha scale: the standby arm never restores (Decision 3).
 *
 * A standby replacement restored from the bucket comes up as an independent
 * primary that nothing streams to: silent split-brain. The standby arm
 * reseeds the replacement from the primary instead (configureStandbyReplication,
 * the staged reseed restore's compose-ha re-seed runs) and proves it streaming
 * with the primary's system identifier. With both arms, it waits for the
 * primary arm and reseeds from the NEW primary. A reseed it cannot prove marks
 * replication degraded.
 */
import { describe, expect, it, vi } from 'vitest';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';

const LINEAGE = '7699032860122738725';
const PUSHED = 'base_000000010000000000000004';

const h = vi.hoisted(() => ({
  // The nodes a psql runner answers for as the primary (out of recovery).
  primaries: new Set(['9.9.9.1', '1.1.1.1']),
  events: [] as string[],
  reseeds: [] as Array<{ standby: string; primary: string; primaryHost: string }>,
  tunnels: [] as Array<{ primaryIp: string; standbyIp: string }>,
  streaming: { value: true },
  // Standbys that never stream, whatever h.streaming says.
  notStreaming: new Set<string>(),
  outro: [] as string[],
  failRestore: { value: false },
  // The server replacement record is refused (its send to the state bucket failed).
  refuseRecord: { value: false },
  recorded: [] as string[],
  degraded: { value: 0 },
}));

vi.mock('@clack/prompts', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    spinner: () => ({ start() {}, stop() {}, message() {} }),
    log: { info() {}, warn() {}, error() {}, step() {}, success() {}, message() {} },
    note() {},
    outro(msg: string) {
      h.outro.push(msg);
    },
  };
});

vi.mock('../../../src/lib/config.js', async (orig) =>
  (await import('../helpers/scale-cutover-stub.js')).stubProjectConfig(await orig()),
);

vi.mock('../../../src/lib/walg/restore-base.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/lib/walg/restore-base.js')>();
  return {
    ...actual,
    resolveS3Config: async () => ({ bucket: 'b', endpoint: 'e', region: 'r' }),
    readEnvBaseBackups: async () => ({
      s3Config: { bucket: 'b' },
      lineage: LINEAGE,
      backups: [{ name: PUSHED, finishTime: new Date('2026-10-20T00:00:00Z') }],
    }),
  };
});

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    backupCompose: async (ip: string) => {
      h.events.push(`backup:${ip}`);
      return { result: 'pushed', name: PUSHED };
    },
    waitForSSH: async () => true,
    setupServer: async () => {},
    setupServerFiles: async () => {},
    pullComposeImages: async () => {},
    startComposeStack: async (ip: string) => {
      h.events.push(`up:${ip}`);
    },
    restoreCompose: async (ip: string) => {
      h.events.push(`restore:${ip}`);
      if (h.failRestore.value) throw new Error('restore failed');
    },
    dockerLoginOnServer: async () => {},
    isLocalOnlyImageTag: () => false,
    setupComposeBackupCron: async () => {},
    sshRunAsync: async (ip: string, _k: string, cmd: string) => {
      if (cmd.includes('docker-compose.replication.yml <<')) h.events.push(`overlay:${ip}`);
      return cmd.includes('compose-backup.sh') ? 'VC_CRON_REMOVED' : '';
    },
  };
});

vi.mock('../../../src/lib/deploy/compose/ha.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    stopOldPrimaryWriters: async () => ({ ok: true, reached: true, stopped: ['myapp-app'] }),
    startOldPrimaryWriters: async () => true,
    composePsqlRunner: (ip: string) => async (sql: string) =>
      sql === '__ip__'
        ? h.primaries.has(ip)
          ? 'primary'
          : `standby:${ip}`
        : sql.includes('pg_switch_wal')
          ? '000000010000000000000003'
          : sql.includes('pg_stat_archiver')
            ? '000000010000000000000003|'
            : '',
    demoteComposeWalgRole: async ({ oldPrimaryIp }: { oldPrimaryIp: string }) => {
      h.events.push(`demote:${oldPrimaryIp}`);
      return true;
    },
    openWireguardPortUfw: async () => {},
    openWireguardPortHetznerFirewall: async () => {},
    ensurePrimaryReplicationAccess: async (ip: string) => {
      h.events.push(`primary-access:${ip}`);
    },
    configureStandbyReplication: async (
      standby: string,
      primary: string,
      _k: string,
      _p: string,
      o: { primaryHost: string },
    ) => {
      h.events.push(`reseed:${standby}<-${primary}`);
      h.reseeds.push({ standby, primary, primaryHost: o.primaryHost });
      return true;
    },
  };
});

vi.mock('../../../src/lib/deploy/write-fence.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return (await import('../helpers/scale-cutover-stub.js')).stubWriteFence(actual);
});

vi.mock('../../../src/lib/deploy/compose/server-state-sync.js', async (orig) =>
  (await import('../helpers/scale-cutover-stub.js')).stubServerStateSync(await orig(), (e) => {
    if (h.refuseRecord.value && e.startsWith('state:record:')) {
      throw new Error(
        "could not record the server replacement record, so the old server's removal did not start.",
      );
    }
    h.events.push(e);
  }),
);

vi.mock('../../../src/lib/deploy/wireguard.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    exchangeAndBringUpTunnel: async (t: { primaryIp: string; standbyIp: string }) => {
      h.tunnels.push({ primaryIp: t.primaryIp, standbyIp: t.standbyIp });
    },
  };
});

vi.mock('../../../src/lib/deploy/failover-guard.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    // The primary reads out of recovery; a standby reads in recovery, streaming
    // (or not), with the same system identifier.
    readReplicaState: async ({ exec }: { exec: (s: string) => Promise<string> }) => {
      const who = await exec('__ip__');
      const isPrimary = who === 'primary';
      const streams = h.streaming.value && !h.notStreaming.has(who.replace('standby:', ''));
      return {
        inRecovery: !isPrimary,
        systemIdentifier: LINEAGE,
        receiverStatus: isPrimary ? null : streams ? 'streaming' : 'startup',
      };
    },
    markStandbyProven: (_c: unknown, sysid: string) => {
      h.recorded.push(sysid);
    },
    markStandbyUnproven: () => {
      h.degraded.value += 1;
    },
  };
});

vi.mock('../../../src/lib/deploy/replication.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    fenceDatabaseWrites: async () => ({ terminated: 0 }),
    unfenceDatabaseWrites: async () => true,
    // One read is the whole proof window here.
    verifyStreaming: async ({ readState }: { readState: () => Promise<string> }) => {
      const s = await readState();
      return { streaming: s === 'streaming', lastState: s };
    },
  };
});

vi.mock('../../../src/lib/walg/post-promote-backup.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    pushBaseBackupAfterPromote: async ({ ip }: { ip: string }) => {
      h.events.push(`push:${ip}`);
      return { name: 'base_000000020000000000000005' };
    },
  };
});

// The new server's ghcr.io login is not under test here
// (compose-scale-image-delta.test.ts covers it).
vi.mock('../../../src/lib/deploy/compose/ghcr-login.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  ensureGhcrLoginOn: async () => 'absent',
}));

vi.mock('../../../src/lib/ssh.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  // The real argv contract (tests/_shared/ssh-contract.ts).
  const { contractSshRun } = await import('../../_shared/ssh-contract.js');
  const { answerRoleWrite } = await import('../helpers/scale-cutover-stub.js');
  return {
    ...actual,
    sshRun: contractSshRun(answerRoleWrite((ip, role) => h.events.push(`role:${ip}:${role}`))),
    sshRunScript: async () => '',
  };
});

const { SCALE_EFFECTS } = await import('../../../src/scale.js');

const NEW_PRIMARY = '9.9.9.1';
const NEW_STANDBY = '9.9.9.2';
const OLD_PRIMARY = '1.1.1.1';
const OLD_STANDBY = '2.2.2.2';

function makeCtx(target: 'both' | 'primary' | 'standby') {
  const primary = { ip: OLD_PRIMARY, id: 'p-old', role: 'primary', name: 'myapp-prod-primary' };
  const standby = { ip: OLD_STANDBY, id: 's-old', role: 'standby', name: 'myapp-prod-standby' };
  let n = 0;
  const provider = {
    createServer: vi.fn(async (args: { name: string }) => {
      n += 1;
      return { id: args.name.includes('standby') ? 's-new' : 'p-new', n };
    }),
    waitForServer: vi.fn(async (id: string) => ({
      public_net: { ipv4: { ip: id === 's-new' ? NEW_STANDBY : NEW_PRIMARY } },
    })),
    deleteServer: vi.fn(async (id: string) => {
      h.events.push(`delete:${id}`);
    }),
    renameServer: vi.fn(async () => {}),
  };
  const targetServers =
    target === 'both' ? [primary, standby] : target === 'primary' ? [primary] : [standby];
  return {
    provider,
    ctx: {
      tier: 'compose-ha',
      provider,
      Provider: HetznerProvider,
      newType: 'cpx31',
      region: 'fsn1',
      sshKeyId: 42,
      envConfig: {
        deployMode: 'compose-ha',
        backup: { lineage: LINEAGE },
        servers: [primary, standby],
      },
      projectConfig: { projectName: 'myapp', environments: {} },
      projectName: 'myapp',
      environment: 'prod',
      sshKeyPath: '/key',
      domain: null,
      services: {},
      dnsProvider: null,
      apiToken: 'tok',
      servers: [primary, standby],
      targetServers,
    } as Record<string, unknown>,
  };
}

function reset() {
  h.events.length = 0;
  h.reseeds.length = 0;
  h.tunnels.length = 0;
  h.recorded.length = 0;
  h.degraded.value = 0;
  h.streaming.value = true;
  h.notStreaming.clear();
  h.outro.length = 0;
  h.failRestore.value = false;
  h.refuseRecord.value = false;
}

describe('compose-ha scale: the standby arm reseeds, never restores', () => {
  it('with both arms, the standby replacement reseeds from the NEW primary, after the primary arm', async () => {
    reset();
    const { provider, ctx } = makeCtx('both');
    await SCALE_EFFECTS.scaleServers(ctx);
    // Exactly one restore, on the new primary; none on the new standby.
    expect(h.events.filter((e) => e.startsWith('restore:'))).toEqual([`restore:${NEW_PRIMARY}`]);
    // No backup and no fence of the old standby.
    expect(h.events).not.toContain(`backup:${OLD_STANDBY}`);
    expect(h.events).not.toContain(`demote:${OLD_STANDBY}`);
    expect(h.reseeds).toEqual([
      { standby: NEW_STANDBY, primary: NEW_PRIMARY, primaryHost: '10.99.0.1' },
    ]);
    // Tunnel between the two new nodes, by birth stack.
    expect(h.tunnels).toEqual([{ primaryIp: NEW_PRIMARY, standbyIp: NEW_STANDBY }]);
    // Reseeded after the primary arm's restore.
    expect(h.events.indexOf(`reseed:${NEW_STANDBY}<-${NEW_PRIMARY}`)).toBeGreaterThan(
      h.events.indexOf(`restore:${NEW_PRIMARY}`),
    );
    // Both new nodes got the replication overlay before their stack came up.
    expect(h.events.indexOf(`overlay:${NEW_STANDBY}`)).toBeLessThan(
      h.events.indexOf(`up:${NEW_STANDBY}`),
    );
    expect(h.events.indexOf(`overlay:${NEW_PRIMARY}`)).toBeLessThan(
      h.events.indexOf(`up:${NEW_PRIMARY}`),
    );
    expect(h.recorded).toEqual([LINEAGE]);
    expect(h.degraded.value).toBe(0);
    expect(provider.deleteServer).toHaveBeenCalledWith('p-old');
    expect(provider.deleteServer).toHaveBeenCalledWith('s-old');
    // Pulumi state follows each arm, by birth stack: recorded before the old
    // server's delete, synced after it.
    for (const [stack, oldId, newId] of [
      ['prod-primary', 'p-old', 'p-new'],
      ['prod-standby', 's-old', 's-new'],
    ]) {
      const record = h.events.indexOf(`state:record:${stack}:${newId}`);
      const del = h.events.indexOf(`delete:${oldId}`);
      const marked = h.events.indexOf(`state:old-deleted:${stack}`);
      const sync = h.events.indexOf(`state:sync:${stack}:${newId}`);
      expect(record).toBeGreaterThan(-1);
      expect(record).toBeLessThan(del);
      expect(marked).toBeGreaterThan(del);
      expect(sync).toBeGreaterThan(marked);
    }
  });

  it('standby only: reseeds from the live primary; nothing is fenced, backed up or restored', async () => {
    reset();
    const { ctx } = makeCtx('standby');
    await SCALE_EFFECTS.scaleServers(ctx);
    expect(h.events.some((e) => e.startsWith('restore:') || e.startsWith('backup:'))).toBe(false);
    expect(h.events.some((e) => e.startsWith('demote:'))).toBe(false);
    expect(h.reseeds).toEqual([
      { standby: NEW_STANDBY, primary: OLD_PRIMARY, primaryHost: '10.99.0.1' },
    ]);
    expect(h.events).toContain(`primary-access:${OLD_PRIMARY}`);
  });

  it('primary only: the existing standby is reseeded from the new primary', async () => {
    reset();
    const { ctx } = makeCtx('primary');
    await SCALE_EFFECTS.scaleServers(ctx);
    expect(h.reseeds).toEqual([
      { standby: OLD_STANDBY, primary: NEW_PRIMARY, primaryHost: '10.99.0.1' },
    ]);
    expect(h.tunnels).toEqual([{ primaryIp: NEW_PRIMARY, standbyIp: OLD_STANDBY }]);
  });

  it('a reseed it cannot prove streaming marks replication degraded and records no identifier', async () => {
    reset();
    h.streaming.value = false;
    const { ctx } = makeCtx('both');
    await SCALE_EFFECTS.scaleServers(ctx);
    expect(h.degraded.value).toBe(1);
    expect(h.recorded).toEqual([]);
    // M4: the outro says so.
    await SCALE_EFFECTS.scaleFinishComposeOutro({
      ...ctx,
      currentType: 'cpx21',
      provider: { ...(ctx.provider as object) },
    });
    expect(h.outro.at(-1)).toMatch(
      /Replication is degraded: run vibecarbon deploy prod to resync the standby/,
    );
  });

  it('standby only, unproven: keeps the old standby, deletes the new one, rejoins the old one and fails', async () => {
    reset();
    h.notStreaming.add(NEW_STANDBY);
    const { provider, ctx } = makeCtx('standby');
    await expect(SCALE_EFFECTS.scaleServers(ctx)).rejects.toThrow(
      /the new standby 9\.9\.9\.2 could not be proven streaming, so it was deleted and the old standby 2\.2\.2\.2 kept; it streams from the primary again/,
    );
    expect(provider.deleteServer).toHaveBeenCalledWith('s-new');
    expect(provider.deleteServer).not.toHaveBeenCalledWith('s-old');
    // The second rejoin points the tunnel and replication back at the old standby.
    expect(h.reseeds.map((r) => r.standby)).toEqual([NEW_STANDBY, OLD_STANDBY]);
    expect(h.tunnels.at(-1)).toEqual({ primaryIp: OLD_PRIMARY, standbyIp: OLD_STANDBY });
    expect(
      (ctx.targetServers as Array<{ _replacement?: unknown }>)[0]._replacement,
    ).toBeUndefined();
  });

  it('both arms, primary arm fails before the flip: the standby arm deletes its new server, the old pair stays', async () => {
    reset();
    h.failRestore.value = true;
    const { provider, ctx } = makeCtx('both');
    await expect(SCALE_EFFECTS.scaleServers(ctx)).rejects.toThrow(/restore failed/);
    expect(provider.deleteServer).toHaveBeenCalledWith('p-new');
    expect(provider.deleteServer).toHaveBeenCalledWith('s-new');
    expect(provider.deleteServer).not.toHaveBeenCalledWith('p-old');
    expect(provider.deleteServer).not.toHaveBeenCalledWith('s-old');
    // Nothing was reseeded and no tunnel moved.
    expect(h.reseeds).toEqual([]);
    expect(h.tunnels).toEqual([]);
  });

  // The standby arm stops before it waits on the primary arm, so nothing
  // awaits the wait when the primary arm fails and rejects it. That rejection
  // must not surface as an unhandled one: the primary arm's own failure is
  // the one reported.
  it('both arms, standby arm fails before it waits, then the primary arm fails: one failure, nothing unhandled', async () => {
    reset();
    h.failRestore.value = true;
    const { provider, ctx } = makeCtx('both');
    provider.createServer.mockImplementation(async (args: { name: string }) => {
      if (args.name.includes('standby')) throw new Error('standby server create failed');
      return { id: 'p-new', n: 1 };
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(SCALE_EFFECTS.scaleServers(ctx)).rejects.toThrow(/restore failed/);
      // Let a stray rejection surface before asserting there was none.
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(provider.deleteServer).toHaveBeenCalledWith('p-new');
    expect(provider.deleteServer).not.toHaveBeenCalledWith('p-old');
    expect(provider.deleteServer).not.toHaveBeenCalledWith('s-old');
    expect(h.reseeds).toEqual([]);
  });
});

describe('compose-ha scale: each replacement gets its wal-g role file before its first up', () => {
  it('scale writes primary on the replacement before its first up', async () => {
    reset();
    const { ctx } = makeCtx('primary');
    await SCALE_EFFECTS.scaleServers(ctx);
    const seq = h.events;
    expect(seq.indexOf(`role:${NEW_PRIMARY}:primary`)).toBeGreaterThanOrEqual(0);
    expect(seq.indexOf(`role:${NEW_PRIMARY}:primary`)).toBeLessThan(
      seq.indexOf(`up:${NEW_PRIMARY}`),
    );
    expect(seq.filter((e) => e.startsWith('role:'))).toEqual([`role:${NEW_PRIMARY}:primary`]);
  });

  it('a replaced compose-ha standby gets standby before its first up (C10)', async () => {
    reset();
    const { ctx } = makeCtx('standby');
    await SCALE_EFFECTS.scaleServers(ctx);
    const seq = h.events;
    expect(seq.indexOf(`role:${NEW_STANDBY}:standby`)).toBeGreaterThanOrEqual(0);
    expect(seq.indexOf(`role:${NEW_STANDBY}:standby`)).toBeLessThan(
      seq.indexOf(`up:${NEW_STANDBY}`),
    );
    expect(seq.filter((e) => e.startsWith('role:'))).toEqual([`role:${NEW_STANDBY}:standby`]);
  });

  it('with both arms, each new node gets its own role', async () => {
    reset();
    const { ctx } = makeCtx('both');
    await SCALE_EFFECTS.scaleServers(ctx);
    expect(h.events.filter((e) => e.startsWith('role:')).sort()).toEqual([
      `role:${NEW_PRIMARY}:primary`,
      `role:${NEW_STANDBY}:standby`,
    ]);
  });
});

describe('compose-ha scale: an old standby whose delete fails', () => {
  it('still points config and state at the new standby, then fails naming the old one for cleanup', async () => {
    reset();
    const { provider, ctx } = makeCtx('standby');
    provider.deleteServer.mockImplementation(async (id: string) => {
      if (id === 's-old') throw new Error('api 503\nbody');
      h.events.push(`delete:${id}`);
    });
    await expect(SCALE_EFFECTS.scaleServers(ctx)).rejects.toThrow(
      'the new standby 9.9.9.2 serves, but deleting the old server 2.2.2.2 (id s-old, myapp-prod-standby) ' +
        'failed: api 503. It keeps billing and nothing tracks it any more: delete it in the Hetzner Cloud console.',
    );
    // The new standby is the record, in Pulumi state too; the delete never landed.
    expect(h.events).toContain('state:sync:prod-standby:s-new');
    expect(h.events).not.toContain('state:old-deleted:prod-standby');
  });
});

// The record is sent to the project's state bucket before the delete, and its
// writer rejects when it did not get there (guard-journal-push.test.ts). By
// then the new standby streams and the old one no longer does, so stopping
// there would leave a serving server nothing names.
describe('compose-ha scale: a standby whose replacement record is refused', () => {
  it('keeps the old standby, points config and state at the new one, then fails naming the old one for cleanup', async () => {
    reset();
    h.refuseRecord.value = true;
    const { provider, ctx } = makeCtx('standby');
    await expect(SCALE_EFFECTS.scaleServers(ctx)).rejects.toThrow(
      'the new standby 9.9.9.2 serves, but deleting the old server 2.2.2.2 (id s-old, myapp-prod-standby) ' +
        "failed: could not record the server replacement record, so the old server's removal did not start. " +
        'It keeps billing and nothing tracks it any more: delete it in the Hetzner Cloud console.',
    );
    expect(provider.deleteServer).not.toHaveBeenCalledWith('s-old');
    expect(h.events).toContain('state:sync:prod-standby:s-new');
  });
});

describe('rejoinComposeStandby on a pair that has failed over', () => {
  it('never reseeds (C2): marks replication degraded and names the deploy', async () => {
    reset();
    const { rejoinComposeStandby } = await import(
      '../../../src/lib/deploy/compose/scale-cutover.js'
    );
    const warnings: string[] = [];
    // Roles inverted against the stacks: the -primary stack's node is the standby.
    const primary = { ip: OLD_STANDBY, role: 'primary', name: 'myapp-prod-standby' };
    const standby = { ip: OLD_PRIMARY, role: 'standby', name: 'myapp-prod-primary' };
    const out = await rejoinComposeStandby({
      environment: 'prod',
      projectName: 'myapp',
      envConfig: { deployMode: 'compose-ha', servers: [standby, primary] },
      primary: { ip: primary.ip, entry: primary },
      standby: { ip: standby.ip, entry: standby },
      sshKeyPath: '/key',
      deps: { warn: (m: string) => warnings.push(m) },
    });
    expect(out).toBe('degraded');
    expect(h.reseeds).toEqual([]);
    expect(h.degraded.value).toBe(1);
    expect(warnings[0]).toMatch(/has failed over at some point.*vibecarbon deploy prod/);
  });
});
