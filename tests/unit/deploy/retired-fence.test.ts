/**
 * Self-enforcing retirement (HA-correctness Task 6, R7).
 *
 * A failover can finish with the old primary unreachable and un-demoted (that
 * is usually why it ran). When that node comes back it still believes it is
 * the primary: its app and add-ons write, its WAL archiver and nightly base
 * backup push into the shared prefix the new primary owns, and
 * `wal-g delete before` can prune the new primary's backups. So the retired
 * side is fenced by markers it enforces itself, and every HA command (status,
 * failover, deploy) re-applies it on any reachable side the persisted roles
 * call retired:
 *   - a marker each backup script refuses on (k8s: VIBECARBON_ROLE=retired in
 *     vibecarbon-config; compose: <remoteDir>/.vibecarbon-retired; both: a
 *     `vibecarbon-retired` file in PGDATA, the only marker the db container's
 *     archive_command can see);
 *   - its database read-only (default_transaction_read_only via ALTER SYSTEM,
 *     every writer covered), unless it is in recovery;
 *   - its writers at zero (k8s: a patch of `spec.replicas` alone under the
 *     field manager Flux leaves alone, never a pod template change that rolls
 *     pods, after suspending any Flux Kustomization);
 *   - the standby wal-g role (k8s: the intent ConfigMap and the live role file).
 * The reconciler reads first and writes only what is missing, so a fenced side
 * costs no writes.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { failoverFenceServices } from '../../../src/lib/deploy/compose/ha.js';
import { replicasPatchArgv } from '../../../src/lib/deploy/k8s/replicas.js';
import {
  clearRetiredFence,
  FLUX_SUSPENDED_BY,
  isRetiredSide,
  probeK8s,
  RETIRED_DB_MARKER,
  RETIRED_DB_STATE_SQL,
  RETIRED_HOST_MARKER,
  RETIRED_REFUSAL,
  RETIRED_ROLE,
  RETIRED_ROLE_KEY,
  reconcileRetiredFence,
  retiredSides,
  settleK8sDb,
} from '../../../src/lib/deploy/retired-fence.js';
import { liftStrandedWriteFence } from '../../../src/lib/deploy/write-fence.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { SERVER_BASE_FLAGS, writeVcCompose } from '../../_shared/vc-compose-stub.js';

const RETIRED_IP = '10.0.0.1';
const PROMOTED_IP = '10.0.0.9';
const WAL_BYTES = 3 * 1024 * 1024 * 1024;

/** A k8s-ha env right after a failover: ha.standby is the old primary. */
const k8sSwapped = (over: Record<string, unknown> = {}) => ({
  deployMode: 'kubernetes',
  deployedAt: '2026-10-01T00:00:00.000Z',
  lastFailover: '2026-10-02T00:00:00.000Z',
  ha: {
    enabled: true,
    primary: { masterIp: PROMOTED_IP },
    standby: { masterIp: RETIRED_IP },
  },
  ...over,
});

/** A compose-ha pair's roles after a failover: ha.standby names the -primary stack. */
const COMPOSE_SWAPPED_ROLES = {
  primary: { stack: 'prod-standby' },
  standby: { stack: 'prod-primary' },
};

/** A compose-ha env right after a failover: the -primary stack's node is the role standby. */
const composeSwapped = (over: Record<string, unknown> = {}) => ({
  deployMode: 'compose-ha',
  deployedAt: '2026-10-01T00:00:00.000Z',
  lastFailover: '2026-10-02T00:00:00.000Z',
  servers: [
    { name: 'myapp-prod-primary', stack: 'prod-primary', ip: RETIRED_IP },
    { name: 'myapp-prod-standby', stack: 'prod-standby', ip: PROMOTED_IP },
  ],
  ha: { enabled: true, ...COMPOSE_SWAPPED_ROLES },
  ...over,
});

const quiet = { log: () => {}, warn: () => {} };

type Db = {
  up: boolean;
  inRecovery: boolean;
  readOnly: boolean;
  /** default_transaction_read_only is in postgresql.auto.conf */
  fileSetting: boolean;
};

/** A fake postgres behind the tier's psql runner, recording its writes. */
function fakeDb(db: Db, writes: string[]) {
  return () => async (sql: string, o?: { readWrite?: boolean }) => {
    if (!db.up) throw new Error('psql: could not connect to server');
    if (sql === RETIRED_DB_STATE_SQL) {
      return `${db.inRecovery ? 't' : 'f'}|${db.readOnly ? 'on' : 'off'}|${WAL_BYTES}`;
    }
    if (/^ALTER SYSTEM SET default_transaction_read_only = on$/.test(sql)) {
      db.fileSetting = true;
      writes.push('readOnly');
      return '';
    }
    if (/^ALTER SYSTEM RESET default_transaction_read_only$/.test(sql)) {
      expect(o?.readWrite).toBe(true);
      db.fileSetting = false;
      writes.push('clearReadOnly');
      return '';
    }
    if (sql === 'SELECT pg_reload_conf()') {
      db.readOnly = db.fileSetting;
      return 't';
    }
    if (sql.includes("current_setting('default_transaction_read_only')")) {
      return db.readOnly ? 'on' : 'off';
    }
    if (sql === 'SELECT pg_is_in_recovery()') return db.inRecovery ? 't' : 'f';
    if (sql.includes('pg_terminate_backend')) return '';
    if (sql.includes('pg_file_settings')) return db.fileSetting ? '1' : '0';
    throw new Error(`unexpected sql ${sql}`);
  };
}

type Kustomization = { name: string; suspend?: boolean; annotations?: Record<string, string> };

