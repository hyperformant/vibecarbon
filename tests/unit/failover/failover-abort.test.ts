/**
 * `vibecarbon failover <env> -abort` (HA-correctness final review C1).
 *
 * The deadlock it breaks: a failover journal is set and the standby can no
 * longer be proven, so deploy refuses (journal), a rerun of failover refuses
 * (standby unreadable or mismatched) and every rerun keeps the old primary
 * fenced. -abort fences the STANDBY instead (its db stopped and proven down),
 * lifts the old primary's fence, starts its writers, clears the journal and
 * marks replication degraded so the next deploy reseeds the standby.
 *
 * Also the message census: every refusal that fires while a journal is set
 * names `vibecarbon failover <env> -abort`, never a command that refuses.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { argvOver, composeRoleReply, composeRoleWriteOf } from '../helpers/compose-role-ssh.js';
import { k8sRoleReply } from '../helpers/k8s-role-kubectl.js';

vi.mock('../../../src/lib/ssh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/ssh.js')>()),
  getPostgresPod: vi.fn(async () => 'db-0'),
  sshKubectl: vi.fn(async () => ''),
}));

const { abortFailover, recordFailoverAbort } = await import(
  '../../../src/lib/deploy/failover-abort.js'
);
const { composeFailoverAbortBackend } = await import('../../../src/lib/deploy/compose/ha.js');
const { k8sFailoverAbortBackend, SPEC } = await import('../../../src/failover.js');
const guard = await import('../../../src/lib/deploy/failover-guard.js');
const { assertRolePrimaryWritable } = await import('../../../src/lib/deploy/write-fence.js');
const { composeHaStandbyResyncHint } = await import(
  '../../../src/lib/deploy/compose/ha-role-swap.js'
);

const JOURNAL = { id: 'j1', target: 'standby', systemIdentifier: '7412345678901234567' };
const ABORT = /vibecarbon failover prod -abort/;

/** The pair's roles (resolvePair); an abort keeps them. */
const ROLES = { primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } };

const journalEnv = (over: Record<string, unknown> = {}) => ({
  deployMode: 'compose-ha',
  replication: 'streaming',
  servers: [
    { name: 'myapp-prod-primary', stack: 'prod-primary', ip: '10.0.0.1' },
    { name: 'myapp-prod-standby', stack: 'prod-standby', ip: '10.0.0.2' },
  ],
  ...over,
  ha: {
    enabled: true,
    systemIdentifier: JOURNAL.systemIdentifier,
    failoverInFlight: JOURNAL,
    ...ROLES,
  },
});

/** A backend whose every step records its name, with overridable verdicts. */
const fakeBackend = (over: Record<string, unknown> = {}) => {
  const calls: string[] = [];
  const step = (name: string, value: unknown) => async () => {
    calls.push(name);
    return value;
  };
  return {
    calls,
    backend: {
      ips: { primary: '10.0.0.1', standby: '10.0.0.2' },
      stopDbHint: "ssh root@10.0.0.2 'docker stop myapp-db'",
      unfenceHint: 'psql -c reset',
      // The failover never promoted: the standby is still in recovery.
      readStandbyLineage: step('readStandbyLineage', {
        inRecovery: true,
        systemIdentifier: JOURNAL.systemIdentifier,
        timeline: null,
      }),
      stopStandbyDb: step('stopStandbyDb', { ok: true }),
      disarmStandby: step('disarmStandby', true),
      repointDns: step('repointDns', { ok: true }),
      primaryReachable: step('primaryReachable', true),
      unfencePrimary: step('unfencePrimary', true),
      armPrimary: step('armPrimary', true),
      writeBackupFence: step('writeBackupFence', { ok: true }),
      startPrimaryWriters: step('startPrimaryWriters', true),
      ...over,
    },
  };
};

const run = (envConfig: object, backend: object) => {
  const record = vi.fn();
  const lines: string[] = [];
  const warnings: string[] = [];
  const result = abortFailover({
    environment: 'prod',
    envConfig,
    backend,
    log: (l: string) => lines.push(l),
    warn: (l: string) => warnings.push(l),
    record,
  });
  return { result, record, lines, warnings };
};

