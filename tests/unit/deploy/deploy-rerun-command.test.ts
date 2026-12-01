/**
 * The line a deploy's stalled resize says to rerun (src/deploy.js
 * deployRerunCommand; the stop is lib/iac/resize-stall.js), and the path
 * that line takes to every Pulumi up of the deploy.
 */
import { describe, expect, it } from 'vitest';
import { deployRerunCommand, SPEC } from '../../../src/deploy.js';
import { readRepoFile } from '../../_shared/source-files.js';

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
  const deploy = readRepoFile('src/deploy.js');
  const orchestrator = readRepoFile('src/lib/deploy/orchestrator.js');

  it('main sets it once the environment is known, restore or not', () => {
    const asked = deploy.indexOf('args.env = await promptEnvironmentName(args);');
    const set = deploy.indexOf('args.resizeStall = {', asked);
    expect(asked).toBeGreaterThan(0);
    expect(set).toBeGreaterThan(asked);
    const block = deploy.slice(set, deploy.indexOf('};', set));
    expect(block).toContain("command: values.restore ? 'restore' : 'deploy'");
    expect(block).toContain(
      "rerunCommand: deployRerunCommand(normalizeEnvName(args.env || 'prod'), values)",
    );
  });

  it('the orchestrator carries it to the k8s options and to the compose context', () => {
    // deploymentConfig is what deployK3s gets (k8s and both k8s-ha clusters);
    // deployCtx is what the compose provision's up reads.
    for (const opener of ['const deploymentConfig = {', 'const deployCtx = {']) {
      const at = orchestrator.indexOf(opener);
      expect(at, opener).toBeGreaterThan(0);
      const body = orchestrator.slice(at, orchestrator.indexOf('\n    };', at));
      expect(body, opener).toContain('resizeStall: args.resizeStall ?? null,');
    }
  });
});
