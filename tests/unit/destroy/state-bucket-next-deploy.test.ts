/**
 * The state bucket the next deploy opens, after every way a destroy can end.
 *
 * A plain destroy keeps the project's Pulumi state bucket, and the next
 * deploy must open that same bucket: a second one would orphan the kept one,
 * and a bucket made minutes ago is the worst backend there is. A -purge of
 * the last environment that deleted the bucket, or left it for you to delete
 * by hand, must send the next deploy to a NEW name: recreating the deleted
 * name lost acked writes on 2026-08-07.
 *
 * No field hands the kept name over: the derived name already is that name
 * in every outcome, because it embeds `stateBucketGeneration`, which rotates
 * only where the bucket goes. This file walks each outcome of
 * retainStateBucket through the real config write and asks the resolver.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readProjectConfigFile, updateProjectConfig } from '../../../src/lib/config.js';
import { createLeakLedger } from '../../../src/lib/destroy/leak-ledger.js';
import {
  projectStateBucketBase,
  resolveStateBucketName,
} from '../../../src/lib/providers/s3-base.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const promptCreds = vi.fn();
const s3 = { emptyAndDeleteBucket: vi.fn() };

vi.mock('../../../src/lib/providers/index.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    providerFor: () => ({ NAME: 'Hetzner Cloud', promptObjectStorageCredentials: promptCreds }),
    getObjectStorageProvider: async () => s3,
  };
});

const { DESTROY_EFFECTS } = await import('../../../src/destroy.js');

type Project = {
  projectName: string;
  bucketSalt: string;
  stateBucketGeneration: string;
  stateBucket?: string;
  environments?: Record<string, { s3?: { stateBucket?: string } }>;
};

const PIN = 'team-shared-pulumi-state';

/** The bucket a deploy of `envName` opens for this project, as orchestrator.js asks. */
const nextDeployBucket = (config: Project, envName: string) =>
  resolveStateBucketName({
    envStateBucket: config.environments?.[envName]?.s3?.stateBucket,
    projectPin: config.stateBucket,
    projectBase: projectStateBucketBase(config),
    generation: config.stateBucketGeneration,
  });

/** An environment as a deploy of this project records it: its state bucket is the one resolved then. */
const deployed = (config: Project, envName: string) => ({
  provider: 'hetzner',
  deployMode: 'compose',
  status: 'deployed',
  region: 'fsn1',
  s3: {
    bucket: `myapp-cd9ecc-${envName}-storage`,
    region: 'fsn1',
    stateBucket: nextDeployBucket(config, envName),
    stateBucketRegion: 'fsn1',
  },
});

let dir: string;

/** A project as `create` writes it, with `envs` deployed, saved through the real writer. */
function project(envs: string[], { pin }: { pin?: string } = {}): Project {
  const config: Project = {
    projectName: 'myapp',
    bucketSalt: 'cd9ecc',
    stateBucketGeneration: 'aaaaaa',
    ...(pin && { stateBucket: pin }),
  };
  config.environments = Object.fromEntries(envs.map((name) => [name, deployed(config, name)]));
  updateProjectConfig(() => structuredClone(config), dir);
  return config;
}

/** Run destroy's state bucket step and its config step for one environment, and return the project as saved. */
async function destroyProd(
  config: Project,
  {
    purge = false,
    entryKept = false,
    environment = 'prod',
  }: { purge?: boolean; entryKept?: boolean; environment?: string } = {},
) {
  const leaks = createLeakLedger();
  // A line a re-run can act on: this destroy keeps prod's entry.
  if (entryKept) {
    leaks.leak({
      resourceClass: 'server',
      resource: `myapp-${environment}`,
      reason: 'delete failed: 503',
      hint: 'Delete it via the Hetzner Cloud console.',
    });
  }
  const messages: string[] = [];
  const ctx = {
    envConfig: config.environments?.[environment],
    projectConfig: config,
    environment,
    args: { purgeBackups: purge },
    results: { leaks },
    spinner: {
      start: (m?: string) => messages.push(m ?? ''),
      stop: (m?: string) => messages.push(m ?? ''),
      message: (m?: string) => messages.push(m ?? ''),
    },
    isK8s: false,
  };
  await DESTROY_EFFECTS.retainStateBucket(ctx);
  await DESTROY_EFFECTS.updateProjectConfig(ctx);
  return { saved: readProjectConfigFile(dir) as Project, said: messages.join('\n') };
}