/** A fake k8s cluster behind `kubectl`, recording every mutating call. */
function fakeCluster(
  init: {
    replicas?: number;
    /** The live role file in the db container. */
    walg?: string;
    /** The vibecarbon-db-role intent; null = no ConfigMap. Defaults to `walg`. */
    intent?: string | null;
    /** Does the running db pod mount the role directory? */
    roleMount?: boolean;
    role?: string;
    flux?: Kustomization[];
    /** Add-on Deployments installed on the cluster: name -> replicas (namespace vibecarbon). */
    addons?: Record<string, number>;
  } = {},
) {
  const state = {
    role: init.role ?? '',
    replicas: init.replicas ?? 2,
    addons: { ...(init.addons ?? {}) } as Record<string, number>,
    addonNsReadFails: false,
    walg: init.walg ?? 'primary',
    intent: init.intent === undefined ? (init.walg ?? 'primary') : init.intent,
    roleMount: init.roleMount ?? true,
    /** The db settle times out: the pod stays down. */
    dbStaysDown: false,
    dbMarker: false,
    reachable: true,
    flux: init.flux,
  };
  const db: Db = { up: true, inRecovery: false, readOnly: false, fileSetting: false };
  const writes: string[] = [];
  const argvs: string[][] = [];
  const kubectl = async (ip: string, argv: string[], opts: { input?: string } = {}) => {
    expect(ip).toBe(RETIRED_IP);
    if (!state.reachable) throw new Error('ssh: connect to host 10.0.0.1 port 22: timed out');
    argvs.push(argv);
    const a = argv.join(' ');
    if (argv.includes('apply')) {
      state.intent = String(opts.input).match(/VC_WALG_ROLE_INTENT: (\w+)/)?.[1] ?? state.intent;
      writes.push(`intent=${state.intent}`);
      return 'configmap/vibecarbon-db-role configured';
    }
    if (argv.includes('get') && argv.includes('pod') && argv.includes('db-0')) {
      if (!db.up) throw new Error('Error from server (NotFound): pods "db-0" not found');
      return JSON.stringify({
        metadata: { name: 'db-0', uid: 'u' },
        spec: {
          containers: [
            {
              name: 'db',
              volumeMounts: state.roleMount
                ? [{ name: 'data', mountPath: '/var/lib/vibecarbon/role' }]
                : [],
            },
          ],
        },
      });
    }
    if (argv.includes('exec') && a.includes('/var/lib/vibecarbon/role')) {
      if (!db.up) throw new Error('pod db-0 is not running');
      const wrote = a.match(/printf '%s\\n' (primary|standby) > walg-role\.tmp/)?.[1];
      if (wrote) {
        state.walg = wrote;
        writes.push(`walg=${wrote}`);
      }
      return `WALG_ROLE_FILE=${state.walg}\n`;
    }
    if (argv.some((arg) => arg === 'kustomizations.kustomize.toolkit.fluxcd.io')) {
      if (!state.flux) {
        throw new Error('error: the server doesn\'t have a resource type "kustomizations"');
      }
      if (argv.includes('get')) {
        return JSON.stringify({
          items: state.flux.map((k) => ({
            metadata: { name: k.name, annotations: k.annotations ?? {} },
            spec: { suspend: !!k.suspend },
          })),
        });
      }
      const name = argv[argv.indexOf('patch') + 2];
      const body = JSON.parse(argv[argv.indexOf('-p') + 1]);
      const k = state.flux.find((x) => x.name === name) as Kustomization;
      k.suspend = body.spec.suspend;
      k.annotations = { ...(k.annotations ?? {}) };
      const ann = body.metadata.annotations[FLUX_SUSPENDED_BY];
      if (ann === null) delete k.annotations[FLUX_SUSPENDED_BY];
      else k.annotations[FLUX_SUSPENDED_BY] = ann;
      writes.push(`flux ${body.spec.suspend ? 'suspend' : 'resume'} ${name}`);
      return '';
    }
    if (argv.includes('get') && argv[0] === '-n' && argv[1] !== 'vibecarbon') {
      // An add-on namespace of its own (observability): none installed here.
      if (state.addonNsReadFails) throw new Error('Unable to connect to the server: EOF');
      return '';
    }
    if (argv.includes('rollout')) {
      if (state.dbStaysDown) throw new Error('timed out waiting for the condition');
      // The db container's start: db-guard.sh applies the intent to the file.
      db.up = true;
      if (state.intent === 'primary' || state.intent === 'standby') state.walg = state.intent;
      return 'statefulset rolling update complete';
    }
    if (argv.includes('get')) {
      return JSON.stringify({
        kind: 'List',
        items: [
          {
            kind: 'ConfigMap',
            metadata: { name: 'vibecarbon-config' },
            data: {
              SITE_URL: 'https://x',
              ...(state.role ? { [RETIRED_ROLE_KEY]: state.role } : {}),
            },
          },
          ...(state.intent && argv.includes('configmap/vibecarbon-db-role')
            ? [
                {
                  kind: 'ConfigMap',
                  metadata: { name: 'vibecarbon-db-role' },
                  data: { VC_WALG_ROLE_INTENT: state.intent },
                },
              ]
            : []),
          { kind: 'Deployment', metadata: { name: 'app' }, spec: { replicas: state.replicas } },
          ...Object.entries(state.addons)
            .filter(([name]) => argv.includes(`deployment/${name}`))
            .map(([name, replicas]) => ({
              kind: 'Deployment',
              metadata: { name },
              spec: { replicas },
            })),
        ],
      });
    }
    if (argv.includes('exec') && !db.up) throw new Error('pod db-0 is not running');
    if (argv.includes('exec') && a.includes('[ -f')) return state.dbMarker ? 'present' : 'absent';
    if (argv.includes('exec') && a.includes('pg_drop_replication_slot')) {
      writes.push('dropInactiveSlots');
      return '';
    }
    if (argv.includes('patch') && argv.includes('configmap')) {
      const body = JSON.parse(argv[argv.indexOf('-p') + 1]);
      const v = body.data[RETIRED_ROLE_KEY];
      state.role = v ?? '';
      writes.push(v === null ? 'clearMarker' : `marker=${v}`);
      return '';
    }
    if (argv.includes('exec') && a.includes('touch')) {
      state.dbMarker = true;
      writes.push('dbMarker');
      return 'OK';
    }
    if (argv.includes('exec') && a.includes('rm -f')) {
      state.dbMarker = false;
      writes.push('clearDbMarker');
      return 'OK';
    }
    if (argv.includes('patch') && /"replicas"/.test(a)) {
      const name = String(argv[argv.indexOf('patch') + 1]).split('/')[1];
      const replicas = JSON.parse(argv[argv.indexOf('-p') + 1]).spec.replicas;
      if (name === 'app') state.replicas = replicas;
      else if (name in state.addons) state.addons[name] = replicas;
      else throw new Error(`Error from server (NotFound): deployments.apps "${name}" not found`);
      writes.push(`scale ${name} ${replicas}`);
      return '';
    }
    throw new Error(`unexpected kubectl ${a}`);
  };
  return { state, db, writes, argvs, kubectl, psql: fakeDb(db, writes) };
}

