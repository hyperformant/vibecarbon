/**
 * One provider's token never reaches another provider's API.
 *
 * Regression: runLifecycle took a `hetznerToken` for every scenario, so on a
 * DigitalOcean k8s-ha failover dns_flip_verified handed the Hetzner token to
 * the DO DNS API (401 "Unable to authenticate you"). The lifecycle now takes
 * the scenario's own provider-neutral `computeToken`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readARecords, getDnsProvider } = vi.hoisted(() => {
  const readARecords = vi.fn(async (_token: string, _zone: string, _name: string) => [
    { id: '1', value: '203.0.113.9' },
  ]);
  return { readARecords, getDnsProvider: vi.fn(async (_id: string) => ({ readARecords })) };
});

vi.mock('../../../src/lib/dns-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/dns-provider.js')>();
  return { ...actual, getDnsProvider };
});

import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { verifyDnsFlip } from '../../e2e/checks/ha-integrity.js';
import { hcloudChildEnv } from '../../e2e/utils/compute-token.js';

const HETZNER_SENTINEL = 'sentinel-hetzner-token';
const DO_SENTINEL = 'sentinel-do-token';

describe('verifyDnsFlip token routing', () => {
  let dir: string;
  beforeEach(() => {
    dir = createTempDir('dnsflip-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        environments: {
          e4: {
            deployMode: 'compose-ha',
            dns: { provider: 'digitalocean', zoneId: 'zone-1' },
            ha: {
              enabled: true,
              primary: { stack: 'e4-primary' },
              standby: { stack: 'e4-standby' },
            },
            servers: [
              { stack: 'e4-primary', ip: '203.0.113.9' },
              { stack: 'e4-standby', ip: '203.0.113.10' },
            ],
          },
        },
      }),
    );
    readARecords.mockClear();
  });

  it('a DigitalOcean scenario reads the DNS zone with the DO token, never the Hetzner one', async () => {
    const result = await verifyDnsFlip({
      projectDir: dir,
      envPrefix: 'e4',
      domain: 'a.do.example.dev',
      provider: 'digitalocean',
      computeToken: DO_SENTINEL,
    });
    expect(result.status).toBe('pass');
    expect(readARecords).toHaveBeenCalled();
    for (const call of readARecords.mock.calls) {
      expect(call[0]).toBe(DO_SENTINEL);
      expect(call[0]).not.toBe(HETZNER_SENTINEL);
    }
  });
});

describe('hcloudChildEnv', () => {
  it('sets HCLOUD_TOKEN for Hetzner only', () => {
    expect(hcloudChildEnv('hetzner', HETZNER_SENTINEL)).toEqual({ HCLOUD_TOKEN: HETZNER_SENTINEL });
    for (const p of ['digitalocean', 'linode', 'vultr', 'scaleway']) {
      expect(hcloudChildEnv(p, DO_SENTINEL)).toEqual({});
    }
  });
});

describe('census: no Hetzner-named token on provider-neutral paths', () => {
  const root = join(REPO_ROOT, 'tests/e2e');
  const lifecycle = readFileSync(join(root, 'scenarios/_run-lifecycle.ts'), 'utf-8');
  const runner = readFileSync(join(root, 'runner.ts'), 'utf-8');
  const collector = readFileSync(join(root, 'metrics/collector.ts'), 'utf-8');

  it('runLifecycle and the collector take a computeToken, not a hetznerToken', () => {
    expect(lifecycle).toMatch(/collector: MetricsCollector,\s+computeToken: string,/);
    expect(collector).not.toMatch(/hetznerToken/);
  });

  it('hetznerToken lives only in the Hetzner-only sweep, never in the lifecycle', () => {
    // The sweep moved out to tests/e2e/utils/sweep-hetzner.ts, so the
    // lifecycle has no Hetzner-named token left at all.
    expect(lifecycle).not.toMatch(/hetznerToken/);
    const hetznerSweep = readFileSync(join(root, 'utils/sweep-hetzner.ts'), 'utf-8');
    expect(hetznerSweep).toMatch(/export async function sweepOrphanedHetznerResources/);
  });

  it('the runner never passes hetznerToken into runLifecycle', () => {
    const call = runner.slice(
      runner.indexOf('runLifecycle('),
      runner.indexOf('runLifecycle(') + 200,
    );
    expect(call).toContain('computeToken');
    expect(call).not.toContain('hetznerToken');
  });

  it('no deploy child env is built from a Hetzner-named token', () => {
    expect(lifecycle).not.toMatch(/HCLOUD_TOKEN:\s*hetznerToken/);
  });

  it('every e2eCliEnv call site passes the scenario provider', () => {
    const cliRunner = readFileSync(join(root, 'utils/cli-runner.ts'), 'utf-8');
    const iterStep = readFileSync(join(root, '../../scripts/iter-step.js'), 'utf-8');
    expect(cliRunner).toMatch(
      /e2eCliEnv\(options\.env, process\.env, \{\s*provider: options\.provider/,
    );
    expect(iterStep).toMatch(
      /e2eCliEnv\(\{ REAL_INFRA: 'true' \}, process\.env, \{ provider, runnerCidr \}\)/,
    );
  });

  it('e2e-env.js never synthesizes HCLOUD_TOKEN outside the hetzner branch', () => {
    const envSrc = readFileSync(join(root, 'utils/e2e-env.js'), 'utf-8');
    const assigns = envSrc.match(/env\.HCLOUD_TOKEN\s*=[^=]/g) ?? [];
    expect(assigns).toHaveLength(1);
    expect(envSrc.indexOf('env.HCLOUD_TOKEN =')).toBeGreaterThan(
      envSrc.indexOf("provider === 'hetzner'"),
    );
    expect(envSrc).toContain('delete env.HCLOUD_TOKEN');
  });
});