beforeEach(() => {
  dir = createTempDir('vc-state-bucket-next-');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  promptCreds.mockReset();
  promptCreds.mockResolvedValue({ accessKey: 'AK', secretKey: 'SK' });
  s3.emptyAndDeleteBucket.mockReset();
  s3.emptyAndDeleteBucket.mockResolvedValue({ deleted: true, objectsRemoved: 3 });
});

describe('the next deploy opens the state bucket the destroy kept', () => {
  it('a plain destroy of the only environment', async () => {
    const config = project(['prod']);
    const kept = config.environments?.prod.s3?.stateBucket;
    const { saved, said } = await destroyProd(config);
    expect(said).toContain(`Pulumi state bucket kept for reuse: ${kept} `);
    expect(saved.environments?.prod).toBeUndefined();
    // The same environment deployed again, and a new one.
    expect(nextDeployBucket(saved, 'prod')).toBe(kept);
    expect(nextDeployBucket(saved, 'staging')).toBe(kept);
    expect(s3.emptyAndDeleteBucket).not.toHaveBeenCalled();
  });

  it('a plain destroy with another environment left', async () => {
    const config = project(['prod', 'staging']);
    const kept = config.environments?.prod.s3?.stateBucket;
    const { saved } = await destroyProd(config);
    expect(nextDeployBucket(saved, 'prod')).toBe(kept);
    expect(nextDeployBucket(saved, 'staging')).toBe(kept);
    expect(nextDeployBucket(saved, 'qa')).toBe(kept);
  });

  it('a -purge with another environment left keeps it for that environment', async () => {
    const config = project(['prod', 'staging']);
    const kept = config.environments?.prod.s3?.stateBucket;
    const { saved, said } = await destroyProd(config, { purge: true });
    expect(said).toContain(`Pulumi state bucket kept for 1 other environment(s): ${kept}`);
    expect(s3.emptyAndDeleteBucket).not.toHaveBeenCalled();
    expect(saved.stateBucketGeneration).toBe('aaaaaa');
    expect(nextDeployBucket(saved, 'prod')).toBe(kept);
    expect(nextDeployBucket(saved, 'staging')).toBe(kept);
    expect(nextDeployBucket(saved, 'qa')).toBe(kept);
  });

  it('a -purge that keeps the entry keeps the bucket for the retry', async () => {
    const config = project(['prod']);
    const kept = config.environments?.prod.s3?.stateBucket;
    const { saved, said } = await destroyProd(config, { purge: true, entryKept: true });
    expect(said).toContain(`Pulumi state bucket kept: ${kept}.`);
    expect(s3.emptyAndDeleteBucket).not.toHaveBeenCalled();
    expect(saved.environments?.prod).toBeDefined();
    expect(saved.stateBucketGeneration).toBe('aaaaaa');
    expect(nextDeployBucket(saved, 'prod')).toBe(kept);
    expect(nextDeployBucket(saved, 'staging')).toBe(kept);
  });

  it('a plain destroy, then a -purge of the environment that was left: a new name', async () => {
    const config = project(['prod', 'staging']);
    const purged = config.environments?.prod.s3?.stateBucket;
    const { saved: afterProd } = await destroyProd(config);
    const { saved } = await destroyProd(afterProd, { purge: true, environment: 'staging' });
    expect(s3.emptyAndDeleteBucket).toHaveBeenCalledWith(purged);
    expect(saved.stateBucketGeneration).not.toBe('aaaaaa');
    for (const env of ['prod', 'staging', 'qa']) {
      expect(nextDeployBucket(saved, env)).toBe(
        `myapp-cd9ecc-storage-pulumi-state-${saved.stateBucketGeneration}`,
      );
    }
  });

  it('a pin taken out of .vibecarbon.json before the destroy: the next deploy derives the name', async () => {
    // The pin is the one hand-set key. With it gone the project has no named
    // bucket, so a new environment gets the project's own, not the old pin.
    const config = project(['prod'], { pin: PIN });
    updateProjectConfig((onDisk: Project) => {
      delete onDisk.stateBucket;
    }, dir);
    delete config.stateBucket;
    const { saved, said } = await destroyProd(config);
    expect(said).toContain(`Pulumi state bucket kept for reuse: ${PIN} `);
    expect(nextDeployBucket(saved, 'prod')).toBe('myapp-cd9ecc-storage-pulumi-state-aaaaaa');
  });

  it('a pinned bucket, plain or -purge: the pin names it', async () => {
    for (const purge of [false, true]) {
      const config = project(['prod'], { pin: PIN });
      expect(config.environments?.prod.s3?.stateBucket).toBe(PIN);
      const { saved, said } = await destroyProd(config, { purge });
      expect(said).toContain(`Pulumi state bucket kept (pinned): ${PIN}`);
      expect(nextDeployBucket(saved, 'prod')).toBe(PIN);
      expect(nextDeployBucket(saved, 'staging')).toBe(PIN);
    }
    expect(s3.emptyAndDeleteBucket).not.toHaveBeenCalled();
  });
});