describe('abortFailover: order and refusals', () => {
  it('refuses with no journal set, touching nothing', async () => {
    const { calls, backend } = fakeBackend();
    const { result, record } = run({ ha: { enabled: true } }, backend);
    await expect(result).rejects.toThrow(/Abort refused: no failover is in flight for prod/);
    expect(calls).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses when the standby db cannot be proven down: nothing else runs, nothing saved', async () => {
    const { calls, backend } = fakeBackend({
      stopStandbyDb: async () => {
        calls.push('stopStandbyDb');
        return { ok: false, reason: 'the node did not answer' };
      },
    });
    const { result, record } = run(journalEnv(), backend);
    await expect(result).rejects.toThrow(
      /could not prove the standby's database \(10\.0\.0\.2\) stopped \(the node did not answer\).*docker stop myapp-db.*rerun vibecarbon failover prod -abort/,
    );
    expect(calls).toEqual(['readStandbyLineage', 'stopStandbyDb']);
    expect(record).not.toHaveBeenCalled();
  });

  it('fences the standby before anything on the primary, then saves once with the lift proven', async () => {
    const { calls, backend } = fakeBackend();
    const { result, record, warnings } = run(journalEnv(), backend);
    await expect(result).resolves.toEqual({ fenceLifted: true, warnings: [] });
    expect(calls).toEqual([
      'readStandbyLineage',
      'stopStandbyDb',
      'disarmStandby',
      'repointDns',
      'primaryReachable',
      'unfencePrimary',
      'armPrimary',
      'writeBackupFence',
      'startPrimaryWriters',
    ]);
    expect(record).toHaveBeenCalledWith(
      { environment: 'prod' },
      {
        fenceLifted: true,
        backupFence: { written: true, at: expect.any(String) },
        discardableStandby: null,
      },
    );
    expect(warnings).toEqual([]);
  });

  it('a dead old primary: the journal still clears, the fence marker stays for the next deploy', async () => {
    const { calls, backend } = fakeBackend({ primaryReachable: async () => false });
    const { result, record, warnings } = run(journalEnv(), backend);
    await expect(result).resolves.toMatchObject({ fenceLifted: false });
    expect(calls).not.toContain('unfencePrimary');
    expect(record).toHaveBeenCalledWith(
      { environment: 'prod' },
      { fenceLifted: false, backupFence: null, discardableStandby: null },
    );
    expect(warnings.join('\n')).toMatch(/does not answer.*next vibecarbon deploy prod/);
  });

  it('a lift that cannot be proven warns with the manual fix and keeps the marker', async () => {
    const { backend } = fakeBackend({ unfencePrimary: async () => false });
    const { result, record, warnings } = run(journalEnv(), backend);
    await expect(result).resolves.toMatchObject({ fenceLifted: false });
    expect(record).toHaveBeenCalledWith(
      { environment: 'prod' },
      {
        fenceLifted: false,
        backupFence: { written: true, at: expect.any(String) },
        discardableStandby: null,
      },
    );
    expect(warnings.join('\n')).toMatch(/could not lift the database write fence.*psql -c reset/);
  });

  it('manual DNS (no repointDns) skips the flip; a failed flip names the record to set', async () => {
    const manual = fakeBackend({ repointDns: null });
    await run(journalEnv(), manual.backend).result;
    expect(manual.calls).not.toContain('repointDns');

    const failed = fakeBackend({ repointDns: async () => ({ ok: false, reason: 'token unset' }) });
    const { result, warnings } = run(journalEnv(), failed.backend);
    await result;
    expect(warnings.join('\n')).toMatch(
      /token unset.*A records \(apex and wildcard\) to 10\.0\.0\.1/,
    );
  });
});