/** A fake compose node behind the compose ssh runner (false = remote failure). */
function fakeNode(init: { walg?: string; running?: string[] } = {}) {
  const state = {
    hostMarker: false,
    dbMarker: false,
    walg: init.walg ?? 'primary',
    running: init.running ?? ['myapp-app', 'myapp-n8n'],
    reachable: true,
  };
  const db: Db = { up: true, inRecovery: false, readOnly: false, fileSetting: false };
  const writes: string[] = [];
  const commands: string[] = [];
  const run = async (ip: string, command: string) => {
    expect(ip).toBe(RETIRED_IP);
    if (!state.reachable) return false;
    commands.push(command);
    if (command.includes('PROBE_DONE')) {
      return [
        `HOST_MARKER=${state.hostMarker ? 1 : 0}`,
        `WALG_ROLE_FILE=${state.walg}`,
        `DB_MARKER=${db.up ? (state.dbMarker ? 'present' : 'absent') : 'unknown'}`,
        ...state.running.map((c) => `RUNNING ${c}`),
        'PROBE_DONE',
      ].join('\n');
    }
    if (command.includes(`touch /opt/myapp/${RETIRED_HOST_MARKER}`)) {
      state.hostMarker = true;
      writes.push('hostMarker');
      return 'OK';
    }
    if (command.includes('docker exec') && command.includes('touch')) {
      if (!db.up) return false;
      state.dbMarker = true;
      writes.push('dbMarker');
      return 'OK';
    }
    if (command.includes('rm -f')) {
      state.hostMarker = false;
      state.dbMarker = false;
      writes.push('clear');
      return 'CLEARED';
    }
    throw new Error(`unexpected command ${command}`);
  };
  const zeroWorkloads = async (ip: string) => {
    expect(ip).toBe(RETIRED_IP);
    writes.push('zeroWorkloads');
    state.running = [];
    return true;
  };
  const demoteWalgRole = async (ip: string) => {
    expect(ip).toBe(RETIRED_IP);
    writes.push('walg=standby');
    state.walg = 'standby';
    db.up = true;
    return true;
  };
  return {
    state,
    db,
    writes,
    commands,
    run,
    zeroWorkloads,
    demoteWalgRole,
    psql: fakeDb(db, writes),
  };
}

describe('retiredSides: only a side the persisted roles call retired', () => {
  it('nothing is retired while no failover has swapped the roles', () => {
    expect(
      retiredSides({ tier: 'k8s-ha', envConfig: k8sSwapped({ lastFailover: undefined }) }),
    ).toEqual([]);
    expect(
      retiredSides({
        tier: 'k8s-ha',
        envConfig: k8sSwapped({ deployedAt: '2026-10-03T00:00:00.000Z' }),
      }),
    ).toEqual([]);
  });

  it('after a swap, the k8s standby cluster and the compose role-standby node', () => {
    expect(retiredSides({ tier: 'k8s-ha', envConfig: k8sSwapped() })).toEqual([{ ip: RETIRED_IP }]);
    expect(retiredSides({ tier: 'compose-ha', envConfig: composeSwapped() })).toEqual([
      { ip: RETIRED_IP, name: 'myapp-prod-primary' },
    ]);
    expect(isRetiredSide(composeSwapped(), RETIRED_IP)).toBe(true);
    expect(isRetiredSide(composeSwapped(), PROMOTED_IP)).toBe(false);
  });
});

