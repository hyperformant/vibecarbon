import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { operatorSecretKeys } from '../../../../src/lib/config-registry.js';
import { detectProjectState } from '../../../../src/lib/next/state.js';
import { recordedEnv } from '../../../_shared/recorded-env.js';
import { createTempDir } from '../../../_shared/temp-dir.js';

/** No-op stand-ins so a test never shells out to docker or loads configure.js. */
const noComposePs = () => ({ available: false, running: [] });
const noFeatures: Array<{
  value: string;
  label: string;
  isConfigured: (env: Record<string, string>, ctx: { projectConfig: object }) => boolean;
}> = [];
const noOperatorKeys = () => [] as string[];

function baseDeps(overrides: Record<string, unknown> = {}) {
  return {
    composePs: noComposePs,
    features: noFeatures,
    operatorKeys: noOperatorKeys,
    ...overrides,
  };
}

describe('detectProjectState', () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('reports no-project for an empty directory', async () => {
    dir = createTempDir('next-state-');
    const result = await detectProjectState(dir, baseDeps());
    expect(result).toEqual({ kind: 'no-project', cwd: dir });
  });

  it('reports no-project when only package.json is present', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'my-app' }));
    const result = await detectProjectState(dir, baseDeps());
    expect(result).toEqual({ kind: 'no-project', cwd: dir });
  });

  it('reports no-project when the manifest exists but docker-compose.yml does not', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    const result = await detectProjectState(dir, baseDeps());
    expect(result).toEqual({ kind: 'no-project', cwd: dir });
  });

  it('resolves the project root from a subdirectory and records where the user is', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const sub = join(dir, 'src', 'client');
    mkdirSync(sub, { recursive: true });

    const result = await detectProjectState(sub, baseDeps());
    // Inside a project, just not where commands run: answer for the project
    // above rather than proposing `create`, which from here would scaffold a
    // second project nested inside the first.
    expect(result.kind).toBe('project');
    expect((result as { cwd: string }).cwd).toBe(dir);
    expect((result as { subdir: string | null }).subdir).toBe(sub);
  });

  it('does not adopt an ancestor that only satisfies the package.json fallback', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'some-monorepo' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const sub = join(dir, 'packages', 'api');
    mkdirSync(sub, { recursive: true });

    // The upward walk requires a real .vibecarbon.json, so an unrelated repo
    // that happens to have a docker-compose.yml is never adopted as "your
    // project" and handed to `up` to start containers in.
    const result = await detectProjectState(sub, baseDeps());
    expect(result).toEqual({ kind: 'no-project', cwd: sub });
  });

  it('reports a project with project.name from projectName when manifest and compose file are present', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(dir, baseDeps());
    expect(result.kind).toBe('project');
    expect((result as { project: { name: string } }).project).toEqual({ name: 'acme' });
  });

  it('maps composePs({available:false, running:[]}) to localDev.dockerAvailable === false', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(
      dir,
      baseDeps({ composePs: () => ({ available: false, running: [] }) }),
    );
    expect((result as { localDev: { dockerAvailable: boolean } }).localDev.dockerAvailable).toBe(
      false,
    );
  });

  it('passes the running services list through unchanged', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(
      dir,
      baseDeps({ composePs: () => ({ available: true, running: ['web', 'db'] }) }),
    );
    expect((result as { localDev: { running: string[] } }).localDev).toEqual({
      dockerAvailable: true,
      running: ['web', 'db'],
    });
  });

  it('includes a feature label when isConfigured returns true', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(
      dir,
      baseDeps({
        features: [{ value: 'cicd', label: 'CI/CD', isConfigured: () => true }],
      }),
    );
    expect((result as { configured: { features: string[] } }).configured.features).toEqual([
      'CI/CD',
    ]);
  });

  it('excludes the providers feature even when its predicate returns true', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(
      dir,
      baseDeps({
        features: [{ value: 'providers', label: 'Providers', isConfigured: () => true }],
      }),
    );
    expect((result as { configured: { features: string[] } }).configured.features).toEqual([]);
  });

  it('does not count a throwing predicate as configured', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(
      dir,
      baseDeps({
        features: [
          {
            value: 'oauth',
            label: 'OAuth',
            isConfigured: () => {
              throw new Error('boom');
            },
          },
        ],
      }),
    );
    expect((result as { configured: { features: string[] } }).configured.features).toEqual([]);
  });

  it('reports providers: true when an operator key has a non-blank value in .env.local', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    writeFileSync(join(dir, '.env.local'), 'HETZNER_API_TOKEN=x\n');
    const result = await detectProjectState(
      dir,
      baseDeps({ operatorKeys: () => ['HETZNER_API_TOKEN'] }),
    );
    expect((result as { configured: { providers: boolean } }).configured.providers).toBe(true);
  });

  it('reports providers: false when the operator key value is blank', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    writeFileSync(join(dir, '.env.local'), 'HETZNER_API_TOKEN=\n');
    const result = await detectProjectState(
      dir,
      baseDeps({ operatorKeys: () => ['HETZNER_API_TOKEN'] }),
    );
    expect((result as { configured: { providers: boolean } }).configured.providers).toBe(false);
  });

  // create writes the state passphrase into every new project's .env.local
  // (lib/state-passphrase.js). vibecarbon made it, so it says nothing about
  // credentials the user saved: counted, a fresh project skipped `up` and
  // `configure` in the guide.
  it('reports providers: false when the only operator key set is the state passphrase create made', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    writeFileSync(
      join(dir, '.env.local'),
      'VIBECARBON_STATE_PASSPHRASE=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ\n',
    );
    const result = await detectProjectState(dir, baseDeps({ operatorKeys: operatorSecretKeys }));
    expect(result).toMatchObject({ configured: { any: false, providers: false } });
  });

  it('includes only live environments, ignoring destroyedEnvironments, preserving order', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        projectName: 'acme',
        environments: {
          prod: { status: 'deployed' },
        },
        destroyedEnvironments: {
          staging: { status: 'destroyed' },
        },
      }),
    );
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(dir, baseDeps());
    expect((result as { environments: unknown[] }).environments).toEqual([
      {
        name: 'prod',
        status: 'deployed',
        tier: null,
        region: null,
        domain: null,
        deployedAt: null,
      },
    ]);
  });

  it('lists two environments in manifest insertion order', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        projectName: 'acme',
        environments: {
          staging: { status: 'deployed', deployMode: 'compose' },
          prod: { status: 'deployed', deployMode: 'kubernetes' },
        },
      }),
    );
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(dir, baseDeps());
    const names = (result as { environments: Array<{ name: string }> }).environments.map(
      (e) => e.name,
    );
    expect(names).toEqual(['staging', 'prod']);
  });

  it('names each environment by the tier its record reads as: a k8s-ha pair is k8s-ha, not kubernetes', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        projectName: 'acme',
        environments: {
          prod: { status: 'deployed', ...recordedEnv('k8s-ha') },
          staging: { status: 'deployed', ...recordedEnv('k8s') },
        },
      }),
    );
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(dir, baseDeps());
    expect(
      (result as { environments: Array<{ name: string; tier: string }> }).environments.map((e) => [
        e.name,
        e.tier,
      ]),
    ).toEqual([
      ['prod', 'k8s-ha'],
      ['staging', 'k8s'],
    ]);
  });

  it('returns a deploying status as-is, leaving step decisions to the caller', async () => {
    dir = createTempDir('next-state-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        projectName: 'acme',
        environments: {
          prod: { status: 'deploying', deployMode: 'compose', region: 'fsn1' },
        },
      }),
    );
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = await detectProjectState(dir, baseDeps());
    expect((result as { environments: unknown[] }).environments).toEqual([
      {
        name: 'prod',
        status: 'deploying',
        tier: 'compose',
        region: 'fsn1',
        domain: null,
        deployedAt: null,
      },
    ]);
  });

  describe('configured.any truth table', () => {
    it('is false when there are no configured features and no providers', async () => {
      dir = createTempDir('next-state-');
      writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
      writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
      const result = await detectProjectState(dir, baseDeps());
      expect((result as { configured: { any: boolean } }).configured.any).toBe(false);
    });

    it('is true when a feature is configured but no providers', async () => {
      dir = createTempDir('next-state-');
      writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
      writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
      const result = await detectProjectState(
        dir,
        baseDeps({ features: [{ value: 'cicd', label: 'CI/CD', isConfigured: () => true }] }),
      );
      expect((result as { configured: { any: boolean } }).configured.any).toBe(true);
    });

    it('is true when providers are configured but no features', async () => {
      dir = createTempDir('next-state-');
      writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
      writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
      writeFileSync(join(dir, '.env.local'), 'HETZNER_API_TOKEN=x\n');
      const result = await detectProjectState(
        dir,
        baseDeps({ operatorKeys: () => ['HETZNER_API_TOKEN'] }),
      );
      expect((result as { configured: { any: boolean } }).configured.any).toBe(true);
    });

    it('is true when both features and providers are configured', async () => {
      dir = createTempDir('next-state-');
      writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'acme' }));
      writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
      writeFileSync(join(dir, '.env.local'), 'HETZNER_API_TOKEN=x\n');
      const result = await detectProjectState(
        dir,
        baseDeps({
          features: [{ value: 'cicd', label: 'CI/CD', isConfigured: () => true }],
          operatorKeys: () => ['HETZNER_API_TOKEN'],
        }),
      );
      expect((result as { configured: { any: boolean } }).configured.any).toBe(true);
    });
  });
});