describe('abortFailover: the standby copy it gives up (final review I1)', () => {
  const PROMOTED = { inRecovery: false, systemIdentifier: JOURNAL.systemIdentifier, timeline: 3 };

  it('a standby the promote reached is read BEFORE it is stopped and recorded as discardable', async () => {
    const { calls, backend } = fakeBackend({
      readStandbyLineage: async () => {
        calls.push('readStandbyLineage');
        return PROMOTED;
      },
    });
    const { result, record, lines, warnings } = run(journalEnv(), backend);
    await result;
    expect(calls.slice(0, 2)).toEqual(['readStandbyLineage', 'stopStandbyDb']);
    expect(record.mock.calls[0][1].discardableStandby).toEqual({
      ip: '10.0.0.2',
      systemIdentifier: JOURNAL.systemIdentifier,
      timeline: 3,
      at: expect.any(String),
    });
    expect(lines.join('\n')).toMatch(
      /standby 10\.0\.0\.2 was out of recovery on timeline 3[\s\S]*next vibecarbon deploy prod reseeds over it/,
    );
    expect(warnings).toEqual([]);
  });

  it('a standby still in recovery needs no record and gets no warning', async () => {
    const { backend } = fakeBackend();
    const { result, record, warnings } = run(journalEnv(), backend);
    await result;
    expect(record.mock.calls[0][1].discardableStandby).toBeNull();
    expect(warnings).toEqual([]);
  });

  it.each([
    ['answers nothing', async () => null],
    [
      'throws',
      async () => {
        throw new Error('ssh: connect refused');
      },
    ],
  ])(
    'a standby whose lineage read %s: no record, and a warning naming the deploy refusal and the doc',
    async (_n, read) => {
      const { backend } = fakeBackend({ readStandbyLineage: read });
      const { result, record, warnings } = run(journalEnv(), backend);
      await expect(result).resolves.toMatchObject({ fenceLifted: true });
      expect(record.mock.calls[0][1].discardableStandby).toBeNull();
      expect(warnings.join('\n')).toMatch(
        /could not read the standby's lineage \(10\.0\.0\.2\)[\s\S]*the next deploy refuses to reseed it[\s\S]*docs\/technical\.md[\s\S]*vibecarbon deploy prod$/,
      );
    },
  );
});