describe('reconcileRetiredFence (k8s-ha)', () => {
  const projectConfig = { projectName: 'myapp' };
  const argsFor = (
    cluster: ReturnType<typeof fakeCluster>,
    deps: Record<string, unknown> = {},
  ) => ({
    environment: 'prod',
    envConfig: k8sSwapped(),
    projectConfig,
    tier: 'k8s-ha' as const,
    deps: { ...quiet, sshKeyPath: '/k', kubectl: cluster.kubectl, psql: cluster.psql, ...deps },
  });

  it('an unswapped env makes no call at all', async () => {
    const cluster = fakeCluster();
    const result = await reconcileRetiredFence({
      ...argsFor(cluster),
      envConfig: k8sSwapped({ lastFailover: undefined }),
    });
    expect(result).toEqual({ fenced: [], unreachable: [], nodes: [] });
    expect(cluster.argvs).toEqual([]);
  });

  it('fences a reachable retired cluster (app 2, wal-g role primary, writable db); a second run writes nothing', async () => {
    const cluster = fakeCluster({ replicas: 2, walg: 'primary' });
    const first = await reconcileRetiredFence(argsFor(cluster));
    expect(first.fenced).toEqual([RETIRED_IP]);
    expect(first.unreachable).toEqual([]);
    expect(first.nodes[0]).toMatchObject({ ip: RETIRED_IP, fenced: true, walBytes: WAL_BYTES });
    expect(first.nodes[0].wrote.length).toBeGreaterThan(0);
    expect(cluster.writes).toEqual([
      `marker=${RETIRED_ROLE}`,
      'dbMarker',
      'readOnly',
      'scale app 0',
      // demoteK8sWalgRole, DEMOTION_ORDER: the durable intent, then the live
      // file (no db restart), then the slots nobody streams from.
      'intent=standby',
      'walg=standby',
      'dropInactiveSlots',
    ]);
    expect(cluster.argvs.some((a) => a.includes('set') || a.includes('rollout'))).toBe(false);
    expect(cluster.db.readOnly).toBe(true);
    // The app is zeroed by its count alone (replicasPatchArgv), never a pod
    // template change or set image that would roll its pods.
    expect(cluster.argvs).toContainEqual(replicasPatchArgv({ name: 'app', replicas: 0 }));
    const appWrites = cluster.argvs.filter((a) => a.includes('deployment/app'));
    for (const a of appWrites) {
      expect(a).not.toContain('image');
      if (a.includes('patch')) expect(a).toEqual(replicasPatchArgv({ name: 'app', replicas: 0 }));
    }

    cluster.writes.length = 0;
    const second = await reconcileRetiredFence(argsFor(cluster));
    expect(second.fenced).toEqual([RETIRED_IP]);
    expect(second.nodes[0].wrote).toEqual([]);
    expect(cluster.writes).toEqual([]);
  });

  it('a db in recovery is not made read-only (a replica cannot write)', async () => {
    const cluster = fakeCluster();
    cluster.db.inRecovery = true;
    const result = await reconcileRetiredFence(argsFor(cluster));
    expect(result.fenced).toEqual([RETIRED_IP]);
    expect(cluster.writes).not.toContain('readOnly');
  });

  it('suspends the vibecarbon Flux Kustomizations before zeroing the app, and leaves an operator-suspended one alone', async () => {
    const cluster = fakeCluster({
      flux: [
        { name: 'vibecarbon-base' },
        { name: 'vibecarbon-production-nbg1', suspend: true },
        { name: 'flux-system' },
      ],
    });
    const result = await reconcileRetiredFence(argsFor(cluster));
    expect(result.fenced).toEqual([RETIRED_IP]);
    expect(cluster.writes).toEqual([
      `marker=${RETIRED_ROLE}`,
      'dbMarker',
      'readOnly',
      'flux suspend vibecarbon-base',
      'scale app 0',
      // DEMOTION_ORDER: the role first, then the slots.
      'intent=standby',
      'walg=standby',
      'dropInactiveSlots',
    ]);
    cluster.writes.length = 0;
    await reconcileRetiredFence(argsFor(cluster));
    expect(cluster.writes).toEqual([]);

    // The clear resumes only what the fence suspended, once the side is a replica.
    cluster.db.fileSetting = true;
    cluster.db.inRecovery = true;
    await clearRetiredFence({
      tier: 'k8s-ha',
      ip: RETIRED_IP,
      projectName: 'myapp',
      deps: { sshKeyPath: '/k', kubectl: cluster.kubectl, psql: cluster.psql },
    });
    expect(cluster.writes).toEqual([
      'clearMarker',
      'clearDbMarker',
      'clearReadOnly',
      'flux resume vibecarbon-base',
    ]);
    expect(cluster.state.flux?.find((k) => k.name === 'vibecarbon-production-nbg1')?.suspend).toBe(
      true,
    );
  });

  it('a db pod down at the first read: waits for the db rollout, then fences it in the same run', async () => {
    const cluster = fakeCluster();
    cluster.db.up = false;
    const result = await reconcileRetiredFence(argsFor(cluster));
    expect(result.fenced).toEqual([RETIRED_IP]);
    // The db is down, so the slot drop and the live write fail (best-effort);
    // the intent lands, and the db's next start applies it.
    expect(cluster.writes).toEqual([
      `marker=${RETIRED_ROLE}`,
      'scale app 0',
      'intent=standby',
      'dbMarker',
      'readOnly',
    ]);
    expect(cluster.state.walg).toBe('standby');
    const rollout = cluster.argvs.findIndex((a) => a.includes('rollout'));
    const touch = cluster.argvs.findIndex((a) => a.join(' ').includes('touch'));
    expect(rollout).toBeGreaterThan(-1);
    expect(rollout).toBeLessThan(touch);
  });

  it('an unreachable retired cluster is reported, and nothing is written', async () => {
    const cluster = fakeCluster();
    cluster.state.reachable = false;
    const warned: string[] = [];
    const result = await reconcileRetiredFence(
      argsFor(cluster, { warn: (l: string) => warned.push(l) }),
    );
    expect(result.fenced).toEqual([]);
    expect(result.unreachable).toEqual([RETIRED_IP]);
    expect(cluster.writes).toEqual([]);
    expect(warned.join('\n')).toMatch(/10\.0\.0\.1/);
  });

  it('a zeroWorkloads seam replaces the app-only default (the add-ons plan extends it)', async () => {
    const cluster = fakeCluster();
    const zeroed: string[] = [];
    await reconcileRetiredFence(
      argsFor(cluster, {
        zeroWorkloads: async (ip: string) => {
          zeroed.push(ip);
          return true;
        },
      }),
    );
    expect(zeroed).toEqual([RETIRED_IP]);
    expect(cluster.writes).not.toContain('scale app 0');
  });

  it('with n8n and redis on the cluster, the default zeroes the app and both add-ons, and the probe needs all three at 0', async () => {
    const cluster = fakeCluster({ addons: { n8n: 1, redis: 1 } });
    const first = await reconcileRetiredFence(argsFor(cluster));
    expect(first.fenced).toEqual([RETIRED_IP]);
    expect(cluster.writes.filter((w) => w.startsWith('scale '))).toEqual([
      'scale app 0',
      'scale n8n 0',
      'scale redis 0',
    ]);
    // The count alone: a template patch or set image would roll the pods.
    for (const a of cluster.argvs.filter(
      (x) =>
        x.includes('patch') && (x.includes('deployment/n8n') || x.includes('deployment/redis')),
    )) {
      expect(JSON.parse(a[a.indexOf('-p') + 1])).toEqual({ spec: { replicas: 0 } });
      expect(a).toContain('--field-manager=flux-client-side-apply');
    }
    // A fenced cluster reads clean; one add-on scaled back up reads as missing.
    cluster.writes.length = 0;
    await reconcileRetiredFence(argsFor(cluster));
    expect(cluster.writes).toEqual([]);
    cluster.state.addons.redis = 1;
    await reconcileRetiredFence(argsFor(cluster));
    expect(cluster.writes).toEqual(['scale redis 0']);
  });

  it('the fence reads every declared add-on whatever the local tree holds (no add-on on the cluster: app only)', async () => {
    // The retired side is the old primary: its add-ons need not match the
    // local k8s tree, and status can run outside the project directory.
    const cluster = fakeCluster();
    const result = await reconcileRetiredFence(argsFor(cluster));
    expect(result.fenced).toEqual([RETIRED_IP]);
    expect(cluster.writes.filter((w) => w.startsWith('scale '))).toEqual(['scale app 0']);
    const mainRead = cluster.argvs.find((a) => a.includes('configmap/vibecarbon-config')) ?? [];
    for (const name of ['n8n', 'redis', 'metabase']) {
      expect(mainRead).toContain(`deployment/${name}`);
    }
  });

  it('an unreadable observability namespace still lets the app be zeroed (NotFound scales count as zero)', async () => {
    const cluster = fakeCluster();
    cluster.state.addonNsReadFails = true;
    const result = await reconcileRetiredFence(argsFor(cluster));
    expect(cluster.writes).toContain('scale app 0');
    // Its declared Deployments are scaled blind; absent ones answer NotFound.
    expect(
      cluster.argvs.some((a) => a.includes('vibecarbon-observability') && a.includes('patch')),
    ).toBe(true);
    expect(result.fenced).toEqual([RETIRED_IP]);
  });

  it('the fence log says the domain is down while DNS still points at the node', async () => {
    const cluster = fakeCluster();
    const logged: string[] = [];
    await reconcileRetiredFence({
      ...argsFor(cluster, { log: (l: string) => logged.push(l) }),
      envConfig: k8sSwapped({ domain: 'app.example.com' }),
    });
    expect(logged.join('\n')).toMatch(
      /if app\.example\.com still points at it, the site is down until its A records move/,
    );
  });

  // The real probe, behind a fake cluster whose intent, live file and db pod are set.
  const probeK8sWith = async ({
    intent,
    file,
    podDown = false,
  }: {
    intent: string | null;
    file: string | null;
    podDown?: boolean;
  }) => {
    const cluster = fakeCluster({ walg: file ?? '', intent });
    cluster.db.up = !podDown;
    const state = await probeK8s(RETIRED_IP, {
      kubectl: cluster.kubectl,
      psqlFor: () => cluster.psql,
      workloads: [{ namespace: 'vibecarbon', kind: 'Deployment', name: 'app' }],
    });
    return state as { walgStandby: boolean | 'unknown' };
  };

  it('k8s walgStandby needs the standby intent; the live file is checked when the pod answers', async () => {
    expect((await probeK8sWith({ intent: 'standby', file: 'primary' })).walgStandby).toBe(false);
    expect((await probeK8sWith({ intent: 'standby', file: null, podDown: true })).walgStandby).toBe(
      'unknown',
    );
    expect((await probeK8sWith({ intent: 'standby', file: 'standby' })).walgStandby).toBe(true);
    expect((await probeK8sWith({ intent: null, file: 'standby' })).walgStandby).toBe(false);
  });

  it('a standby intent with the db pod down settles, then reads the live file in the same run', async () => {
    const cluster = fakeCluster({ walg: 'primary', intent: 'standby' });
    cluster.db.up = false;
    const result = await reconcileRetiredFence(argsFor(cluster));
    expect(result.fenced).toEqual([RETIRED_IP]);
    // The settle brought the db back; its start applied the standby intent.
    expect(cluster.argvs.some((a) => a.includes('rollout'))).toBe(true);
    expect(cluster.writes).not.toContain('intent=standby');
    expect(cluster.state.walg).toBe('standby');
  });

  it('an unreachable db pod is done for the wal-g role either way the intent got to standby', async () => {
    const missingAfter = async (intent: string) => {
      const cluster = fakeCluster({ walg: 'primary', intent });
      cluster.db.up = false;
      cluster.state.dbStaysDown = true;
      const warned: string[] = [];
      await reconcileRetiredFence(argsFor(cluster, { warn: (l: string) => warned.push(l) }));
      return { warned: warned.join('\n'), writes: cluster.writes };
    };
    // Already standby: nothing to write, and the db's next start applies it.
    const already = await missingAfter('standby');
    expect(already.warned).toMatch(/partly fenced/);
    expect(already.warned).not.toMatch(/wal-g role/);
    expect(already.writes).not.toContain('intent=standby');
    // Written now: the same durable state, reported the same way.
    const written = await missingAfter('primary');
    expect(written.writes).toContain('intent=standby');
    expect(written.warned).not.toMatch(/wal-g role/);
  });

  it('a live write that cannot land on a pod without the role mount leaves the role missing', async () => {
    const cluster = fakeCluster({ walg: 'primary', roleMount: false });
    const warned: string[] = [];
    const result = await reconcileRetiredFence(
      argsFor(cluster, { warn: (l: string) => warned.push(l) }),
    );
    expect(result.fenced).toEqual([]);
    expect(warned.join('\n')).toMatch(/partly fenced \(missing: the standby wal-g role/);
    expect(cluster.writes).toContain('intent=standby');
  });

  it('clearRetiredFence removes the markers and the read-only setting, and throws when it cannot', async () => {
    const cluster = fakeCluster({ role: RETIRED_ROLE });
    cluster.state.dbMarker = true;
    cluster.db.fileSetting = true;
    cluster.db.readOnly = true;
    cluster.db.inRecovery = true;
    const deps = { sshKeyPath: '/k', kubectl: cluster.kubectl, psql: cluster.psql };
    expect(
      await clearRetiredFence({ tier: 'k8s-ha', ip: RETIRED_IP, projectName: 'myapp', deps }),
    ).toEqual({ cleared: true });
    expect(cluster.writes).toEqual(['clearMarker', 'clearDbMarker', 'clearReadOnly']);
    expect(cluster.db.fileSetting).toBe(false);
    cluster.state.reachable = false;
    await expect(
      clearRetiredFence({ tier: 'k8s-ha', ip: RETIRED_IP, projectName: 'myapp', deps }),
    ).rejects.toThrow(/retired/);
  });
});

describe('reconcileRetiredFence (compose-ha)', () => {
  const projectConfig = { projectName: 'myapp' };
  const argsFor = (node: ReturnType<typeof fakeNode>) => ({
    environment: 'prod',
    envConfig: composeSwapped(),
    projectConfig,
    tier: 'compose-ha' as const,
    deps: {
      ...quiet,
      sshKeyPath: '/k',
      run: node.run,
      psql: node.psql,
      zeroWorkloads: node.zeroWorkloads,
      demoteWalgRole: node.demoteWalgRole,
    },
  });

  it('fences a returning old primary: markers, db read-only, writers down, then the standby role; then idempotent', async () => {
    const node = fakeNode({ walg: 'primary', running: ['myapp-app', 'myapp-n8n'] });
    const first = await reconcileRetiredFence(argsFor(node));
    expect(first.fenced).toEqual([RETIRED_IP]);
    expect(node.writes).toEqual([
      'hostMarker',
      'dbMarker',
      'readOnly',
      'zeroWorkloads',
      'walg=standby',
    ]);
    expect(node.db.readOnly).toBe(true);

    node.writes.length = 0;
    const second = await reconcileRetiredFence(argsFor(node));
    expect(second.fenced).toEqual([RETIRED_IP]);
    expect(node.writes).toEqual([]);
  });

  it('the probe reads the host role file through the one parser, never the db container env', async () => {
    const { walgRoleReadShell } = await import('../../../src/lib/deploy/walg-role.js');
    const node = fakeNode({ walg: 'standby' });
    await reconcileRetiredFence(argsFor(node));
    const probe = node.commands.find((c) => c.includes('PROBE_DONE')) ?? '';
    expect(probe).toContain(walgRoleReadShell('/opt/myapp/.vibecarbon-role'));
    expect(probe).not.toMatch(/docker inspect[^\n]*Config\.Env/);
    // A role file that reads standby is the fenced state: no demote.
    expect(node.writes).not.toContain('walg=standby');
  });

  it('a role file that reads anything but standby (missing, primary) is demoted', async () => {
    for (const walg of ['', 'primary']) {
      const node = fakeNode({ walg });
      await reconcileRetiredFence(argsFor(node));
      expect(node.writes, JSON.stringify(walg)).toContain('walg=standby');
    }
  });

  it('the probe watches every writer the planned fence stops (the app and the enabled primary-only add-ons)', async () => {
    const envConfig = composeSwapped({ n8n: true });
    const writers = failoverFenceServices(envConfig);
    expect(writers).toEqual(['app', 'n8n']);
    const node = fakeNode();
    await reconcileRetiredFence({ ...argsFor(node), envConfig });
    const probe = node.commands.find((c) => c.includes('PROBE_DONE')) ?? '';
    for (const svc of writers) expect(probe).toContain(`myapp-${svc}`);
    expect(probe).not.toContain('myapp-metabase');
  });

  it('the compose tier refuses to fence without an envConfig (it would shrink the writers to the app)', async () => {
    const node = fakeNode();
    const { fenceRetiredNode } = await import('../../../src/lib/deploy/retired-fence.js');
    await expect(
      fenceRetiredNode({
        tier: 'compose-ha',
        ip: RETIRED_IP,
        projectName: 'myapp',
        sshKeyPath: '/k',
        deps: { ...quiet, run: node.run, psql: node.psql },
      }),
    ).rejects.toThrow(/needs envConfig/);
  });

  it('a db that is down gets its PGDATA marker and read-only fence once the role recreate brings it up', async () => {
    const node = fakeNode({ walg: 'primary', running: [] });
    node.db.up = false;
    const result = await reconcileRetiredFence(argsFor(node));
    expect(result.fenced).toEqual([RETIRED_IP]);
    expect(node.writes).toEqual(['hostMarker', 'walg=standby', 'dbMarker', 'readOnly']);
  });

  it('a db in recovery is not made read-only', async () => {
    const node = fakeNode({ running: [] });
    node.db.inRecovery = true;
    await reconcileRetiredFence(argsFor(node));
    expect(node.writes).not.toContain('readOnly');
  });

  it('an unreachable node is reported with no write', async () => {
    const node = fakeNode();
    node.state.reachable = false;
    const result = await reconcileRetiredFence(argsFor(node));
    expect(result.fenced).toEqual([]);
    expect(result.unreachable).toEqual([RETIRED_IP]);
    expect(node.writes).toEqual([]);
  });

  it('a fence step that fails leaves the node out of `fenced`', async () => {
    const node = fakeNode();
    const result = await reconcileRetiredFence({
      ...argsFor(node),
      deps: { ...argsFor(node).deps, zeroWorkloads: async () => false },
    });
    expect(result.fenced).toEqual([]);
    expect(result.unreachable).toEqual([RETIRED_IP]);
  });

  it('clearRetiredFence removes the host and PGDATA markers and the read-only setting, and throws when it cannot', async () => {
    const node = fakeNode();
    node.state.hostMarker = true;
    node.db.fileSetting = true;
    node.db.inRecovery = true;
    const deps = { sshKeyPath: '/k', run: node.run, psql: node.psql };
    expect(
      await clearRetiredFence({ tier: 'compose-ha', ip: RETIRED_IP, projectName: 'myapp', deps }),
    ).toEqual({ cleared: true });
    expect(node.writes).toEqual(['clear', 'clearReadOnly']);
    expect(node.state.hostMarker).toBe(false);
    expect(node.db.fileSetting).toBe(false);
    node.state.reachable = false;
    await expect(
      clearRetiredFence({ tier: 'compose-ha', ip: RETIRED_IP, projectName: 'myapp', deps }),
    ).rejects.toThrow(/retired/);
  });
});

describe('the fence comes off only a proven replica (a degraded deploy keeps it)', () => {
  it('k8s: a rebuilt side not in recovery keeps the fence: no RESET, Flux stays suspended, the marker stays', async () => {
    const cluster = fakeCluster({ flux: [{ name: 'vibecarbon-base' }] });
    await reconcileRetiredFence({
      environment: 'prod',
      envConfig: k8sSwapped(),
      projectConfig: { projectName: 'myapp' },
      tier: 'k8s-ha',
      deps: { ...quiet, sshKeyPath: '/k', kubectl: cluster.kubectl, psql: cluster.psql },
    });
    cluster.writes.length = 0;
    const warned: string[] = [];
    const result = await clearRetiredFence({
      tier: 'k8s-ha',
      ip: RETIRED_IP,
      projectName: 'myapp',
      deps: {
        sshKeyPath: '/k',
        kubectl: cluster.kubectl,
        psql: cluster.psql,
        warn: (l: string) => warned.push(l),
      },
    });
    expect(result).toEqual({ cleared: false });
    expect(cluster.writes).toEqual([]);
    expect(cluster.db.fileSetting).toBe(true);
    expect(cluster.state.role).toBe(RETIRED_ROLE);
    expect(cluster.state.flux?.[0].suspend).toBe(true);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/^retired side not yet a replica; fence kept/);

    // Once it is a replica the same clear goes through.
    cluster.db.inRecovery = true;
    expect(
      await clearRetiredFence({
        tier: 'k8s-ha',
        ip: RETIRED_IP,
        projectName: 'myapp',
        deps: { sshKeyPath: '/k', kubectl: cluster.kubectl, psql: cluster.psql, warn: () => {} },
      }),
    ).toEqual({ cleared: true });
    expect(cluster.writes).toEqual([
      'clearMarker',
      'clearDbMarker',
      'clearReadOnly',
      'flux resume vibecarbon-base',
    ]);
  });

  it('compose: a side not in recovery keeps the fence with no write; an unreadable db keeps it too', async () => {
    const node = fakeNode();
    node.state.hostMarker = true;
    node.db.fileSetting = true;
    const deps = { sshKeyPath: '/k', run: node.run, psql: node.psql, warn: () => {} };
    expect(
      await clearRetiredFence({ tier: 'compose-ha', ip: RETIRED_IP, projectName: 'myapp', deps }),
    ).toEqual({ cleared: false });
    node.db.up = false;
    expect(
      await clearRetiredFence({ tier: 'compose-ha', ip: RETIRED_IP, projectName: 'myapp', deps }),
    ).toEqual({ cleared: false });
    expect(node.writes).toEqual([]);
    expect(node.state.hostMarker).toBe(true);
  });
});

