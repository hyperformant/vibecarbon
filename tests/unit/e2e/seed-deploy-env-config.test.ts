import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { updateProjectConfig } from '../../../src/lib/config.js';
import { seedDeployEnvConfig } from '../../../tests/e2e/utils/cli-runner.js';
import { readProjectConfig } from '../../../tests/e2e/utils/project-config.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * Regression coverage for a d1 (DigitalOcean) restore-after-destroy failure:
 * the restore step's `runDeploy()` call omitted `provider`, so the re-seed
 * wrote region/serverType/domain/dnsProvider but left `provider` unset —
 * the redeployed CLI then defaulted to Hetzner (providerFor's sanctioned
 * fallback for a missing `provider` key) and its region guard rejected the
 * DO-only region ('nyc3' isn't a Hetzner region), failing the redeploy
 * instantly. The fix threads `provider: config.provider` through every
 * `runDeploy()` call site in _run-lifecycle.ts (see the sibling wiring test);
 * this file pins the underlying seed helper's write behavior directly.
 */
describe('seedDeployEnvConfig', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = createTempDir('seed-env-config-test-');
  });

  type Seeded = { environments: Record<string, Record<string, unknown>> };

  function readEnvConfig(envName: string): Record<string, unknown> {
    return (readProjectConfig<Seeded>(projectDir) as Seeded).environments[envName];
  }

  it('writes provider for a DigitalOcean scenario', () => {
    seedDeployEnvConfig(projectDir, 'd1', {
      region: 'nyc3',
      serverType: 's-2vcpu-4gb',
      domain: 'app.example.com',
      dnsProvider: 'cloudflare',
      provider: 'digitalocean',
    });

    const envCfg = readEnvConfig('d1');
    expect(envCfg.provider).toBe('digitalocean');
    expect(envCfg.region).toBe('nyc3');
    expect(envCfg.serverType).toBe('s-2vcpu-4gb');
  });

  it('leaves provider absent (hetzner-consistent) for a release scenario that never passes it', () => {
    seedDeployEnvConfig(projectDir, 'prod', {
      region: 'fsn1',
      serverType: 'cx23',
      domain: 'app.example.com',
      dnsProvider: 'cloudflare',
      // provider intentionally omitted — the 4 release scenarios never set it.
    });

    const envCfg = readEnvConfig('prod');
    expect(envCfg).not.toHaveProperty('provider');
    expect(envCfg.region).toBe('fsn1');
  });

  it('seeds no serverType for an unpinned scenario, and a re-seed keeps the one the deploy recorded', () => {
    // The matrix deploys the default sizes: the resolver hands every scenario
    // serverType undefined, so the CLI picks and records the type itself.
    const settings = { region: 'nbg1', domain: 'app.example.com', dnsProvider: 'hetzner' };
    seedDeployEnvConfig(projectDir, 'e1', settings);
    expect(readEnvConfig('e1')).not.toHaveProperty('serverType');

    // What the deploy (or a scale) recorded survives the warm redeploy's re-seed.
    updateProjectConfig((config: Seeded) => {
      config.environments.e1.serverType = 'cpx32';
    }, projectDir);
    seedDeployEnvConfig(projectDir, 'e1', settings);
    expect(readEnvConfig('e1').serverType).toBe('cpx32');
  });

  it('a re-seed after a deploy saved state lands in the state file, never beside it', () => {
    // Every deploy is seeded first, and the first deploy saves the
    // environment to .vibecarbon/state.json. A seed written straight into
    // .vibecarbon.json would then put `environments` in both files, which the
    // CLI refuses: the scenario's second deploy would stop before it started.
    const settings = { domain: 'app.example.com', dnsProvider: 'cloudflare' };
    seedDeployEnvConfig(projectDir, 'e1', { ...settings, region: 'nbg1' });
    updateProjectConfig((config: Seeded) => {
      config.environments.e1.status = 'deployed';
    }, projectDir);
    seedDeployEnvConfig(projectDir, 'e1', { ...settings, region: 'fsn1' });

    expect(readEnvConfig('e1')).toMatchObject({ region: 'fsn1', status: 'deployed' });
    const committed = JSON.parse(readFileSync(join(projectDir, '.vibecarbon.json'), 'utf-8'));
    expect(committed).not.toHaveProperty('environments');
  });

  it('is idempotent across a re-seed (restore-after-destroy re-invocation): provider set once, stays set', () => {
    seedDeployEnvConfig(projectDir, 'd1', {
      region: 'nyc3',
      domain: 'app.example.com',
      dnsProvider: 'cloudflare',
      provider: 'digitalocean',
    });
    // Second seed call (e.g. the restore step re-invoking with the same
    // scenario config) must not drop the previously-written provider.
    seedDeployEnvConfig(projectDir, 'd1', {
      region: 'nyc3',
      domain: 'app.example.com',
      dnsProvider: 'cloudflare',
      provider: 'digitalocean',
    });

    expect(readEnvConfig('d1').provider).toBe('digitalocean');
  });

  it('merges into an existing config file rather than overwriting other environments', () => {
    seedDeployEnvConfig(projectDir, 'd1', {
      region: 'nyc3',
      domain: 'd1.example.com',
      dnsProvider: 'cloudflare',
      provider: 'digitalocean',
    });
    seedDeployEnvConfig(projectDir, 'e1', {
      region: 'fsn1',
      domain: 'e1.example.com',
      dnsProvider: 'cloudflare',
    });

    expect(existsSync(join(projectDir, '.vibecarbon.json'))).toBe(true);
    expect(readEnvConfig('d1').provider).toBe('digitalocean');
    expect(readEnvConfig('e1')).not.toHaveProperty('provider');
  });
});

describe('readProjectConfig', () => {
  it('a project the CLI refuses to read is null, and the refusal is printed first', () => {
    const projectDir = createTempDir('read-project-config-test-');
    writeFileSync(join(projectDir, '.vibecarbon.json'), JSON.stringify({ environments: {} }));
    mkdirSync(join(projectDir, '.vibecarbon'));
    writeFileSync(
      join(projectDir, '.vibecarbon', 'state.json'),
      JSON.stringify({ rev: 1, environments: {} }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(readProjectConfig(projectDir)).toBeNull();
      // Without the line a scenario fails later on "no server IPs found" and the cause is gone.
      expect(warn.mock.calls.flat().join('\n')).toContain(
        '"environments" is in both .vibecarbon.json and .vibecarbon/state.json',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('no project file is null and says nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(readProjectConfig(createTempDir('read-project-config-test-'))).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