describe('recordFailoverAbort: the one save', () => {
  let dir: string;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const seed = (env: Record<string, unknown>) => {
    dir = createTempDir('vc-abort-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({ projectName: 'myapp', environments: { prod: env } }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  };
  const readEnv = () => readProjectConfigFile(dir).environments.prod;

  it('clears the journal, drops the identifier, marks degraded, and clears the marker on a proven lift', () => {
    seed(journalEnv({ ha: undefined }) as Record<string, unknown>);
    const env = readEnv();
    env.ha.writeFence = { node: 'myapp-prod-primary', ip: '10.0.0.1', at: 'x' };
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({ projectName: 'myapp', environments: { prod: env } }),
    );
    recordFailoverAbort({ environment: 'prod' }, { fenceLifted: true });
    const after = readEnv();
    expect(after.ha).toEqual({ enabled: true, ...ROLES });
    expect(after.replication).toBe('degraded');
    expect(after.degraded).toBe(true);
    expect(after.servers).toHaveLength(2);
  });

  it('records the discardable standby, and an abort that read none drops an older record', () => {
    const rec = {
      ip: '10.0.0.2',
      systemIdentifier: JOURNAL.systemIdentifier,
      timeline: 3,
      at: 'x',
    };
    seed(journalEnv() as Record<string, unknown>);
    recordFailoverAbort({ environment: 'prod' }, { fenceLifted: true, discardableStandby: rec });
    expect(readEnv().ha.discardableStandby).toEqual(rec);
    recordFailoverAbort({ environment: 'prod' }, { fenceLifted: true });
    expect(readEnv().ha).not.toHaveProperty('discardableStandby');
  });

  it('keeps the write-fence marker when the lift was not proven', () => {
    const env = journalEnv() as Record<string, unknown> & { ha: Record<string, unknown> };
    env.ha.writeFence = { node: 'myapp-prod-primary', ip: '10.0.0.1', at: 'x' };
    seed(env);
    recordFailoverAbort({ environment: 'prod' }, { fenceLifted: false });
    expect(readEnv().ha).toEqual({
      enabled: true,
      ...ROLES,
      writeFence: { node: 'myapp-prod-primary', ip: '10.0.0.1', at: 'x' },
    });
  });
});

describe('compose-ha abort backend', () => {
  const make = (
    answers: Record<string, string | false>,
    over: Record<string, unknown> = {},
    envConfig: Record<string, unknown> = journalEnv(),
  ) => {
    const commands: Array<{ ip: string; command: string }> = [];
    const rearm = vi.fn(async () => {});
    const backend = composeFailoverAbortBackend({
      envName: 'prod',
      envConfig,
      projectName: 'myapp',
      sshKeyPath: '/k',
      deps: {
        run: async (ip: string, _k: string, command: string) => {
          commands.push({ ip, command });
          for (const [needle, out] of Object.entries(answers)) {
            if (command.includes(needle)) return out;
          }
          return '';
        },
        roleRun: async (ip: string, _k: string, argv: string[]) => {
          const command = argv.join(' ');
          commands.push({ ip, command });
          return composeRoleReply(command) ?? '';
        },
        rearmWalg: rearm,
        armAcme: vi.fn(async () => true),
        disarmAcme: vi.fn(async () => true),
        ...over,
      },
    });
    return { backend, commands, rearm };
  };

  it('stops the standby db by container name, and proves it', async () => {
    const { backend, commands } = make({ 'docker stop myapp-db': 'DB_RUNNING=false' });
    await expect(backend.stopStandbyDb()).resolves.toEqual({ ok: true });
    expect(commands[0].ip).toBe('10.0.0.2');
    expect(commands[0].command).toMatch(/docker stop myapp-db/);
  });

  it('a db that still runs, or a node that does not answer, is not proven down', async () => {
    await expect(
      make({ 'docker stop myapp-db': 'DB_RUNNING=true' }).backend.stopStandbyDb(),
    ).resolves.toMatchObject({ ok: false, reason: /running=true/ });
    await expect(
      make({ 'docker stop myapp-db': false }).backend.stopStandbyDb(),
    ).resolves.toMatchObject({ ok: false, reason: /did not answer/ });
  });

  it('an absent db container counts as down', async () => {
    await expect(
      make({ 'docker stop myapp-db': 'DB_RUNNING=absent' }).backend.stopStandbyDb(),
    ).resolves.toEqual({ ok: true });
  });

  // Re-review: any inspect error used to read as absent. Only docker's own
  // "No such container" is absent; anything else proves nothing.
  it('the proof tells "No such container" from any other inspect failure', async () => {
    const { backend, commands } = make({ 'docker stop myapp-db': 'DB_RUNNING=unknown' });
    await expect(backend.stopStandbyDb()).resolves.toMatchObject({
      ok: false,
      reason: /could not inspect its db container/,
    });
    expect(commands[0].command).toMatch(/\*\[Nn\]"o such container"\*\) echo DB_RUNNING=absent/);
    expect(commands[0].command).toMatch(/\*\) echo DB_RUNNING=unknown/);
    expect(commands[0].command).not.toMatch(/2>\/dev\/null \|\| echo absent/);
  });

  it('the proof shell, run for real: a missing container is absent, a dead daemon is unknown', async () => {
    const { spawnSync } = await import('node:child_process');
    const { writeFileSync, chmodSync } = await import('node:fs');
    const { backend, commands } = make({});
    await backend.stopStandbyDb();
    const dir = createTempDir('vc-abort-docker-');
    const run = (stderr: string) => {
      writeFileSync(
        join(dir, 'docker'),
        `#!/bin/bash\n[ "$1" = stop ] && exit 1\necho "${stderr}" >&2\nexit 1\n`,
      );
      chmodSync(join(dir, 'docker'), 0o755);
      return spawnSync('bash', ['-c', commands[0].command], {
        encoding: 'utf-8',
        env: { PATH: `${dir}:${process.env.PATH}` },
      }).stdout.trim();
    };
    expect(run('Error response from daemon: No such container: myapp-db')).toBe(
      'DB_RUNNING=absent',
    );
    expect(run('Cannot connect to the Docker daemon at unix:///var/run/docker.sock')).toBe(
      'DB_RUNNING=unknown',
    );
  });

  it('re-arms the wal-g role FILE on the old primary only when it lost it', async () => {
    const kept = make({ WALG_ROLE_FILE: 'WALG_ROLE_FILE=primary' });
    await expect(kept.backend.armPrimary()).resolves.toBe(true);
    expect(kept.rearm).not.toHaveBeenCalled();
    expect(kept.commands[0]).toMatchObject({ ip: '10.0.0.1' });
    expect(kept.commands[0].command).toContain('/opt/myapp/.vibecarbon-role/walg-role');

    const lost = make({ WALG_ROLE_FILE: 'WALG_ROLE_FILE=standby' });
    await expect(lost.backend.armPrimary()).resolves.toBe(true);
    expect(lost.rearm).toHaveBeenCalledWith(expect.objectContaining({ promotedIp: '10.0.0.1' }));

    const failed = make(
      { WALG_ROLE_FILE: 'WALG_ROLE_FILE=' },
      { rearmWalg: vi.fn(async () => Promise.reject(new Error('read back as ""'))) },
    );
    await expect(failed.backend.armPrimary()).resolves.toBe(false);
  });

  it('compose abort: disarmStandby writes the standby role FILE, armPrimary reads it (C4)', async () => {
    const cmds: string[] = [];
    const run = async (_ip: string, _k: string, cmd: string) => {
      cmds.push(cmd);
      return cmd.includes('WALG_ROLE_FILE') ? 'WALG_ROLE_FILE=standby' : 'WRITERS_DONE';
    };
    const backend = composeFailoverAbortBackend({
      envName: 'prod',
      envConfig: journalEnv(),
      projectName: 'acme',
      sshKeyPath: '/k',
      deps: {
        run,
        // The real writer (writeComposeWalgRole) over the same recording seam.
        roleRun: argvOver(run),
        armAcme: vi.fn(async () => true),
        disarmAcme: vi.fn(async () => true),
      },
    });
    await backend.disarmStandby();
    expect(
      cmds.some((c) => c.includes('.vibecarbon-role') && composeRoleWriteOf(c) === 'standby'),
    ).toBe(true);
    await backend.armPrimary();
    expect(
      cmds.some((c) => c.includes('.vibecarbon-role') && composeRoleWriteOf(c) === 'primary'),
    ).toBe(true);
    expect(cmds.some((c) => c.includes('up -d --no-deps db'))).toBe(false);
  });

  it('disarmStandby: a role file that does not read back standby is not disarmed', async () => {
    const { backend } = make(
      { WRITERS_DONE: 'WRITERS_DONE' },
      { roleRun: async () => 'WALG_ROLE_FILE=primary' },
    );
    await expect(backend.disarmStandby()).resolves.toBe(false);
    const ok = make({ WRITERS_DONE: 'WRITERS_DONE' });
    await expect(ok.backend.disarmStandby()).resolves.toBe(true);
    expect(ok.commands.find((c) => composeRoleWriteOf(c.command))).toMatchObject({
      ip: '10.0.0.2',
    });
  });

  it('starts the declared writers on the old primary: the app plus the enabled primary-only add-ons', async () => {
    const withAddons = make({ START_DONE: 'START_DONE' }, {}, journalEnv({ n8n: true }));
    await expect(withAddons.backend.startPrimaryWriters()).resolves.toBe(true);
    expect(withAddons.commands[0].ip).toBe('10.0.0.1');
    expect(withAddons.commands[0].command).toMatch(/in myapp-app myapp-n8n;/);
    const bare = make({ START_DONE: 'START_DONE' });
    await bare.backend.startPrimaryWriters();
    expect(bare.commands[0].command).toMatch(/in myapp-app;/);
  });
});