describe('after a -purge of the last environment the next deploy opens a new name', () => {
  const freshName = (saved: Project, purged: string | undefined) => {
    expect(saved.stateBucketGeneration).toMatch(/^[0-9a-f]{6}$/);
    expect(saved.stateBucketGeneration).not.toBe('aaaaaa');
    for (const env of ['prod', 'staging']) {
      expect(nextDeployBucket(saved, env)).not.toBe(purged);
      expect(nextDeployBucket(saved, env)).toBe(
        `myapp-cd9ecc-storage-pulumi-state-${saved.stateBucketGeneration}`,
      );
    }
  };

  it('the bucket was deleted', async () => {
    const config = project(['prod']);
    const purged = config.environments?.prod.s3?.stateBucket;
    const { saved, said } = await destroyProd(config, { purge: true });
    expect(s3.emptyAndDeleteBucket).toHaveBeenCalledWith(purged);
    expect(said).toContain('Pulumi state bucket purged (3 objects removed)');
    freshName(saved, purged);
  });

  it('no credentials: the bucket is left for you to delete by hand', async () => {
    promptCreds.mockResolvedValue(null);
    const config = project(['prod']);
    const purged = config.environments?.prod.s3?.stateBucket;
    const { saved, said } = await destroyProd(config, { purge: true });
    expect(said).toContain('State bucket purge skipped (no credentials available)');
    freshName(saved, purged);
  });

  it('the delete failed: the bucket is left for you to delete by hand', async () => {
    s3.emptyAndDeleteBucket.mockRejectedValue(new Error('503 SlowDown'));
    const config = project(['prod']);
    const purged = config.environments?.prod.s3?.stateBucket;
    const { saved, said } = await destroyProd(config, { purge: true });
    expect(said).toContain('State bucket purge failed: 503 SlowDown');
    freshName(saved, purged);
  });

  it('the bucket was already gone: nothing was deleted, so the name stays', async () => {
    s3.emptyAndDeleteBucket.mockResolvedValue({ deleted: false, objectsRemoved: 0 });
    const config = project(['prod']);
    const gone = config.environments?.prod.s3?.stateBucket;
    const { saved, said } = await destroyProd(config, { purge: true });
    expect(said).toContain('Pulumi state bucket not found');
    expect(saved.stateBucketGeneration).toBe('aaaaaa');
    expect(nextDeployBucket(saved, 'prod')).toBe(gone);
  });
});
