/**
 * Unit tests for the host-level half of the e2e failure bundle
 * (tests/e2e/utils/host-diagnostics.ts).
 *
 * Motivation: a DO k8s-ha deploy failed while the standby's pgdata swap pod
 * ran. The standby master's k3s API refused :6443 and never came back within
 * 5 minutes, and every kubectl section for that cluster said only
 * "connection refused". Why k3s died (OOM on an s-2vcpu-4gb master, a full
 * disk, a crash loop) lives on the host, reachable over ssh while the API is
 * not.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import {
  buildHostDiagnosticScript,
  buildUpdateDiagnosticScript,
  collectHostDiagnostics,
  collectUpdateDiagnostics,
  findClusterHosts,
  HOST_DIAG_SECTIONS,
  HOST_DIAG_SSH_TIMEOUT_MS,
  hostDiagnosticArgv,
  redactHostDiagnostics,
  splitHostDiagnosticOutput,
  UPDATE_DIAG_COMPOSE_SECTIONS,
  UPDATE_DIAG_SECTIONS,
  UPDATE_DIAG_SSH_TIMEOUT_MS,
} from '../../e2e/utils/host-diagnostics.js';

describe('buildHostDiagnosticScript', () => {
  const server = buildHostDiagnosticScript('k3s');
  const agent = buildHostDiagnosticScript('k3s-agent');

  it('runs the asked-for commands against the k3s unit on a server', () => {
    expect(server).toContain('systemctl status k3s --no-pager -l');
    expect(server).toContain('journalctl -u k3s --since=-30min --no-pager');
    expect(server).toContain('tail -200');
    expect(server).toContain(
      "dmesg -T 2>&1 | grep -i -E 'oom|killed process|out of memory' | tail -40",
    );
    expect(server).toContain('free -m');
    expect(server).toContain('df -h /var/lib/rancher /var/lib/kubelet /');
    expect(server).toContain('uptime');
    expect(server).toContain('ps -eo pid,rss,etime,cmd --sort=-rss');
    expect(server).toContain('head -15');
  });

  it('reads what sshd logged this boot, without its routine session lines', () => {
    // vultr/k8s verify-scale, run 47266814350: the first ssh after a resize
    // timed out in the banner exchange and the bundle could not say why.
    expect(server).toContain('@@vc-section ssh journal (this boot)');
    expect(server).toMatch(/timeout \d+ journalctl -b -u ssh\.service -u ssh\.socket --no-pager/);
    expect(server).toContain("grep -v -E 'Accepted publickey|");
    expect(agent).toContain('@@vc-section ssh journal (this boot)');
  });

  it('uses k3s-agent on an agent node', () => {
    expect(agent).toContain('systemctl status k3s-agent --no-pager -l');
    expect(agent).toContain('journalctl -u k3s-agent --since=-30min --no-pager');
    expect(agent).not.toMatch(/-u k3s /);
  });

  it('refuses a unit it does not know', () => {
    expect(() => buildHostDiagnosticScript('sshd; rm -rf /' as never)).toThrow();
  });

  it('bounds every command with timeout and marks every section', () => {
    for (const script of [server, agent]) {
      const cmds = ['systemctl', 'journalctl', 'dmesg', 'free', 'df', 'uptime', 'ps'];
      for (const c of cmds) expect(script).toMatch(new RegExp(`timeout \\d+ ${c}\\b`));
      const unit = script === server ? 'k3s' : 'k3s-agent';
      for (const s of HOST_DIAG_SECTIONS) {
        expect(script).toContain(`@@vc-section ${s.name.replace('{unit}', unit)}`);
      }
      // The script always exits 0: a failed probe is output, not an ssh error.
      expect(script.trimEnd().endsWith('true')).toBe(true);
    }
  });

  it('is one bash -c argv for sshRun (which quotes each element)', () => {
    expect(hostDiagnosticArgv('k3s')).toEqual(['bash', '-c', server]);
  });
});

describe('splitHostDiagnosticOutput', () => {
  it('splits by section marker and caps each section', () => {
    const big = 'x'.repeat(50_000);
    const out = [
      'noise before',
      '@@vc-section k3s status',
      'active (running)',
      '@@vc-section k3s journal',
      big,
      '@@vc-section top processes by RSS',
      '  PID   RSS ELAPSED CMD',
    ].join('\n');
    const sections = splitHostDiagnosticOutput(out);
    expect(sections.map(([n]) => n)).toEqual(['k3s status', 'k3s journal', 'top processes by RSS']);
    expect(sections[0][1]).toBe('active (running)');
    const journalCap = HOST_DIAG_SECTIONS.find((s) => s.name === '{unit} journal')?.maxChars ?? 0;
    expect(sections[1][1].length).toBeLessThanOrEqual(journalCap + 40);
    expect(sections[1][1]).toContain('(truncated');
  });

  it('keeps the tail of a capped section (the newest journal lines)', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line-${i}`).join('\n');
    const [[, text]] = splitHostDiagnosticOutput(`@@vc-section k3s journal\n${lines}`);
    expect(text).toContain('line-3999');
    expect(text).not.toContain('line-0\n');
  });

  it('empty output is one placeholder section', () => {
    expect(splitHostDiagnosticOutput('')).toEqual([['output', '(no output)']]);
  });
});

describe('redactHostDiagnostics', () => {
  const K3S_TOKEN = `K10${'a1'.repeat(32)}::server:${'f0'.repeat(16)}`;
  const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzeXN0ZW0ifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ';

  it('masks a k3s join token wherever it appears', () => {
    const out = redactHostDiagnostics(`k3s[812]: joining with ${K3S_TOKEN} now`);
    expect(out).not.toContain(K3S_TOKEN);
    expect(out).not.toContain('f0f0f0f0');
    expect(out).toContain('<redacted>');
  });

  it('masks --token and --agent-token flags in a process list', () => {
    const ps = `  812 900000 1:02 /usr/local/bin/k3s server --token s3cr3tvalue --agent-token=an0ther --node-ip 10.0.0.2`;
    const out = redactHostDiagnostics(ps);
    expect(out).not.toContain('s3cr3tvalue');
    expect(out).not.toContain('an0ther');
    expect(out).toContain('--node-ip 10.0.0.2');
  });

  it('masks JWTs, bootstrap tokens and key=value credentials', () => {
    const out = redactHostDiagnostics(
      [
        `Authorization: Bearer ${JWT}`,
        `serviceaccount token ${JWT}`,
        'bootstrap token abcdef.0123456789abcdef used',
        'K3S_TOKEN=plainsecret',
        'url https://user:pw@example.com/x',
      ].join('\n'),
    );
    expect(out).not.toContain(JWT);
    expect(out).not.toContain('0123456789abcdef');
    expect(out).not.toContain('plainsecret');
    expect(out).not.toContain('user:pw');
  });

  it('leaves ordinary diagnostics alone', () => {
    const text = [
      'Active: failed (Result: oom-kill) since Sun 2026-11-01 10:00:00 UTC',
      '[Sun Nov  1 10:00:00 2026] Out of memory: Killed process 812 (k3s-server)',
      'Mem:           3911        3800          20',
      '/dev/vda1        78G   12G   66G  16% /',
    ].join('\n');
    expect(redactHostDiagnostics(text)).toBe(text);
  });
});

describe('findClusterHosts', () => {
  const project = () => {
    const dir = createTempDir('hostdiag-');
    mkdirSync(join(dir, '.vibecarbon'));
    return dir;
  };
  const state = (dir: string, stackEnv: string, result: Record<string, unknown>) =>
    writeFileSync(
      join(dir, '.vibecarbon', `deploy-state-${stackEnv}.json`),
      JSON.stringify({ version: 2, steps: { 'k3s-infra': { status: 'completed', result } } }),
    );

  it('reads master and db of both HA clusters from the deploy state, mid-deploy', () => {
    const dir = project();
    state(dir, 'e3-primary', { masterIp: '1.1.1.1', dbIp: '1.1.1.2' });
    state(dir, 'e3-standby', { masterIp: '2.2.2.1', dbIp: '2.2.2.2' });
    // Another env's state is not this scenario's.
    state(dir, 'e30', { masterIp: '9.9.9.9', dbIp: '9.9.9.8' });
    expect(findClusterHosts(dir, 'e3')).toEqual([
      { label: 'e3-primary master', ip: '1.1.1.1', unit: 'k3s' },
      { label: 'e3-primary db', ip: '1.1.1.2', unit: 'k3s-agent' },
      { label: 'e3-standby master', ip: '2.2.2.1', unit: 'k3s' },
      { label: 'e3-standby db', ip: '2.2.2.2', unit: 'k3s-agent' },
    ]);
  });

  it('reads a single cluster from the deploy state', () => {
    const dir = project();
    state(dir, 'e3', { masterIp: '1.1.1.1', dbIp: '1.1.1.2' });
    expect(findClusterHosts(dir, 'e3').map((h) => h.label)).toEqual(['e3 master', 'e3 db']);
  });

  it('falls back to .vibecarbon.json, then to the kubeconfig server address', () => {
    const dir = project();
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        environments: {
          e3: { ha: { enabled: true, primary: { masterIp: '1.1.1.1', dbIp: '1.1.1.2' } } },
        },
      }),
    );
    writeFileSync(
      join(dir, '.vibecarbon', 'kubeconfig-e3-standby'),
      'apiVersion: v1\nclusters:\n- cluster:\n    server: https://2.2.2.1:6443\n  name: default\n',
    );
    expect(findClusterHosts(dir, 'e3')).toEqual([
      { label: 'primary master', ip: '1.1.1.1', unit: 'k3s' },
      { label: 'primary db', ip: '1.1.1.2', unit: 'k3s-agent' },
      { label: 'kubeconfig-e3-standby master', ip: '2.2.2.1', unit: 'k3s' },
    ]);
  });

  it('nothing on disk is no hosts, never a throw', () => {
    expect(findClusterHosts(project(), 'e3')).toEqual([]);
    expect(findClusterHosts('/nonexistent/dir', 'e3')).toEqual([]);
  });

  it('never reads an address that is not an IPv4 literal', () => {
    const dir = project();
    state(dir, 'e3', { masterIp: '1.1.1.1; reboot', dbIp: 'db.example.com' });
    expect(findClusterHosts(dir, 'e3')).toEqual([]);
  });
});

describe('collectHostDiagnostics', () => {
  const hosts = [
    { label: 'e3-standby master', ip: '2.2.2.1', unit: 'k3s' as const },
    { label: 'e3-standby db', ip: '2.2.2.2', unit: 'k3s-agent' as const },
  ];

  it('one bounded ssh per host with the scenario key, sections labelled and redacted', async () => {
    const run = vi.fn(async (ip: string) =>
      ip === '2.2.2.1'
        ? '@@vc-section k3s status\nActive: failed (Result: oom-kill)\n@@vc-section top processes by RSS\nk3s server --token hunter2'
        : '@@vc-section k3s-agent status\nActive: active (running)',
    );
    const sections = await collectHostDiagnostics({
      hosts,
      sshKeyPath: '/p/.vibecarbon/deploy_key_e3',
      run,
    });
    expect(run).toHaveBeenCalledTimes(2);
    const [ip, key, argv, opts] = run.mock.calls[0] as unknown as [
      string,
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(ip).toBe('2.2.2.1');
    expect(key).toBe('/p/.vibecarbon/deploy_key_e3');
    expect(argv).toEqual(hostDiagnosticArgv('k3s'));
    expect(opts).toMatchObject({ timeout: HOST_DIAG_SSH_TIMEOUT_MS, transportRetry: false });
    expect((run.mock.calls[1] as unknown as [string, string, string[]])[2]).toEqual(
      hostDiagnosticArgv('k3s-agent'),
    );
    expect(sections.map(([l]) => l)).toEqual([
      'host e3-standby master (2.2.2.1): k3s status',
      'host e3-standby master (2.2.2.1): top processes by RSS',
      'host e3-standby db (2.2.2.2): k3s-agent status',
    ]);
    expect(sections.map(([, t]) => t).join('\n')).not.toContain('hunter2');
  });

  it('an ssh failure is one section naming it, redacted, and the others still run', async () => {
    const run = vi.fn(async (ip: string) => {
      if (ip === '2.2.2.1') {
        throw Object.assign(new Error('Command failed: ssh ... --token leaked\nmore'), {
          stdout: 'partial K3S_TOKEN=abc',
        });
      }
      return '@@vc-section k3s-agent status\nok';
    });
    const sections = await collectHostDiagnostics({ hosts, sshKeyPath: '/k', run });
    expect(sections[0][0]).toBe('host e3-standby master (2.2.2.1)');
    expect(sections[0][1]).toMatch(/^\(ssh failed: /);
    expect(sections[0][1]).not.toContain('leaked');
    expect(sections[0][1]).not.toContain('abc');
    expect(sections[1][0]).toBe('host e3-standby db (2.2.2.2): k3s-agent status');
  });

  it('no key or no hosts is one skip section', async () => {
    const run = vi.fn();
    expect(await collectHostDiagnostics({ hosts, sshKeyPath: null, run })).toEqual([
      ['host diagnostics', '(skipped: no ssh key for this scenario)'],
    ]);
    expect(await collectHostDiagnostics({ hosts: [], sshKeyPath: '/k', run })).toEqual([
      ['host diagnostics', '(skipped: no cluster node addresses in deploy state or config)'],
    ]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('redact before truncate (a cut must never split a token past the redactor)', () => {
  const TOKEN = `K10${'a1'.repeat(32)}::server:${'f0'.repeat(16)}`;
  const journalCap = HOST_DIAG_SECTIONS.find((s) => s.name === '{unit} journal')?.maxChars ?? 0;
  const pieces = (t: string) => [
    t.slice(0, 12),
    t.slice(20, 40),
    t.slice(-24),
    'f0f0f0f0',
    'a1a1a1a1',
  ];

  it('a journal whose token straddles the cut point leaks no part of it', async () => {
    // Every offset of the token across the cut: the kept tail starts inside it.
    for (let into = 1; into < TOKEN.length; into += 7) {
      const tokenLine = `Nov 01 k3s[812]: join with ${TOKEN} ok`;
      const tokenEnd = tokenLine.indexOf(TOKEN) + TOKEN.length;
      // Filler after the token line so the cut lands `into` chars before the
      // token's end.
      const after = journalCap - (tokenLine.length - tokenEnd) - into;
      const fillerLines = Array.from(
        { length: Math.ceil(after / 20) + 1 },
        (_, i) => `l${String(i).padStart(18, '0')}`,
      ).join('\n');
      const tail = `\n${fillerLines}`.slice(0, after);
      const journal = `${'x'.repeat(100)}\n${tokenLine}${tail}`;
      const run = vi.fn(async () => `@@vc-section k3s journal\n${journal}`);
      const sections = await collectHostDiagnostics({
        hosts: [{ label: 'm', ip: '2.2.2.1', unit: 'k3s' }],
        sshKeyPath: '/k',
        run,
      });
      const text = sections.map(([, t]) => t).join('\n');
      for (const piece of pieces(TOKEN)) expect(text).not.toContain(piece);
    }
  });

  it('a capped section starts on a line boundary', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line-${i}-${'z'.repeat(i % 13)}`);
    const [[, text]] = splitHostDiagnosticOutput(`@@vc-section k3s journal\n${lines.join('\n')}`);
    const [header, first] = text.split('\n');
    expect(header).toMatch(/^\(truncated/);
    expect(lines).toContain(first);
  });

  it('the catch path redacts the whole error output before it is cut', async () => {
    const stdout = `${'y'.repeat(5000)}\njoin ${TOKEN}\n${'w'.repeat(1990)}`;
    const run = vi.fn(async () => {
      throw Object.assign(new Error(`Command failed: ssh root@2.2.2.1 ${TOKEN}`), { stdout });
    });
    const sections = await collectHostDiagnostics({
      hosts: [{ label: 'm', ip: '2.2.2.1', unit: 'k3s' }],
      sshKeyPath: '/k',
      run,
    });
    expect(sections).toHaveLength(1);
    const [, text] = sections[0];
    expect(text).toMatch(/^\(ssh failed: /);
    for (const piece of pieces(TOKEN)) expect(text).not.toContain(piece);
    expect(text.length).toBeLessThan(2600);
  });
});

describe('buildUpdateDiagnosticScript', () => {
  const SINCE_MS = Date.UTC(2026, 11, 4, 4, 50, 0) + 123;
  const k8s = buildUpdateDiagnosticScript(SINCE_MS);
  const compose = buildUpdateDiagnosticScript(SINCE_MS, 'proj-1');

  it('reads the package logs and the system journal since the step began', () => {
    expect(k8s).toContain('tail -n 200 /var/log/apt/history.log');
    expect(k8s).toContain('tail -n 600 /var/log/dpkg.log');
    // The whole journal for the window, not one unit's: no -u before the cut.
    expect(k8s).toContain('journalctl --since=@1796359800 --no-pager -o short-iso');
    // k3s's lines are kept, in their own section, on servers and agents alike.
    expect(k8s).toContain("grep -v ' k3s\\['");
    expect(k8s).toContain('journalctl -u k3s -u k3s-agent --since=@1796359800 --no-pager');
  });

  it('reads the load: the clock, the boot time and the pressure averages', () => {
    expect(k8s).toContain('date -Is');
    expect(k8s).toContain('uptime -s');
    expect(k8s).toContain('/proc/pressure/cpu /proc/pressure/io /proc/pressure/memory');
    expect(k8s).toContain('ps -eo pid,pcpu,rss,etime,cmd --sort=-pcpu');
  });

  it('adds the services and the Traefik and app logs on compose only', () => {
    expect(compose).toContain('cd /opt/proj-1 2>&1 && timeout 10 docker compose ps -a');
    expect(compose).toContain(
      'docker compose logs --no-color --timestamps --since 2026-12-04T04:50:00.123Z traefik app',
    );
    expect(k8s).not.toContain('docker compose');
    for (const s of UPDATE_DIAG_COMPOSE_SECTIONS) {
      expect(compose).toContain(`@@vc-section ${s.name}`);
      expect(k8s).not.toContain(`@@vc-section ${s.name}`);
    }
  });

  it('bounds every section: a time limit per command, a line cut and a character cap', () => {
    for (const s of [...UPDATE_DIAG_SECTIONS, ...UPDATE_DIAG_COMPOSE_SECTIONS]) {
      expect(compose).toContain(`@@vc-section ${s.name}`);
      expect(s.cmd).toMatch(/timeout \d+ /);
      expect(s.maxChars).toBeLessThanOrEqual(128_000);
    }
    for (const read of ['tail -n', 'journalctl', 'docker compose', 'ps -eo', 'uptime', 'free']) {
      const lines = compose.split('\n').filter((l) => l.includes(read));
      expect(lines.length).toBeGreaterThan(0);
    }
    // Every log read is cut to its newest lines on the server.
    for (const line of compose.split('\n').filter((l) => /journalctl|logs /.test(l))) {
      expect(line).toMatch(/\| tail -n \d+ \|\| true$/);
    }
    // The commands' own limits fit inside the one ssh call's.
    const limits = [...compose.matchAll(/timeout (\d+) /g)].map((m) => Number(m[1]));
    expect(limits.reduce((a, b) => a + b, 0) * 1000).toBeLessThan(UPDATE_DIAG_SSH_TIMEOUT_MS);
    expect(compose.trimEnd().endsWith('true')).toBe(true);
  });

  it('refuses a start time or a project name it cannot put in a command', () => {
    expect(() => buildUpdateDiagnosticScript(Number.NaN)).toThrow(/bad update start/);
    expect(() => buildUpdateDiagnosticScript(0)).toThrow(/bad update start/);
    expect(() => buildUpdateDiagnosticScript(SINCE_MS, 'p; reboot')).toThrow(/bad compose project/);
    expect(() => buildUpdateDiagnosticScript(SINCE_MS, '../etc')).toThrow(/bad compose project/);
  });
});

describe('collectUpdateDiagnostics', () => {
  const SINCE_MS = Date.UTC(2026, 11, 4, 4, 50, 0);
  const ips = ['3.3.3.1', '3.3.3.2', '3.3.3.3'];

  it('one bounded ssh per node, every node, one attempt, sections labelled and redacted', async () => {
    const run = vi.fn(
      async (_ip: string) =>
        '@@vc-section apt history (newest runs)\nCommandline: apt-get install x TOKEN=hunter2\n' +
        '@@vc-section dpkg log (newest lines)\n2026-12-04 04:51:02 configure linux-image 6.1',
    );
    const sections = await collectUpdateDiagnostics({
      ips,
      sshKeyPath: '/p/.vibecarbon/deploy_key_e3',
      sinceMs: SINCE_MS,
      run,
    });
    expect(run.mock.calls.map(([ip]) => ip)).toEqual(ips);
    for (const [, key, argv, opts] of run.mock.calls as unknown as Array<
      [string, string, string[], Record<string, unknown>]
    >) {
      expect(key).toBe('/p/.vibecarbon/deploy_key_e3');
      expect(argv).toEqual(['bash', '-c', buildUpdateDiagnosticScript(SINCE_MS)]);
      expect(opts).toEqual({ timeout: UPDATE_DIAG_SSH_TIMEOUT_MS, transportRetry: false });
    }
    expect(sections.map(([l]) => l)).toEqual(
      ips.flatMap((ip, i) => [
        `host node ${i} (${ip}): apt history (newest runs)`,
        `host node ${i} (${ip}): dpkg log (newest lines)`,
      ]),
    );
    const text = sections.map(([, t]) => t).join('\n');
    expect(text).not.toContain('hunter2');
    expect(text).toContain('configure linux-image 6.1');
  });

  it('a compose project adds the compose sections to every node', async () => {
    const run = vi.fn(async () => '@@vc-section compose services\nok');
    await collectUpdateDiagnostics({
      ips,
      sshKeyPath: '/k',
      sinceMs: SINCE_MS,
      composeProject: 'proj-1',
      run,
    });
    const argv = (run.mock.calls[0] as unknown as [string, string, string[]])[2];
    expect(argv[2]).toBe(buildUpdateDiagnosticScript(SINCE_MS, 'proj-1'));
  });

  it('caps each section at its own size, keeping the newest lines', async () => {
    const journal = Array.from(
      { length: 9000 },
      (_, i) => `2026-12-04T04:51:00+00:00 h systemd[1]: line-${i}`,
    );
    const name = 'system journal since the update started (k3s lines apart)';
    const run = vi.fn(async () => `@@vc-section ${name}\n${journal.join('\n')}`);
    const [[label, text]] = await collectUpdateDiagnostics({
      ips: ['3.3.3.1'],
      sshKeyPath: '/k',
      sinceMs: SINCE_MS,
      run,
    });
    expect(label).toBe(`host node 0 (3.3.3.1): ${name}`);
    const cap = UPDATE_DIAG_SECTIONS.find((s) => s.name === name)?.maxChars ?? 0;
    expect(cap).toBe(128_000);
    expect(text.length).toBeLessThanOrEqual(cap + 60);
    expect(text).toContain('line-8999');
    expect(text).not.toContain('line-0\n');
  });

  it('a node whose ssh fails is one section saying so, and the others still report', async () => {
    const run = vi.fn(async (ip: string) => {
      if (ip === '3.3.3.2') throw new Error('Command failed: ssh ...\nmore');
      return '@@vc-section compose services\nok';
    });
    const sections = await collectUpdateDiagnostics({
      ips,
      sshKeyPath: '/k',
      sinceMs: SINCE_MS,
      run,
    });
    expect(sections.map(([l]) => l)).toEqual([
      'host node 0 (3.3.3.1): compose services',
      'host node 1 (3.3.3.2)',
      'host node 2 (3.3.3.3): compose services',
    ]);
    expect(sections[1][1]).toMatch(/^\(ssh failed: Command failed: ssh \.\.\.\)/);
  });

  it('no key, no nodes or a bad start time is one skip section and no ssh', async () => {
    const run = vi.fn();
    expect(
      await collectUpdateDiagnostics({ ips, sshKeyPath: null, sinceMs: SINCE_MS, run }),
    ).toEqual([['update diagnostics', '(skipped: no ssh key for this scenario)']]);
    expect(
      await collectUpdateDiagnostics({ ips: [], sshKeyPath: '/k', sinceMs: SINCE_MS, run }),
    ).toEqual([['update diagnostics', '(skipped: no server addresses in the project config)']]);
    expect(
      await collectUpdateDiagnostics({ ips, sshKeyPath: '/k', sinceMs: Number.NaN, run }),
    ).toEqual([['update diagnostics', '(skipped: bad update start: NaN)']]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the failure bundle collects the update sections', () => {
  const src = readRepoFile('tests/e2e/scenarios/_run-lifecycle.ts');
  const body = src.slice(
    src.indexOf('async function captureFailureDiagnostics'),
    src.indexOf('Failure diagnostics written to'),
  );

  it('for a failed update on every mode and provider, from every node, since the step began', () => {
    // At the function's own indent: not inside the k8s-only or compose-only branches.
    const at = body.indexOf("\n  if (stepName === 'update') {\n");
    expect(at).toBeGreaterThan(-1);
    const block = body.slice(at, body.indexOf('\n  }\n', at));
    expect(block).toContain('await collectUpdateDiagnostics({');
    expect(block).toContain('ips: getServerIps(config.projectDir, config.envPrefix),');
    expect(block).toContain('sinceMs: stepStartedAtMs,');
    expect(block).toContain(
      'composeProject: isComposeTier(config.mode) ? config.projectName : undefined,',
    );
  });

  it('is handed the time the failed step began', () => {
    expect(src).toContain(
      'await captureFailureDiagnostics(config, name, tag, computeToken, Date.parse(startedAt));',
    );
  });
});