describe('compose-ha abort backend: the lineage read', () => {
  it("reads the standby's lineage in its db container, and an error reads as none", async () => {
    const seen: string[] = [];
    const backendWith = (answer: () => Promise<string>) =>
      composeFailoverAbortBackend({
        envName: 'prod',
        envConfig: journalEnv(),
        projectName: 'myapp',
        sshKeyPath: '/k',
        deps: {
          psql: (ip: string, _k: string, dir: string) => async (sql: string) => {
            seen.push(`${ip} ${dir} ${sql}`);
            return answer();
          },
        },
      });
    await expect(
      backendWith(async () => `f|${JOURNAL.systemIdentifier}|00000003`).readStandbyLineage(),
    ).resolves.toEqual({
      inRecovery: false,
      systemIdentifier: JOURNAL.systemIdentifier,
      timeline: 3,
    });
    expect(seen[0]).toMatch(/^10\.0\.0\.2 \/opt\/myapp SELECT pg_is_in_recovery\(\)/);
    await expect(
      backendWith(async () => {
        throw new Error('ssh failed');
      }).readStandbyLineage(),
    ).resolves.toBeNull();
  });
});

describe('k8s-ha abort backend', () => {
  const envConfig = {
    deployMode: 'kubernetes',
    secondaryRegion: 'hel1',
    ha: {
      enabled: true,
      failoverInFlight: JOURNAL,
      primary: { masterIp: '10.1.0.1', floatingIp: '10.1.0.9', stack: 'prod-primary' },
      standby: { masterIp: '10.2.0.1', stack: 'prod-standby' },
      scaleUpList: [{ name: 'app', replicas: 2 }],
    },
  };
  const make = (respond: (argv: string[]) => unknown) => {
    const calls: Array<{ ip: string; argv: string[] }> = [];
    const scale = vi.fn(async () => {});
    const backend = k8sFailoverAbortBackend({
      envName: 'prod',
      envConfig,
      strategy: {},
      deps: {
        sshKeyPath: '/k',
        kubectl: async (ip: string, argv: string[]) => {
          calls.push({ ip, argv });
          return respond(argv);
        },
        scale,
      },
    });
    return { backend, calls, scale };
  };

  it("reads the standby's lineage through psql on the standby cluster, and an error reads as none", async () => {
    const sqls: Array<{ ip: string; sql: string }> = [];
    const backendWith = (answer: () => Promise<string>) =>
      k8sFailoverAbortBackend({
        envName: 'prod',
        envConfig,
        strategy: {},
        deps: {
          sshKeyPath: '/k',
          kubectl: async () => '',
          psql: (ip: string) => async (sql: string) => {
            sqls.push({ ip, sql });
            return answer();
          },
        },
      });
    await expect(
      backendWith(async () => `f|${JOURNAL.systemIdentifier}|00000003\n`).readStandbyLineage(),
    ).resolves.toEqual({
      inRecovery: false,
      systemIdentifier: JOURNAL.systemIdentifier,
      timeline: 3,
    });
    expect(sqls[0].ip).toBe('10.2.0.1');
    expect(sqls[0].sql).toContain('pg_control_system()');
    await expect(
      backendWith(async () => {
        throw new Error('pod db-0 not found');
      }).readStandbyLineage(),
    ).resolves.toBeNull();
  });

  it('scales the standby db StatefulSet to zero and proves its pod gone', async () => {
    const { backend, calls } = make(() => '');
    await expect(backend.stopStandbyDb()).resolves.toEqual({ ok: true });
    expect(calls.every((c) => c.ip === '10.2.0.1')).toBe(true);
    expect(calls[0].argv).toEqual(['-n', 'vibecarbon', 'scale', 'statefulset/db', '--replicas=0']);
    expect(calls.at(-1)?.argv).toEqual(
      expect.arrayContaining(['get', 'pods', '-l', 'app=vibecarbon-db']),
    );
  });

  it('a db pod still listed is not proven down', async () => {
    const { backend } = make((argv) => (argv.includes('get') ? 'pod/db-0' : ''));
    await expect(backend.stopStandbyDb()).resolves.toMatchObject({
      ok: false,
      reason: /pod\/db-0 still exists/,
    });
  });

  it('re-arms the wal-g role on the old primary only when its intent or live file lost it, with no db restart', async () => {
    // intent: the vibecarbon-db-role ConfigMap; file: the live role file read back.
    const cluster = (intent: string | null, file: string) => (argv: string[]) => {
      if (argv.includes('configmap/vibecarbon-db-role')) {
        return intent ? JSON.stringify({ data: { VC_WALG_ROLE_INTENT: intent } }) : '';
      }
      const reply = k8sRoleReply(argv);
      if (
        reply !== undefined &&
        argv.includes('exec') &&
        !argv.join(' ').includes('walg-role.tmp')
      ) {
        return `WALG_ROLE_FILE=${file}\n`;
      }
      return reply ?? '';
    };
    const writes = (calls: Array<{ argv: string[] }>) =>
      calls.filter((c) => c.argv.includes('apply') || c.argv.join(' ').includes('walg-role.tmp'));

    const kept = make(cluster('primary', 'primary'));
    await expect(kept.backend.armPrimary()).resolves.toBe(true);
    expect(writes(kept.calls)).toEqual([]);

    for (const [intent, file] of [
      ['standby', 'standby'],
      ['primary', 'standby'],
      [null, 'primary'],
    ] as const) {
      const lost = make(cluster(intent, file));
      await expect(lost.backend.armPrimary()).resolves.toBe(true);
      expect(writes(lost.calls).map((c) => c.argv.includes('apply'))).toEqual([true, false]);
      expect(lost.calls.every((c) => c.ip === '10.1.0.1')).toBe(true);
      expect(lost.calls.some((c) => c.argv.includes('set') || c.argv.includes('rollout'))).toBe(
        false,
      );
    }

    // A primary db pod from before the role mount cannot be armed: a false, not a throw.
    const old = make((argv) =>
      argv.includes('configmap/vibecarbon-db-role')
        ? ''
        : (k8sRoleReply(argv, { roleMount: false }) ?? ''),
    );
    await expect(old.backend.armPrimary()).resolves.toBe(false);
  });

  it('scales the old primary app tier back up from the persisted list', async () => {
    const { backend, scale } = make(() => '');
    await expect(backend.startPrimaryWriters()).resolves.toBe(true);
    expect(scale).toHaveBeenCalledWith(
      '10.1.0.1',
      envConfig.ha.scaleUpList,
      'up',
      expect.any(String),
    );
  });
});

