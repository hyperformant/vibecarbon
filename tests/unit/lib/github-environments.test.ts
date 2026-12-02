/**
 * Unit tests for src/lib/github-environments.js. Mocks `runCommandAsync` so
 * no real `gh` calls are made; verifies the argv passed. The module lists
 * names at GitHub, writes only the build workflow's repo variables, and
 * deletes only by name: an entry of a GitHub Environment, or an Environment
 * the caller found empty (removeRetiredGitopsCopies).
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
      // kube-system/hcloud step, went before them
      // (tests/unit/deploy/gitops-provider-token.test.ts).
      const src = readRepoFile('src/lib/github-environments.js');
      expect(src).not.toMatch(/'secret',\s*'set'/);
      expect(src).not.toMatch(/'workflow',\s*'run'/);
      // gh api only reads an Environment or deletes: never a PUT, PATCH or POST.
      expect(src).not.toMatch(/'-X',\s*'(PUT|PATCH|POST)'|--method/);
      expect([...src.matchAll(/'api'/g)]).toHaveLength(3);
      expect([...src.matchAll(/'-X',\s*'DELETE'/g)]).toHaveLength(2);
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

  describe('listEnvironmentVariables', () => {
    it('lists the variable names of an environment, bounded by the timeout', async () => {
      runCommandAsyncMock.mockImplementation(async () => 'SITE_URL\nTLS_CERT_ISSUER\n');
      const { listEnvironmentVariables } = await freshImport();
      expect(await listEnvironmentVariables('prod-primary', { timeout: 5000 })).toEqual([
        'SITE_URL',
        'TLS_CERT_ISSUER',
      ]);
      expect(runCommandAsyncMock.mock.calls[0]).toEqual([
        ['gh', 'variable', 'list', '--env', 'prod-primary', '--json', 'name', '-q', '.[].name'],
        { cleanEnv: true, silent: true, timeout: 5000 },
      ]);
    });

    it('an environment that does not exist has no variables; any other failure throws', async () => {
      const { listEnvironmentVariables } = await freshImport();
      runCommandAsyncMock.mockImplementation(async () => {
        throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 404: Not Found' });
      });
      expect(await listEnvironmentVariables('nope')).toEqual([]);
      runCommandAsyncMock.mockImplementation(async () => {
        throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 502: Bad Gateway' });
      });
      await expect(listEnvironmentVariables('prod')).rejects.toThrow('Command failed');
    });
  });

  describe('listEnvironmentSecretNames', () => {
    it('lists the secret names of an environment, bounded by the timeout; a missing environment has none', async () => {
      runCommandAsyncMock.mockImplementation(async () => 'KUBECONFIG_B64\nDB_PASSWORD\n');
      const { listEnvironmentSecretNames } = await freshImport();
      expect(await listEnvironmentSecretNames('prod-primary', { timeout: 5000 })).toEqual([
        'KUBECONFIG_B64',
        'DB_PASSWORD',
      ]);
      // Names only: GitHub never returns a secret's value.
      expect(runCommandAsyncMock.mock.calls[0]).toEqual([
        ['gh', 'secret', 'list', '--env', 'prod-primary', '--json', 'name', '-q', '.[].name'],
        { cleanEnv: true, silent: true, timeout: 5000 },
      ]);
      runCommandAsyncMock.mockImplementation(async () => {
        throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 404: Not Found' });
      });
      expect(await listEnvironmentSecretNames('nope')).toEqual([]);
      runCommandAsyncMock.mockImplementation(async () => {
        throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 502: Bad Gateway' });
      });
      await expect(listEnvironmentSecretNames('prod')).rejects.toThrow('Command failed');
    });
  });

  describe('deletes', () => {
    it('an Environment entry by name, through the repo given; a 404 is gone, any other failure throws', async () => {
      const { deleteEnvironmentEntry } = await freshImport();
      expect(
        await deleteEnvironmentEntry({
          repo: 'acme/shop',
          envName: 'prod',
          kind: 'secrets',
          name: 'KUBECONFIG_B64',
          timeout: 5000,
        }),
      ).toBe('deleted');
      expect(runCommandAsyncMock.mock.calls[0]).toEqual([
        ['gh', 'api', '-X', 'DELETE', 'repos/acme/shop/environments/prod/secrets/KUBECONFIG_B64'],
        { cleanEnv: true, silent: true, timeout: 5000 },
      ]);
      runCommandAsyncMock.mockImplementation(async () => {
        throw Object.assign(new Error('Command failed'), { stderr: 'gh: Not Found (HTTP 404)' });
      });
      expect(
        await deleteEnvironmentEntry({
          repo: 'acme/shop',
          envName: 'prod',
          kind: 'variables',
          name: 'SITE_URL',
        }),
      ).toBe('gone');
      runCommandAsyncMock.mockImplementation(async () => {
        throw Object.assign(new Error('Command failed'), {
          stderr: 'gh: Must have admin rights to Repository. (HTTP 403)',
        });
      });
      await expect(
        deleteEnvironmentEntry({ repo: 'acme/shop', envName: 'prod', kind: 'secrets', name: 'X' }),
      ).rejects.toThrow('Command failed');
    });

    it('reads whether an Environment has rules of its own, and deletes one; missing is null, then gone', async () => {
      const { environmentHasRules, deleteEmptyEnvironment } = await freshImport();
      runCommandAsyncMock.mockImplementation(async () =>
        JSON.stringify({ protection_rules: [], deployment_branch_policy: null }),
      );
      expect(await environmentHasRules({ repo: 'acme/shop', envName: 'prod' })).toBe(false);
      runCommandAsyncMock.mockImplementation(async () =>
        JSON.stringify({ protection_rules: [{ type: 'wait_timer' }] }),
      );
      expect(await environmentHasRules({ repo: 'acme/shop', envName: 'prod' })).toBe(true);
      runCommandAsyncMock.mockImplementation(async () =>
        JSON.stringify({
          protection_rules: [],
          deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
        }),
      );
      expect(await environmentHasRules({ repo: 'acme/shop', envName: 'prod' })).toBe(true);
      runCommandAsyncMock.mockImplementation(async () => '');
      expect(await deleteEmptyEnvironment({ repo: 'acme/shop', envName: 'prod' })).toBe('deleted');
      expect(runCommandAsyncMock.mock.calls.at(-1)?.[0]).toEqual([
        'gh',
        'api',
        '-X',
        'DELETE',
        'repos/acme/shop/environments/prod',
      ]);
      runCommandAsyncMock.mockImplementation(async () => {
        throw Object.assign(new Error('Command failed'), { stderr: 'gh: Not Found (HTTP 404)' });
      });
      expect(await environmentHasRules({ repo: 'acme/shop', envName: 'prod' })).toBeNull();
      expect(await deleteEmptyEnvironment({ repo: 'acme/shop', envName: 'prod' })).toBe('gone');
    });
  });

  it('lists through the repo given', async () => {
    const { listEnvironmentSecretNames } = await freshImport();
    await listEnvironmentSecretNames('prod', { repo: 'acme/shop' });
    expect(runCommandAsyncMock.mock.calls[0][0]).toEqual([
      'gh',
      'secret',
      'list',
      '--env',
      'prod',
      '--repo',
      'acme/shop',
      '--json',
      'name',
      '-q',
      '.[].name',
    ]);
  });
});
