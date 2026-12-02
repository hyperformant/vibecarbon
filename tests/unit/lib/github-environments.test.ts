/**
 * Unit tests for src/lib/github-environments.js. Mocks `runCommandAsync` so
 * no real `gh` calls are made; verifies the argv passed. The module writes
 * only the build workflow's repo variables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

const runCommandAsyncMock = vi.fn();

vi.mock('../../../src/lib/command.js', () => ({
  runCommandAsync: runCommandAsyncMock,
}));

async function freshImport() {
  // Reset module cache so mocks are re-applied on each import.
  vi.resetModules();
  return import('../../../src/lib/github-environments.js');
}

describe('github-environments', () => {
  beforeEach(() => {
    runCommandAsyncMock.mockReset();
    runCommandAsyncMock.mockImplementation(async () => '');
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('writes', () => {
    it('writes no secret anywhere, and starts no workflow: the one write is the build workflow repo variables', async () => {
      // The per-environment seeding and the kubeconfig upload went with
      // deploy.yml; the last repo-level secret, the Hetzner token for its
      // kube-system/hcloud step, went before them.
      const src = readRepoFile('src/lib/github-environments.js');
      expect(src).not.toMatch(/'secret',\s*'set'/);
      expect(src).not.toMatch(/'workflow',\s*'run'/);
      // No gh api call at all: nothing at GitHub is read, changed or deleted here.
      expect(src).not.toMatch(/'api'|'-X'|--method/);
      expect([...src.matchAll(/'variable',\s*'set'/g)]).toHaveLength(1);
      const { seedBuildVars } = await freshImport();
      expect(
        await seedBuildVars({ VITE_GITHUB_REPO_URL: 'https://x.test', VITE_EMPTY: '', OTHER: 'y' }),
      ).toEqual(['VITE_GITHUB_REPO_URL']);
      expect(runCommandAsyncMock.mock.calls).toEqual([
        [
          ['gh', 'variable', 'set', 'VITE_GITHUB_REPO_URL', '--body', 'https://x.test'],
          { cleanEnv: true, silent: true },
        ],
      ]);
    });
  });
});