describe('message census: a refusal that fires on a journal names -abort', () => {
  const env = journalEnv();
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error('expected a refusal');
  };

  it.each(['deploy', 'restore', 'scale'] as const)('assertNoFailoverInFlight (%s)', (action) => {
    const msg = refusal(() =>
      guard.assertNoFailoverInFlight({ environment: 'prod', envConfig: env, action }),
    );
    expect(msg).toMatch(new RegExp(`Refusing to ${action} "prod"`));
    expect(msg).toMatch(ABORT);
  });

  const unknown = {
    inRecovery: null,
    systemIdentifier: null,
    replayLsn: null,
    receiverStatus: null,
    lastMsgAgeS: null,
  };
  const rows: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['an unreadable standby', {}, unknown],
    [
      'a standby out of recovery under another identifier',
      {},
      { ...unknown, inRecovery: false, systemIdentifier: '1' },
    ],
    [
      'a standby holding another database',
      {},
      { ...unknown, inRecovery: true, systemIdentifier: '1', receiverStatus: 'streaming' },
    ],
    [
      'a degraded env',
      { replication: 'degraded' },
      { ...unknown, inRecovery: true, systemIdentifier: JOURNAL.systemIdentifier },
    ],
  ];
  it.each(rows)('assertFailoverPreconditions: %s', (_name, over, standbyState) => {
    const msg = refusal(() =>
      guard.assertFailoverPreconditions({
        envConfig: { ...env, ...over },
        environment: 'prod',
        standbyState,
        tier: 'compose-ha',
      }),
    );
    expect(msg).toMatch(ABORT);
    // Never a bare "run vibecarbon deploy" as the first thing to do.
    expect(msg).not.toMatch(
      /(?<!-abort to call it off and keep the old primary, then )run vibecarbon deploy/,
    );
  });

  it('without a journal the same refusal still names deploy (unchanged)', () => {
    const msg = refusal(() =>
      guard.assertFailoverPreconditions({
        envConfig: { ...env, ha: { enabled: true } },
        environment: 'prod',
        standbyState: unknown,
        tier: 'compose-ha',
      }),
    );
    expect(msg).toMatch(/run vibecarbon deploy prod to repair replication/);
    expect(msg).not.toMatch(/-abort/);
  });

  it('promotionUnknownMessage names the resume and the abort', () => {
    expect(guard.promotionUnknownMessage('prod')).toMatch(
      /rerun `vibecarbon failover prod` to finish it, or run `vibecarbon failover prod -abort`/,
    );
  });

  it('assertRolePrimaryWritable on a fenced primary with a journal', async () => {
    await expect(
      assertRolePrimaryWritable({
        environment: 'prod',
        envConfig: env,
        exec: async () => 'on',
        warn: () => {},
        deps: { read: async () => 'on' },
      }),
    ).rejects.toThrow(ABORT);
  });

  it('composeHaStandbyResyncHint with a journal', () => {
    expect(
      composeHaStandbyResyncHint({ projectName: 'myapp', environment: 'prod', envConfig: env }),
    ).toMatch(ABORT);
  });

  it('-abort is a documented failover flag', () => {
    const flag = SPEC.flags.find((f: { name: string }) => f.name === 'abort');
    expect(flag?.boolean).toBe(true);
    expect(flag?.description).not.toMatch(/—/);
  });
});

describe('run(): -abort sits behind the production confirmation', () => {
  it('confirmProdOrExit runs before runFailoverAbort in the abort branch', async () => {
    const src = readRepoFile('src/failover.js');
    const branch = src.slice(src.indexOf('if (parsed.abort) {'));
    const confirm = branch.indexOf('await confirmProdOrExit(envName');
    const abort = branch.indexOf('await runFailoverAbort(');
    expect(confirm).toBeGreaterThan(-1);
    expect(confirm).toBeLessThan(abort);
  });
});
