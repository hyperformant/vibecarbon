/**
 * `vibecarbon diagnose`: the bounded read each cluster gets first
 * (`kubectl get --raw /readyz`, 15 s). A cluster whose api server never
 * answers is skipped with the reason, where each of its reads would have
 * waited out its own minute (review of #642). A server that answers, even
 * "not ready", is a broken cluster, which is what diagnose is for.
 *
 * The child process is faked at node's execFileSync, and the fake behaves as
 * node does: a child that hangs is stopped at the `timeout` the caller
 * passed, and the call throws with code ETIMEDOUT. So a call with no bound
 * would hang the test, and one bounded wrongly shows in the numbers asserted.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { cmd: string; args: string[]; timeout: number | undefined };
const calls: Call[] = [];
/** What a cluster's api server does with the probe, by kubeconfig path. */
const servers = new Map<string, 'silent' | 'refused' | 'not-ready' | 'ready'>();

vi.mock('node:child_process', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    execFileSync: (cmd: string, args: string[], options: { timeout?: number } = {}) => {
      calls.push({ cmd, args, timeout: options.timeout });
      const kubeconfig = args[args.indexOf('--kubeconfig') + 1];
      const isProbe = args.includes('--raw');
      if (!isProbe) return '';
      const behaviour = servers.get(kubeconfig) ?? 'ready';
      if (behaviour === 'silent') {
        // A hang, cut short by the caller's timeout like node does.
        if (options.timeout === undefined) throw new Error('the probe has no bound');
        throw Object.assign(new Error(`spawnSync kubectl ETIMEDOUT`), { code: 'ETIMEDOUT' });
      }
      if (behaviour === 'refused') {
        throw Object.assign(new Error('Command failed'), {
          status: 1,
          stderr:
            'The connection to the server 10.0.0.1:6443 was refused - did you specify the right host?',
        });
      }
      if (behaviour === 'not-ready') {
        throw Object.assign(new Error('Command failed'), {
          status: 1,
          stderr:
            'Error from server (ServiceUnavailable): the server is currently unable to handle the request',
        });
      }
      return 'ok';
    },
  };
});

import { diagnoseK8s } from '../../../src/diagnose.js';
import { createTempDir } from '../../_shared/temp-dir.js';

function stubReport() {
  const warnings: string[] = [];
  const sections: string[] = [];
  return {
    warnings,
    sections,
    section: (title: string) => sections.push(title),
    subsection: () => {},
    command: () => {},
    output: () => {},
    warn: (text: string) => warnings.push(text),
  };
}

function setup(names: string[]) {
  const dir = createTempDir('vc-diag-probe-');
  const paths = names.map((name) => {
    const path = join(dir, `kubeconfig-${name}`);
    writeFileSync(path, 'apiVersion: v1\n');
    return path;
  });
  return { dir, paths };
}

async function diagnose(paths: string[], labels: Array<string | null>, dir: string) {
  const report = stubReport();
  await diagnoseK8s({
    report,
    cmdEnv: {},
    sshKey: join(dir, 'no-such-key'),
    clusters: paths.map((kubeconfig, i) => ({
      label: labels[i],
      kubeconfig,
      controlplaneIp: null,
    })),
    Provider: { K8S_ASSETS: {} },
    providerId: 'hetzner',
    sectionsToRun: ['pods'],
  });
  return report;
}

const readsOf = (path: string) =>
  calls.filter((c) => c.args.includes(path) && !c.args.includes('--raw'));

beforeEach(() => {
  calls.length = 0;
  servers.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('diagnose: a cluster whose api server gives no answer', () => {
  it('is probed once with a 15 s bound, then skipped with the reason and a command to try later', async () => {
    const { dir, paths } = setup(['prod']);
    servers.set(paths[0], 'silent');
    const report = await diagnose(paths, [null], dir);

    const probes = calls.filter((c) => c.args.includes('--raw'));
    expect(probes).toHaveLength(1);
    expect(probes[0].cmd).toBe('kubectl');
    expect(probes[0].args).toContain('/readyz');
    expect(probes[0].args).toContain('--request-timeout=15s');
    // The process bound is a little over kubectl's own, so kubectl's message wins when it can.
    expect(probes[0].timeout).toBe(20_000);

    // Nothing else is read from it: no minute-long wait per section.
    expect(readsOf(paths[0])).toEqual([]);
    expect(report.sections).toEqual([]);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain('Skipping kubectl-based sections');
    expect(report.warnings[0]).toContain('no answer within 15s');
    expect(report.warnings[0]).toContain(`kubectl --kubeconfig ${paths[0]} get nodes`);
  });

  it('does not hold up the other cluster of a pair, and each warning names its own cluster', async () => {
    const { dir, paths } = setup(['e4-primary', 'e4-standby']);
    servers.set(paths[1], 'silent');
    const report = await diagnose(paths, ['primary', 'standby'], dir);

    expect(readsOf(paths[0]).length).toBeGreaterThan(0);
    expect(readsOf(paths[1])).toEqual([]);
    expect(report.sections.some((s) => s.endsWith('[primary]'))).toBe(true);
    expect(report.sections.some((s) => s.endsWith('[standby]'))).toBe(false);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toMatch(/^standby: Skipping kubectl-based sections/);
  });

  it("a refused connection is skipped too, with kubectl's own last line as the reason", async () => {
    const { dir, paths } = setup(['prod']);
    servers.set(paths[0], 'refused');
    const report = await diagnose(paths, [null], dir);
    expect(readsOf(paths[0])).toEqual([]);
    expect(report.warnings[0]).toContain('was refused');
  });

  it('a server that answers "not ready" is still diagnosed: that is a broken cluster', async () => {
    const { dir, paths } = setup(['prod']);
    servers.set(paths[0], 'not-ready');
    const report = await diagnose(paths, [null], dir);
    expect(readsOf(paths[0]).length).toBeGreaterThan(0);
    expect(report.warnings).toEqual([]);
  });
});
