import { describe, expect, it } from 'vitest';
import { ENV_IDENTITY_FIELDS, envIdentityOf } from '../../../src/lib/env-identity.js';
import { recordedEnv } from '../../_shared/recorded-env.js';

/**
 * The fields of an environment that describe WHAT it is (placement, domain,
 * DNS, its app and backup buckets, server sizing) as opposed to what
 * currently EXISTS (servers, state bucket, deploy state). destroy records the former
 * under `destroyedEnvironments.<env>` so a redeploy of the same name starts
 * from them instead of a hand-typed JSON block (region-move runbook,
 * 2026-09-15); deploy reads it back and clears it once the env is live.
 */
describe('envIdentityOf', () => {
  // A k8s-ha pair as its deploy records it.
  const live = recordedEnv('k8s-ha', {
    provider: 'hetzner',
    domain: 'app.example.com',
    dnsProvider: 'cloudflare',
    dns: { provider: 'cloudflare', zoneId: 'z1' },
    backupS3: { bucket: 'proj-abc-backups', region: 'fsn1', endpoint: 'https://fsn1.x' },
    backup: { schedule: '0 */6 * * *', retentionDays: 30 },
    region: 'ash',
    secondaryRegion: 'hil',
    serverType: 'cpx21',
    masterServerType: 'cpx22',
    dbServerType: 'cpx32',
    workerServerType: 'cpx22',
    // runtime — must NOT carry over
    status: 'deployed',
    servers: [{ name: 'master', id: '1', ip: '5.161.241.125' }],
    // the app bucket a plain destroy keeps; its state bucket and endpoint are runtime
    s3: {
      bucket: 'proj-abc-prod-storage',
      region: 'fsn1',
      endpoint: 'https://fsn1.x',
      stateBucket: 'x-pulumi-state-c86bb1',
      bucketCreatedAt: '2026-08-30T15:20:00Z',
    },
    deployedAt: '2026-08-30T15:30:41Z',
    deployedCommit: 'edd67e5',
    deployedDirty: false,
    ha: { enabled: true, failoverRegion: 'hil', primary: { masterIp: '1.1.1.1' } },
    networkId: '123',
  });

  it('keeps placement, domain, DNS, backup bucket, server sizing and the HA bit', () => {
    const id = envIdentityOf(live);
    expect(id).toEqual({
      provider: 'hetzner',
      deployMode: 'kubernetes',
      // The tier's bit, no topology: a destroyed pair comes back as a pair.
      ha: { enabled: true },
      domain: 'app.example.com',
      dnsProvider: 'cloudflare',
      dns: { provider: 'cloudflare', zoneId: 'z1' },
      backupS3: { bucket: 'proj-abc-backups', region: 'fsn1', endpoint: 'https://fsn1.x' },
      backup: { schedule: '0 */6 * * *', retentionDays: 30 },
      region: 'ash',
      secondaryRegion: 'hil',
      serverType: 'cpx21',
      masterServerType: 'cpx22',
      dbServerType: 'cpx32',
      workerServerType: 'cpx22',
      s3: { bucket: 'proj-abc-prod-storage', region: 'fsn1' },
    });
  });

  it('drops every runtime field (servers, state bucket, deploy state, HA topology)', () => {
    const id = envIdentityOf(live) as Record<string, unknown>;
    for (const k of [
      'status',
      'servers',
      'deployedAt',
      'deployedCommit',
      'deployedDirty',
      'networkId',
    ]) {
      expect(id, k).not.toHaveProperty(k);
    }
    expect(id.ha).toEqual({ enabled: true });
    // A single cluster or server keeps no `ha` at all.
    expect(envIdentityOf(recordedEnv('k8s', { region: 'ash' }))).not.toHaveProperty('ha');
    expect(envIdentityOf(recordedEnv('compose-ha'))).toEqual({
      deployMode: 'compose-ha',
      ha: { enabled: true },
    });
  });

  it('omits identity fields the env never had rather than writing undefined', () => {
    expect(envIdentityOf({ provider: 'hetzner', domain: 'a.b' })).toEqual({
      provider: 'hetzner',
      domain: 'a.b',
    });
  });

  it('keeps a bucket pin with the app bucket', () => {
    expect(
      envIdentityOf({ s3: { bucket: 'old-uploads', bucketPin: 'old-uploads', stateBucket: 'x' } }),
    ).toEqual({ s3: { bucket: 'old-uploads', bucketPin: 'old-uploads' } });
  });

  it('the allowlist is explicit: the kept app bucket is identity, the servers are not', () => {
    expect(ENV_IDENTITY_FIELDS).toContain('backupS3');
    expect(ENV_IDENTITY_FIELDS).toContain('s3');
    expect(ENV_IDENTITY_FIELDS).not.toContain('servers');
    // The environment's name is its key in the map; no record repeats it.
    expect(ENV_IDENTITY_FIELDS).not.toContain('envName');
  });
});

