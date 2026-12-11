/**
 * `remove` reads the add-on's manifest to know which files are its own. When
 * -online cannot reach GitHub it reads the packaged copy, so `remove redis`
 * never names k8s/base/redis/, which every project has from create.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

vi.mock('@clack/prompts', () => ({ log: { warn: vi.fn() } }));
vi.mock('../../../src/add.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/add.js')>();
  return {
    ...real,
    fetchServiceManifest: async (name: string, offline: boolean) => {
      if (!offline) throw new Error('fetch failed');
      return real.fetchServiceManifest(name, true);
    },
  };
});

const { readServiceManifest } = await import('../../../src/remove.js');

describe('remove: reading the add-on manifest', () => {
  it('falls back to the packaged manifest when the online fetch fails', async () => {
    const packaged = JSON.parse(
      readFileSync(join(REPO_ROOT, 'services', 'redis', 'manifest.json'), 'utf-8'),
    );
    const manifest = await readServiceManifest('redis', false);
    expect(manifest).toEqual(packaged);
    expect(Object.values(manifest.files)).not.toContain('k8s/base/redis/');
    expect(manifest.kustomization).toBeUndefined();
  });

  it('is null for a service with no manifest anywhere, online or packaged', async () => {
    expect(await readServiceManifest('bogus', false)).toBeNull();
    expect(await readServiceManifest('bogus', true)).toBeNull();
  });
});
