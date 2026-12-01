/**
 * `vibecarbon diagnose` on a k8s-ha pair reads both clusters: the same
 * kubectl sections through each side's kubeconfig, every section labelled
 * with the cluster's stack, side and role.
 *
 * Proof run 3 (2026-12-01): diagnose on a failed-over pair read only the
 * role primary's cluster (kubeconfig-e4-standby). The standby's nodes, pods,
 * certificates and Flux, the half a failover depends on, were never looked at.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertSuccess,
  destroyRealProject,
  type ExecStubs,
  installExecStubs,
  realProject,
  runCli,
  spawnCli,
} from '../../_harness/index.js';

const PRIMARY_IP = '203.0.113.20';
const STANDBY_IP = '203.0.113.10';

const STUBS = [
  { command: 'kubectl', respond: { stdout: JSON.stringify({ items: [] }), exitCode: 0 } },
  { command: 'hcloud', respond: { stdout: '', exitCode: 0 } },
  { command: 'curl', respond: { stdout: '', exitCode: 0 } },
];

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
    stubs = installExecStubs(STUBS);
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

  // Review of #642: a side whose master is down made each of its reads
  // wait out its own timeout, a minute apiece, before the report said so.
  // The probe skips a side only when no request reaches its api server: one
  // that answers, even "not ready", is the broken cluster diagnose is for.
  describe('the api probe of each side', () => {
    const probeAnswers = (respond: { stdout?: string; stderr?: string; exitCode: number }) => {
      stubs.teardown();
      stubs = installExecStubs([
        { command: 'kubectl', matches: /kubeconfig-e4-primary get --raw \/readyz/, respond },
        ...STUBS,
      ]);
      const r = runCli('diagnose', ['e4'], {
        cwd: project,
        execStubs: stubs,
        env: { HETZNER_API_TOKEN: '' },
        timeoutMs: 60_000,
      });
      assertSuccess(r);
      return r;
    };
    const PROBE = 'get --raw /readyz --request-timeout=15s';

    it('reachable: both sides are read', () => {
      const r = probeAnswers({ stdout: 'ok', exitCode: 0 });
      expect(readsThrough(kubeconfig('e4-primary'))[0]).toBe(PROBE);
      expect(readsThrough(kubeconfig('e4-primary'))).toEqual(
        readsThrough(kubeconfig('e4-standby')),
      );
      expect(r.stdout).not.toContain('could not be reached');
    });

    it('not ready: the server answered, so its sections run', () => {
      const r = probeAnswers({
        stderr:
          'Error from server (InternalError): an error on the server ("[+]ping ok\n' +
          '[-]etcd failed: reason withheld\nreadyz check failed") has prevented the request ' +
          'from succeeding\n',
        exitCode: 1,
      });
      expect(r.stdout).not.toContain('could not be reached');
      expect(r.stdout).toContain('NODES [e4-primary: primary side, role standby]');
      expect(readsThrough(kubeconfig('e4-primary'))).toEqual(
        readsThrough(kubeconfig('e4-standby')),
      );
    });

    it("unreachable: one labelled warning in kubectl's words, how to reach it by hand, and only that side skipped", () => {
      const refused = `Unable to connect to the server: dial tcp ${STANDBY_IP}:6443: i/o timeout`;
      const r = probeAnswers({ stderr: `${refused}\n`, exitCode: 1 });
      expect(r.stdout.split('could not be reached')).toHaveLength(2);
      expect(r.stdout).toContain(
        '! e4-primary: primary side, role standby: Skipping kubectl-based sections: its api ' +
          `server could not be reached (${refused}). to reach it by hand once it answers:\n` +
          `kubectl --kubeconfig ${kubeconfig('e4-primary')} get nodes\n`,
      );
      expect(readsThrough(kubeconfig('e4-primary'))).toEqual([PROBE]);
      expect(readsThrough(kubeconfig('e4-standby')).length).toBeGreaterThan(5);
      expect(r.stdout).toContain('FLUX [e4-standby: standby side, role primary]');
      expect(r.stdout).not.toContain('NODES [e4-primary');
    });
  });

  // Review of #642: the report was written once, at the end, so a run
  // stopped part way kept nothing; and the k8s reads are synchronous, so a
  // Ctrl-C stopped only the read in flight and the run went on.
  it('a Ctrl-C stops the run where it is, and the report file keeps what it had collected', async () => {
    const started = join(project, 'flux-read-started');
    // The serving side's first Flux read hangs until the Ctrl-C.
    writeFileSync(
      join(stubs.binPath, 'kubectl'),
      [
        '#!/bin/sh',
        'case "$*" in',
        `  *kubeconfig-e4-standby" -n flux-system get gitrepository"*) : > '${started}'; sleep 30 ;;`,
        'esac',
        `echo '${JSON.stringify({ items: [] })}'`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const child = spawnCli('diagnose', ['e4'], {
      cwd: project,
      execStubs: stubs,
      env: { HETZNER_API_TOKEN: '' },
    });
    let stdout = '';
    child.stdout?.on('data', (chunk) => {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping is intentional.
      stdout += String(chunk).replace(/\x1b\[[0-9;]*m/g, '');
    });
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    const deadline = Date.now() + 30_000;
    while (!existsSync(started) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(existsSync(started), stdout).toBe(true);
    process.kill(-(child.pid as number), 'SIGINT');
    expect(await exited).toBe(130);

    expect(stdout).not.toContain('NODES [e4-primary');
    expect(stdout).not.toContain('Report saved');
    const file = /keeps what it has: (\S+)$/m.exec(stdout)?.[1];
    expect(file, stdout).toBeDefined();
    const text = readFileSync(file as string, 'utf-8');
    expect(text).toContain('# vibecarbon diagnose');
    expect(text).toContain('PODS [e4-standby: standby side, role primary]');
    expect(text).toContain('FLUX [e4-standby: standby side, role primary]');
    expect(text).not.toContain('NODES [e4-primary');
  }, 60_000);

  // Review of #642: with a Ctrl-C ending the run, one during the egress
  // battery left its pod (sleep 300, --restart=Never) in the cluster.
  describe('a Ctrl-C during the egress battery', () => {
    /** A kubectl that logs each call, hangs on the battery, and answers the pod's delete with `deleteExit`. */
    const kubectlThat = (log: string, started: string, deleteExit: number) =>
      writeFileSync(
        join(stubs.binPath, 'kubectl'),
        [
          '#!/bin/sh',
          `printf '%s\\n' "$*" >> '${log}'`,
          'case "$*" in',
          `  *kubeconfig-e4-standby*" exec vc-egress-"*) : > '${started}'; sleep 30 ;;`,
          deleteExit === 0
            ? '  *" delete pod vc-egress-"*) exit 0 ;;'
            : `  *" delete pod vc-egress-"*) echo 'Unable to connect to the server: dial tcp ${PRIMARY_IP}:6443: connect: connection refused' >&2; exit 1 ;;`,
          'esac',
          `echo '${JSON.stringify({ items: [] })}'`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

    const stopDuringBattery = async (deleteExit: number) => {
      const log = join(project, 'kubectl-calls.log');
      const started = join(project, 'battery-started');
      kubectlThat(log, started, deleteExit);
      const child = spawnCli('diagnose', ['e4', 'egress'], {
        cwd: project,
        execStubs: stubs,
        env: { HETZNER_API_TOKEN: '' },
      });
      let stdout = '';
      child.stdout?.on('data', (chunk) => {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping is intentional.
        stdout += String(chunk).replace(/\x1b\[[0-9;]*m/g, '');
      });
      const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
      const deadline = Date.now() + 30_000;
      while (!existsSync(started) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(existsSync(started), stdout).toBe(true);
      process.kill(-(child.pid as number), 'SIGINT');
      const code = await exited;
      const calls = readFileSync(log, 'utf-8').split('\n');
      const pod = /exec (vc-egress-[a-z0-9]+) /.exec(calls.join('\n'))?.[1];
      expect(pod, calls.join('\n')).toBeDefined();
      return { code, stdout, calls, pod: pod as string };
    };

    it('deletes the pod, briefly, before it exits 130', async () => {
      const { code, stdout, calls, pod } = await stopDuringBattery(0);
      expect(code).toBe(130);
      expect(calls).toContain(
        `--kubeconfig ${kubeconfig('e4-standby')} -n default delete pod ${pod} ` +
          '--ignore-not-found --wait=false --grace-period=1 --request-timeout=5s',
      );
      expect(stdout).toContain(`stopped: removed the egress pod ${pod} first`);
    }, 60_000);

    it('says the exact command that removes it when the delete fails', async () => {
      const { code, stdout, pod } = await stopDuringBattery(1);
      expect(code).toBe(130);
      expect(stdout).toContain(
        `stopped, but the egress pod ${pod} may still be in the cluster (Unable to connect to ` +
          `the server: dial tcp ${PRIMARY_IP}:6443: connect: connection refused). remove it with:\n` +
          `kubectl --kubeconfig ${kubeconfig('e4-standby')} -n default delete pod ${pod}\n`,
      );
    }, 60_000);
  });
});