describe('resolveEnvSeed (deploy-side read)', () => {
  it('prefers the live environment when it exists', async () => {
    const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
    const cfg = {
      environments: { prod: { status: 'deployed', region: 'fsn1' } },
      destroyedEnvironments: { prod: { region: 'ash', destroyedAt: '2026-09-15T17:03:00Z' } },
    };
    expect(resolveEnvSeed(cfg, 'prod')).toEqual({
      envConfig: { status: 'deployed', region: 'fsn1' },
      fromDestroyed: null,
    });
  });

  it('falls back to the recorded identity of a destroyed environment of the same name', async () => {
    const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
    const cfg = {
      environments: {},
      destroyedEnvironments: {
        prod: {
          provider: 'hetzner',
          domain: 'a.b',
          region: 'ash',
          destroyedAt: '2026-09-15T17:03:00Z',
        },
      },
    };
    const r = resolveEnvSeed(cfg, 'prod');
    expect(r.envConfig).toEqual({ provider: 'hetzner', domain: 'a.b', region: 'ash' });
    expect(r.fromDestroyed).toEqual({ destroyedAt: '2026-09-15T17:03:00Z' });
    // destroyedAt is bookkeeping, not env config — it must not leak into the
    // block deploy persists.
    expect(r.envConfig).not.toHaveProperty('destroyedAt');
  });

  it('a -purge left no backups to keep: the seed drops the flag and the backups record with it', async () => {
    // The purge deleted the environment's backups folder (and the bucket, when
    // no other environment kept backups in it). A recorded bucket is never
    // moved so earlier backups stay where restore looks, and there are none:
    // the rebuild chooses its backups bucket as a new environment would.
    const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
    const r = resolveEnvSeed(
      {
        environments: {},
        destroyedEnvironments: {
          staging: {
            region: 'nbg1',
            backupS3: { bucket: 'b', region: 'fsn1' },
            backupsPurged: true,
            destroyedAt: 'x',
          },
        },
      },
      'staging',
    );
    expect(r.envConfig).toEqual({ region: 'nbg1' });
  });

  it('a -purge that deleted the app bucket: the seed keeps its name, never the mark', async () => {
    // The rebuild lands on the same name (and makes the bucket again); the
    // mark is the destroy's bookkeeping for the app key fence.
    const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
    const r = resolveEnvSeed(
      {
        environments: {},
        destroyedEnvironments: {
          staging: {
            s3: { bucket: 'proj-abc-staging', region: 'fsn1' },
            appBucketPurged: true,
            destroyedAt: 'x',
          },
        },
      },
      'staging',
    );
    expect(r.envConfig).toEqual({ s3: { bucket: 'proj-abc-staging', region: 'fsn1' } });
  });

  it('a record the app key fence marked not found: the seed keeps the bucket name, never the marks', async () => {
    const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
    const r = resolveEnvSeed(
      {
        environments: {},
        destroyedEnvironments: {
          staging: {
            s3: { bucket: 'proj-abc-staging', region: 'fsn1' },
            appBucketNotFound: '2026-11-10T00:00:00.000Z',
            backupsNotFound: '2026-11-10T00:00:00.000Z',
            destroyedAt: 'x',
          },
        },
      },
      'staging',
    );
    expect(r.envConfig).toEqual({ s3: { bucket: 'proj-abc-staging', region: 'fsn1' } });
  });

  it('a plain destroy kept the backups: the seed keeps their record', async () => {
    const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
    const r = resolveEnvSeed(
      {
        environments: {},
        destroyedEnvironments: {
          staging: {
            region: 'nbg1',
            backupS3: { bucket: 'b', region: 'fsn1' },
            destroyedAt: 'x',
          },
        },
      },
      'staging',
    );
    expect(r.envConfig).toEqual({ region: 'nbg1', backupS3: { bucket: 'b', region: 'fsn1' } });
  });

  it('returns an empty block for a name that never existed', async () => {
    const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
    expect(resolveEnvSeed({ environments: {} }, 'staging')).toEqual({
      envConfig: {},
      fromDestroyed: null,
    });
  });
});

describe('clearDestroyedRecord', () => {
  it('removes the record for that env and drops the map when empty', async () => {
    const { clearDestroyedRecord } = await import('../../../src/lib/env-identity.js');
    const cfg = {
      environments: { prod: { status: 'deployed' } },
      destroyedEnvironments: { prod: { region: 'ash', destroyedAt: 'x' } },
    };
    const out = clearDestroyedRecord(cfg, 'prod');
    expect(out).not.toHaveProperty('destroyedEnvironments');
    expect(out.environments).toEqual({ prod: { status: 'deployed' } });
    expect(cfg.destroyedEnvironments).toEqual({ prod: { region: 'ash', destroyedAt: 'x' } }); // pure
  });

  it('leaves other envs’ records alone and is a no-op without a record', async () => {
    const { clearDestroyedRecord } = await import('../../../src/lib/env-identity.js');
    const cfg = { destroyedEnvironments: { staging: { region: 'nbg1', destroyedAt: 'y' } } };
    expect(clearDestroyedRecord(cfg, 'prod')).toEqual(cfg);
    expect(clearDestroyedRecord({ environments: {} }, 'prod')).toEqual({ environments: {} });
  });
});

describe('deploy wiring (static)', () => {
  it('prompts.js seeds envConfig via resolveEnvSeed and the orchestrator clears the record before the final save', async () => {
    const { readFileSync } = await import('node:fs');
    const prompts = readFileSync('src/lib/deploy/prompts.js', 'utf8');
    expect(prompts).toMatch(/resolveEnvSeed\(projectConfig,\s*environment\)/);
    const orch = readFileSync('src/lib/deploy/orchestrator.js', 'utf8');
    // The final persist must go THROUGH the clear, not merely near it: the
    // final write's mutator returns the cleared config.
    expect(orch).toMatch(/return clearDestroyedRecord\(finalConfig,\s*environment\);\s*\}\);/);
  });
});