describe('the db settle is only for db-side parts', () => {
  it('an unreadable Flux API is reported missing without the rollout wait', async () => {
    const cluster = fakeCluster({ flux: [{ name: 'vibecarbon-base' }] });
    const kubectl = async (ip: string, argv: string[]) => {
      if (argv.join(' ').includes('kustomizations') && argv.includes('get')) {
        throw new Error('Unable to connect to the server: net/http: TLS handshake timeout');
      }
      return cluster.kubectl(ip, argv);
    };
    const result = await reconcileRetiredFence({
      environment: 'prod',
      envConfig: k8sSwapped(),
      projectConfig: { projectName: 'myapp' },
      tier: 'k8s-ha',
      deps: { ...quiet, sshKeyPath: '/k', kubectl, psql: cluster.psql },
    });
    expect(result.unreachable).toEqual([RETIRED_IP]);
    expect(cluster.argvs.some((a) => a.includes('rollout'))).toBe(false);
  });
});

describe('the stranded-fence lifter never lifts a retired node', () => {
  it('a write-fence marker naming the retired node is never acted on as the primary', async () => {
    const lifted: string[] = [];
    const verdict = await liftStrandedWriteFence({
      environment: 'prod',
      envConfig: composeSwapped({
        ha: { enabled: true, ...COMPOSE_SWAPPED_ROLES, writeFence: { ip: RETIRED_IP } },
      }),
      rolePrimary: { ip: RETIRED_IP },
      exec: async () => '',
      log: () => {},
      deps: {
        unfence: async () => {
          lifted.push('unfence');
          return true;
        },
        clearMarker: () => {},
      },
    });
    expect(verdict).toBe('retired');
    expect(lifted).toEqual([]);
  });

  it('on the role primary the lifter still works as before', async () => {
    const lifted: string[] = [];
    const verdict = await liftStrandedWriteFence({
      environment: 'prod',
      envConfig: composeSwapped({
        ha: { enabled: true, ...COMPOSE_SWAPPED_ROLES, writeFence: { ip: PROMOTED_IP } },
      }),
      rolePrimary: { ip: PROMOTED_IP },
      exec: async () => '',
      log: () => {},
      deps: {
        unfence: async () => {
          lifted.push('unfence');
          return true;
        },
        clearMarker: () => {},
      },
    });
    expect(verdict).toBe('lifted');
    expect(lifted).toEqual(['unfence']);
  });
});

