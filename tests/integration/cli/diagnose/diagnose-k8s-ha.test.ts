/**
 * `vibecarbon diagnose` on a k8s-ha pair reads both clusters: the same
 * kubectl sections through each side's kubeconfig, every section labelled
 * with the cluster's stack, side and role.
 *
 * Proof run 3 (2026-12-01): diagnose on a failed-over pair read only the
 * role primary's cluster (kubeconfig-e4-standby). The standby's nodes, pods,
 * certificates and Flux, the half a failover depends on, were never looked at.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertSuccess,
  destroyRealProject,
  type ExecStubs,
  installExecStubs,
  realProject,
  runCli,
} from '../../_harness/index.js';

const PRIMARY_IP = '203.0.113.20';
const STANDBY_IP = '203.0.113.10';

describe('vibecarbon diagnose on a k8s-ha pair', () => {
  let project: string;
  let stubs: ExecStubs;
  const kubeconfig = (stack: string) => join(project, '.vibecarbon', `kubeconfig-${stack}`);

  beforeEach(() => {
    project = realProject();
    const configPath = join(project, '.vibecarbon.json');
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));
    // After a failover: the standby side (e4-standby) is the role primary.
    config.environments = {
      ...config.environments,
      e4: {
        deployMode: 'kubernetes',
        provider: 'hetzner',
        region: 'hel1',
        secondaryRegion: 'nbg1',
        domain: 'e4.example.com',
        status: 'deployed',
        servers: [
          { name: 'app-e4-standby-master', ip: PRIMARY_IP, role: 'primary' },
          { name: 'app-e4-primary-master', ip: STANDBY_IP, role: 'standby' },
        ],
        ha: {
          enabled: true,
          failoverRegion: 'nbg1',
          primary: { stack: 'e4-standby', masterIp: PRIMARY_IP },
          standby: { stack: 'e4-primary', masterIp: STANDBY_IP },
        },
      },
    };
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    mkdirSync(join(project, '.vibecarbon'), { recursive: true });
    for (const stack of ['e4-primary', 'e4-standby']) {
      writeFileSync(kubeconfig(stack), 'apiVersion: v1\n', { mode: 0o600 });
    }
    stubs = installExecStubs([
      { command: 'kubectl', respond: { stdout: JSON.stringify({ items: [] }), exitCode: 0 } },
      { command: 'hcloud', respond: { stdout: '', exitCode: 0 } },
      { command: 'curl', respond: { stdout: '', exitCode: 0 } },
    ]);
  });
  afterEach(() => {
    stubs.teardown();
    destroyRealProject(project);
  });

  /** Each kubectl read through `path`, with the kubeconfig pair taken out. */
  const readsThrough = (path: string) =>
    stubs
      .callsTo('kubectl')
      .filter((c) => c.argv[0] === '--kubeconfig' && c.argv[1] === path)
      .map((c) => c.argv.slice(2).join(' '))
      // The egress probe's pod gets a fresh random name per run.
      .map((read) => read.replace(/vc-diag-[a-z0-9]+/, 'vc-diag-<random>'));

  it('runs the same kubectl sections on both clusters, each labelled with side and role', () => {
    const r = runCli('diagnose', ['e4'], {
      cwd: project,
      execStubs: stubs,
      env: { HETZNER_API_TOKEN: '' },
      timeoutMs: 60_000,
    });
    assertSuccess(r);

    const serving = readsThrough(kubeconfig('e4-standby'));
    const standby = readsThrough(kubeconfig('e4-primary'));
    expect(serving.length).toBeGreaterThan(5);
    expect(standby).toEqual(serving);
    // No kubectl read went anywhere else.
    expect(stubs.callsTo('kubectl')).toHaveLength(serving.length + standby.length);

    for (const section of ['NODES', 'PODS', 'TLS (cert-manager)', 'NETWORK', 'FLUX']) {
      expect(r.stdout).toContain(`${section} [e4-standby: standby side, role primary]`);
      expect(r.stdout).toContain(`${section} [e4-primary: primary side, role standby]`);
    }
    // The provider's own section is the account's: once, unlabelled.
    expect(r.stdout.match(/HCLOUD RESOURCES/g)).toHaveLength(1);
    // The header names both clusters, the serving one first.
    expect(r.stdout).toContain(
      `# kubeconfig: ${kubeconfig('e4-standby')} (found)  [e4-standby: standby side, role primary]`,
    );
    expect(r.stdout).toContain(
      `# kubeconfig: ${kubeconfig('e4-primary')} (found)  [e4-primary: primary side, role standby]`,
    );
    expect(r.stdout).toContain(
      `# masterIP:   ${PRIMARY_IP}  [e4-standby: standby side, role primary]`,
    );
    expect(r.stdout).toContain(
      `# masterIP:   ${STANDBY_IP}  [e4-primary: primary side, role standby]`,
    );
  });

  it("a side with no kubeconfig yet is said, labelled, and the other side's sections still run", () => {
    // A deploy that never finished the standby fetched no kubeconfig for it.
    const missing = kubeconfig('e4-primary');
    rmSync(missing);
    const r = runCli('diagnose', ['e4', 'pods'], {
      cwd: project,
      execStubs: stubs,
      env: { HETZNER_API_TOKEN: '' },
      timeoutMs: 60_000,
    });
    assertSuccess(r);
    expect(r.stdout).toContain(
      `e4-primary: primary side, role standby: Skipping kubectl-based sections: kubeconfig not found at ${missing}`,
    );
    expect(readsThrough(kubeconfig('e4-standby')).length).toBeGreaterThan(0);
    expect(readsThrough(missing)).toEqual([]);
  });
});
