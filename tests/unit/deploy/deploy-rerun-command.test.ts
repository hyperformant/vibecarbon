/**
 * The line a deploy's stalled resize says to rerun (src/deploy.js
 * deployRerunCommand; the stop is lib/iac/resize-stall.js), and the path
 * that line takes to every Pulumi up of the deploy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deployRerunCommand, SPEC } from '../../../src/deploy.js';
import { gatherDeploymentConfig } from '../../../src/lib/deploy/prompts.js';

// deploy's gates before the config gather pass; the gather stops the run.
vi.mock('../../../src/lib/project-guard.js', () => ({ assertInProjectDir: vi.fn() }));
vi.mock('../../../src/lib/secret-scan.js', () => ({ refuseIfSecretsPresent: vi.fn() }));
vi.mock('../../../src/lib/deploy/preflight.js', () => ({
  projectUpgradeProblem: vi.fn(() => null),
  assertOperatorConfig: vi.fn(),
  operatorCheckEnvs: vi.fn(() => ({})),
}));
vi.mock('../../../src/lib/project.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  findMissingRequiredEnv: vi.fn(() => []),
  findEnvDrift: vi.fn(() => []),
}));
vi.mock('../../../src/lib/deploy/prompts.js', () => ({
  promptEnvironmentName: vi.fn(async (args: { env?: string }) => args.env || 'prod'),
  gatherDeploymentConfig: vi.fn(),
}));
vi.mock('../../../src/lib/deploy/orchestrator.js', () => ({ executeDeployment: vi.fn() }));
vi.mock('../../../src/lib/deploy-logger.js', () => ({
  withDeployLog: async (_env: string, fn: () => Promise<unknown>) => {
    await fn();
    return { logPath: 'deploy.log' };
  },
}));

describe('deployRerunCommand', () => {
  it('a bare deploy is the environment alone', () => {
    expect(deployRerunCommand('prod', {})).toBe('vibecarbon deploy prod');
  });

  it('the flags the operator gave, in the order help lists them', () => {
    expect(
      deployRerunCommand('prod', {
        y: true,
        'allow-degraded': true,
        lineage: '7412345678901234567',
        restore: 'latest',
        'server-type': 'vc2-4c-8gb',
        mode: 'k8s-ha',
        'standby-region': 'ord',
        region: 'ewr',
        provider: 'vultr',
      }),
    ).toBe(
      'vibecarbon deploy prod -provider vultr -region ewr -standby-region ord -mode k8s-ha -server-type vc2-4c-8gb -restore latest -lineage 7412345678901234567 -allow-degraded -y',
    );
  });

  it('a point-in-time restore keeps its timestamp', () => {
    expect(
      deployRerunCommand('prod', { mode: 'k8s', restore: '2026-11-30T21:00:00Z', y: true }),
    ).toBe('vibecarbon deploy prod -mode k8s -restore 2026-11-30T21:00:00Z -y');
  });

  it('-full is left out: the rerun picks up where the stopped deploy left off', () => {
    expect(deployRerunCommand('prod', { full: true, y: true })).toBe('vibecarbon deploy prod -y');
  });

  it('every flag it can write is one deploy takes', () => {
    const line = deployRerunCommand('prod', {
      provider: 'p',
      region: 'r',
      'standby-region': 's',
      mode: 'k8s',
      'server-type': 't',
      restore: 'latest',
      lineage: '1',
      'allow-degraded': true,
      y: true,
    });
    const names = (SPEC as { flags: Array<{ name: string }> }).flags.map((f) => f.name);
    const flags = line.match(/ -[a-z-]+/g) ?? [];
    expect(flags).toHaveLength(9);
    for (const flag of flags) expect(names, flag).toContain(flag.trim().slice(1));
  });
});

describe('the deploy names itself to every up', () => {
  // The orchestrator half (the line reaching the compose and k8s ups) runs in
  // deploy-bundle-lifetime.test.ts, which drives the real executeDeployment.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The args main hands on once the environment is known. */
  async function argsFor(argv: string[]) {
    let seen: Record<string, unknown> | undefined;
    vi.mocked(gatherDeploymentConfig).mockImplementation(async (args) => {
      seen = args;
      throw new Error('STOP_AT_GATHER');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { run } = await import('../../../src/deploy.js');
    await expect(run(argv)).rejects.toThrow('STOP_AT_GATHER');
    return seen as Record<string, unknown>;
  }

  it('a deploy names itself as the operator gave it', async () => {
    expect((await argsFor(['prod', '-y'])).resizeStall).toEqual({
      command: 'deploy',
      rerunCommand: 'vibecarbon deploy prod -y',
    });
  });

  it('a restore says restore, and its rerun keeps -restore', async () => {
    expect((await argsFor(['prod', '-restore', 'latest', '-y'])).resizeStall).toEqual({
      command: 'restore',
      rerunCommand: 'vibecarbon deploy prod -restore latest -y',
    });
  });
});