// ---------------------------------------------------------------------------
// The backup scripts refuse on the marker, before any wal-g (or psql/docker/
// kubectl) call. Each runs for real under bash with stub binaries on PATH that
// record whether they were invoked.
// ---------------------------------------------------------------------------

const scratch = createTempDir('retired-fence-');

function stubBin(dir: string, names: string[]) {
  mkdirSync(dir, { recursive: true });
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  for (const name of names) {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\necho "${name} $*" >> "${log}"\nexit 0\n`);
    chmodSync(path, 0o755);
  }
  return () => readFileSync(log, 'utf-8');
}

describe('wal-archive.sh refuses on a retired node', () => {
  const script = join(REPO_ROOT, 'carbon/volumes/db/wal-archive.sh');
  const runArchive = (marker: boolean) => {
    const base = mkdtempSync(join(scratch, 'wal-'));
    const pgdata = join(base, 'pgdata');
    mkdirSync(pgdata);
    if (marker) writeFileSync(join(pgdata, RETIRED_DB_MARKER), '');
    const calls = stubBin(join(base, 'bin'), ['wal-g', 'psql']);
    // The script runs wal-g by absolute path (WAL_ARCHIVE_WALG, default
    // /usr/local/bin/wal-g), never from PATH, so the stub is named there. It
    // logs and fails, so the push loop ends in WAL_ARCHIVE_FAILED without a
    // wal-g on this machine deciding the outcome.
    const walg = join(base, 'bin', 'wal-g');
    writeFileSync(
      walg,
      `#!/bin/sh\necho "wal-g $*" >> "${join(base, 'bin', 'calls.log')}"\nexit 1\n`,
    );
    writeFileSync(
      join(base, 'bin', 'pg_controldata'),
      '#!/bin/sh\necho "Database system identifier:           7699032860122738725"\n',
    );
    chmodSync(join(base, 'bin', 'pg_controldata'), 0o755);
    // A primary: the role file walg-env.sh reads (the retired refusal comes first).
    writeFileSync(join(base, 'walg-role'), 'primary\n');
    const r = spawnSync('bash', [script, 'pg_wal/000000010000000000000001'], {
      encoding: 'utf-8',
      env: {
        PATH: `${join(base, 'bin')}:${process.env.PATH}`,
        PGDATA: pgdata,
        // The base; walg-env.sh (the real file, with a stub pg_controldata)
        // appends the lineage folder.
        WALG_S3_PREFIX_BASE: 's3://bucket/backups/acme',
        WALG_ENV_SH: join(REPO_ROOT, 'carbon/volumes/db/walg-env.sh'),
        VC_WALG_ROLE_FILE: join(base, 'walg-role'),
        WAL_ARCHIVE_RETRIES: '1',
        WAL_ARCHIVE_SLEEP: '0',
        WAL_ARCHIVE_WALG: walg,
      },
      timeout: 10_000,
    });
    return { ...r, calls: calls() };
  };

  it('with the PGDATA marker: exit 1, one line, no psql and no wal-g', () => {
    const r = runArchive(true);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(RETIRED_REFUSAL);
    expect(r.stderr).not.toContain('WAL_ARCHIVE_FAILED');
    expect(r.calls).toBe('');
  });

  it('without it the script carries on to the recovery probe and wal-g (control)', () => {
    const r = runArchive(false);
    expect(r.stderr).not.toContain(RETIRED_REFUSAL);
    expect(r.calls).toContain('psql');
    expect(r.calls).toContain('wal-g wal-push pg_wal/000000010000000000000001');
    expect(r.stderr).toContain('WAL_ARCHIVE_FAILED');
  });
});

describe('compose-backup.sh refuses on a retired node', () => {
  const script = join(REPO_ROOT, 'carbon/backup/compose-backup.sh');
  const runBackup = (marker: boolean) => {
    const base = mkdtempSync(join(scratch, 'cb-'));
    if (marker) writeFileSync(join(base, RETIRED_HOST_MARKER), '');
    writeVcCompose(base);
    const calls = stubBin(join(base, 'bin'), ['docker', 'wal-g']);
    const r = spawnSync('bash', [script], {
      cwd: base,
      encoding: 'utf-8',
      env: {
        PATH: `${join(base, 'bin')}:${process.env.PATH}`,
        RETAIN: '3',
        VC_BACKUP_LOCKFILE: join(base, 'backup.lock'),
      },
      timeout: 10_000,
    });
    return { ...r, calls: calls() };
  };

  it('with the host marker: exit 1 naming the refusal, docker never invoked', () => {
    const r = runBackup(true);
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain(RETIRED_REFUSAL);
    expect(r.calls).toBe('');
  });

  it('without it the backup reaches compose exec through vc-compose (control)', () => {
    const r = runBackup(false);
    expect(r.status).toBe(0);
    expect(r.calls).toContain(`docker compose ${SERVER_BASE_FLAGS} exec -T db`);
  });
});

describe('the k8s backup CronJob refuses on a retired cluster', () => {
  const cron = loadYaml(readRepoFile('carbon/k8s/base/backup/cronjob.yaml')) as {
    spec: {
      jobTemplate: {
        spec: {
          template: {
            spec: {
              containers: Array<{
                command: string[];
                env: Array<{
                  name: string;
                  valueFrom?: { configMapKeyRef?: Record<string, unknown> };
                }>;
              }>;
            };
          };
        };
      };
    };
  };
  const container = cron.spec.jobTemplate.spec.template.spec.containers[0];
  const body = container.command[2];

  it('reads the marker from vibecarbon-config per job (optional, so an older cluster still runs)', () => {
    const env = container.env.find((e) => e.name === RETIRED_ROLE_KEY);
    expect(env?.valueFrom?.configMapKeyRef).toEqual({
      name: 'vibecarbon-config',
      key: RETIRED_ROLE_KEY,
      optional: true,
    });
  });

  const runJob = (role: string | undefined) => {
    const base = mkdtempSync(join(scratch, 'cj-'));
    const calls = stubBin(join(base, 'bin'), ['kubectl', 'wal-g']);
    const r = spawnSync('bash', ['-c', body], {
      encoding: 'utf-8',
      env: {
        PATH: `${join(base, 'bin')}:${process.env.PATH}`,
        VC_BACKUP_LOCKFILE: join(base, 'backup.lock'),
        // From the per-cluster vibecarbon-backup-settings ConfigMap; no default.
        BACKUP_RETENTION_DAYS: '7',
        ...(role !== undefined && { [RETIRED_ROLE_KEY]: role }),
      },
      timeout: 10_000,
    });
    return { ...r, calls: calls() };
  };

  it(`with ${RETIRED_ROLE_KEY}=${RETIRED_ROLE}: exit 1 before kubectl exec reaches wal-g`, () => {
    const r = runJob(RETIRED_ROLE);
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain(RETIRED_REFUSAL);
    expect(r.calls).toBe('');
  });

  it('unset or empty, the job execs into the db pod as before (control)', () => {
    for (const role of [undefined, '']) {
      const r = runJob(role);
      expect(r.status).toBe(0);
      expect(r.calls).toContain('kubectl exec');
    }
  });
});

describe('the k8s db settle names a stale volume attachment', () => {
  const vol = 'pvc-retired-1';
  const staleCluster = (rollout: 'hang' | 'ok' | 'fail') =>
    (async (_ip: string, argv: string[], opts: { signal?: AbortSignal } = {}) => {
      const cmd = argv.join(' ');
      if (cmd.includes('rollout status statefulset/db')) {
        if (rollout === 'ok') return '';
        if (rollout === 'fail') throw new Error('timed out waiting for the condition');
        return new Promise((_r, reject) =>
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      }
      if (cmd.startsWith('get pod db-0')) {
        return JSON.stringify({ metadata: { name: 'db-0', uid: 'retired-uid' } });
      }
      if (cmd.includes('involvedObject.uid=retired-uid')) {
        return JSON.stringify({
          items: [
            {
              reason: 'FailedMount',
              message:
                `MountVolume.MountDevice failed for volume "${vol}" : formatting disk failed: ` +
                `mkfs.ext4 /dev/disk/by-id/scsi-0DO_Volume_${vol} does not exist and no size was specified`,
              count: 7,
              firstTimestamp: '2026-11-02T10:00:00Z',
              lastTimestamp: '2026-11-02T10:02:30Z',
            },
          ],
        });
      }
      return '';
    }) as never;

  it('reports the stale attachment once, by name, and settles as not done', async () => {
    const warned: string[] = [];
    const ok = await settleK8sDb({
      kubectl: staleCluster('hang'),
      ip: RETIRED_IP,
      warn: (l: string) => warned.push(l),
      pollMs: 1,
    });
    expect(ok).toBe(false);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(RETIRED_IP);
    expect(warned[0]).toContain(vol);
    expect(warned[0]).toMatch(/stale volume attachment/i);
  });

  it('a plain rollout failure stays a quiet false, a rollout that lands is true', async () => {
    const warned: string[] = [];
    const warn = (l: string) => warned.push(l);
    expect(await settleK8sDb({ kubectl: staleCluster('fail'), ip: RETIRED_IP, warn })).toBe(false);
    expect(await settleK8sDb({ kubectl: staleCluster('ok'), ip: RETIRED_IP, warn })).toBe(true);
    expect(warned).toEqual([]);
  });
});
