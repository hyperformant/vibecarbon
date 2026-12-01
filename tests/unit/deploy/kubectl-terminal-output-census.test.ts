/**
 * kubectl's own lines go to the deploy log, never the terminal.
 *
 * Proof run 3 (2026-12-01) saw raw kubectl output between the CLI's own
 * lines: `deployment.apps/app patched (no change)` on every handover of the
 * primary, and in the deploy, outputs glued into one line
 * (`deployment.apps/cluster-autoscaler configureddeployment.apps/cluster-autoscaler patched`).
 *
 * The mechanism was one helper: runKubectlWithRetry wrote kubectl's stdout
 * to process.stdout after every call, and its ssh path (`on`, the master)
 * hands back output with the trailing newline trimmed, so two calls in a row
 * printed as one line. Three spawns in k3s.js bypassed it with inherited
 * stdout (the cert-manager wait, the app rollout, the Traefik rollout), which
 * also kept their lines out of the deploy log.
 *
 * Two arms:
 *   - behavioral: runKubectlWithRetry, on this machine and on the master,
 *     writes nothing of kubectl's stdout to the terminal and each output to
 *     the deploy log on its own line;
 *   - census: every call in src/ that spawns kubectl (runCommand,
 *     runCommandAsync, spawn, spawnSync, execFile, execFileSync, sshRun,
 *     sshKubectl) keeps its stdout off the terminal, or is listed below with
 *     why it shows it. Each detector is bitten by a synthetic source.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseAst } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calleeName, type AstNode as Node, walkAst } from '../../_shared/ast-walk.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const h = vi.hoisted(() => ({
  sshOut: [] as string[],
}));

const spawnMock = vi.fn();
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, spawn: (...args: unknown[]) => spawnMock(...args) };
});

// The master's kubectl over ssh: sshRun trims what it hands back, which is
// the shape that glued two outputs into one terminal line.
vi.mock('../../../src/lib/ssh.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  sshKubectl: vi.fn(async () => h.sshOut.shift() ?? ''),
}));

const { runKubectlWithRetry } = await import('../../../src/lib/deploy/k8s/k3s.js');
const { withDeployLog } = await import('../../../src/lib/deploy-logger.js');

/** runCommandAsync's silent:true child: stdout/stderr data, then close. */
function fakeChild(code: number, stdout = '', stderr = '') {
  const child = {
    stdin: { write: () => true, end: () => {} },
    stdout: {
      on(event: string, cb: (chunk: Buffer) => void) {
        if (event === 'data' && stdout) queueMicrotask(() => cb(Buffer.from(stdout)));
        return child;
      },
    },
    stderr: {
      on(event: string, cb: (chunk: Buffer) => void) {
        if (event === 'data' && stderr) queueMicrotask(() => cb(Buffer.from(stderr)));
        return child;
      },
    },
    on(event: string, cb: (...a: unknown[]) => void) {
      if (event === 'close') {
        Promise.resolve()
          .then(() => Promise.resolve())
          .then(() => cb(code));
      }
      return child;
    },
  };
  return child;
}

describe('runKubectlWithRetry: kubectl stdout reaches the deploy log, not the terminal', () => {
  let home: string;
  let terminal: string[];
  let errTerminal: string[];
  const realStdout = process.stdout.write;
  const realStderr = process.stderr.write;
  const prevHome = process.env.VIBECARBON_HOME;

  beforeEach(() => {
    spawnMock.mockReset();
    h.sshOut = [];
    home = mkdtempSync(join(tmpdir(), 'vc-kubectl-out-'));
    process.env.VIBECARBON_HOME = home;
    terminal = [];
    errTerminal = [];
    // What reaches the terminal: withDeployLog tees on top of these.
    process.stdout.write = ((chunk: unknown) => {
      terminal.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      errTerminal.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    if (prevHome === undefined) delete process.env.VIBECARBON_HOME;
    else process.env.VIBECARBON_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  const logText = () => {
    const dir = join(home, 'logs');
    return readdirSync(dir)
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('');
  };

  it("a patch's output on this machine: in the log, not on the terminal (the handover's line)", async () => {
    spawnMock.mockReturnValueOnce(fakeChild(0, 'deployment.apps/app patched (no change)\n'));
    await withDeployLog('e4', () =>
      runKubectlWithRetry(['-n', 'vibecarbon', 'patch', 'deployment', 'app'], { env: {} }),
    );
    expect(terminal.join('')).not.toContain('patched');
    expect(logText()).toContain('\ndeployment.apps/app patched (no change)\n');
  });

  it('two applies on the master: each on its own log line, neither on the terminal', async () => {
    h.sshOut = [
      'deployment.apps/cluster-autoscaler configured',
      'deployment.apps/cluster-autoscaler patched',
    ];
    const on = { ip: '203.0.113.7', sshKeyPath: '/keys/id' };
    await withDeployLog('e4', async () => {
      await runKubectlWithRetry(['apply', '-f', '-'], { on, input: 'kind: X\n' });
      await runKubectlWithRetry(['patch', 'deployment', 'cluster-autoscaler'], { on });
    });
    expect(terminal.join('')).not.toContain('cluster-autoscaler');
    expect(logText()).toContain(
      'deployment.apps/cluster-autoscaler configured\ndeployment.apps/cluster-autoscaler patched\n',
    );
  });

  it("a failure's stdout goes to the log; its stderr still reaches the terminal and the error", async () => {
    spawnMock.mockReturnValueOnce(fakeChild(1, 'deployment.apps/app half-done\n', 'error: boom\n'));
    const err = await withDeployLog('e4', () =>
      runKubectlWithRetry(['apply', '-f', 'x.yaml'], { env: {}, description: 'apply x' }),
    ).catch((e) => e);
    expect(err?.message).toMatch(/apply x failed with exit 1: error: boom/);
    expect(terminal.join('')).not.toContain('half-done');
    expect(errTerminal.join('')).toContain('error: boom');
    expect(logText()).toContain('deployment.apps/app half-done');
  });

  it('outside a deploy (configure cicd, failover) the lines go nowhere', async () => {
    spawnMock.mockReturnValueOnce(fakeChild(0, 'deployment.apps/app patched (no change)\n'));
    await runKubectlWithRetry(['patch', 'deployment', 'app'], { env: {} });
    expect(terminal).toEqual([]);
  });

  it('captureStdout still hands the caller the bytes, and logs none of them', async () => {
    spawnMock.mockReturnValueOnce(fakeChild(0, '{"spec":{}}'));
    const out = await withDeployLog('e4', () =>
      runKubectlWithRetry(['get', 'deploy', 'app', '-o', 'json'], {
        env: {},
        captureStdout: true,
      }),
    );
    expect(out.result).toBe('{"spec":{}}');
    expect(terminal.join('')).not.toContain('spec');
    expect(logText()).not.toContain('"spec"');
  });
});

// ---------------------------------------------------------------------------
// Census over src/
// ---------------------------------------------------------------------------

const SPAWNERS = new Set([
  'runCommand',
  'runCommandAsync',
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
  'sshRun',
  'sshKubectl',
]);

/**
 * Calls that show kubectl's stdout on the terminal on purpose, by file, with
 * how many and why. Anything else that does is a finding.
 */
const SHOWN_ON_PURPOSE: Record<string, { count: number; why: string }> = {
  'scale.js': {
    count: 3,
    why:
      'the pod-wait failure dump (pods, events, describe and logs of each pod not Ready), ' +
      'printed after the spinner stopped for the operator to read; scale keeps no deploy log',
  },
};

const prop = (obj: Node, name: string): Node | undefined =>
  obj?.type === 'ObjectExpression'
    ? obj.properties?.find(
        (p: Node) => p.type === 'Property' && (p.key?.name ?? p.key?.value) === name,
      )?.value
    : undefined;

const isLiteral = (n: Node, value: unknown) => n?.type === 'Literal' && n.value === value;

/** Does this call's stdout reach the terminal? Unknown shapes count as yes. */
function showsStdout(name: string, call: Node): boolean {
  const options = [...(call.arguments ?? [])]
    .reverse()
    .find((a: Node) => a.type === 'ObjectExpression');
  const silent = prop(options, 'silent');
  const stdio = prop(options, 'stdio');
  const stdioShows = (s: Node) =>
    isLiteral(s, 'inherit') ||
    (s?.type === 'ArrayExpression' &&
      !isLiteral(s.elements?.[1], 'pipe') &&
      !isLiteral(s.elements?.[1], 'ignore'));
  switch (name) {
    // command.js: piped only when silent is set; otherwise stdio, default inherit.
    case 'runCommand':
    case 'runCommandAsync':
      if (isLiteral(silent, true)) return false;
      if (silent) return true;
      return stdio ? stdioShows(stdio) : true;
    // ssh.js: silent defaults to true.
    case 'sshRun':
    case 'sshKubectl':
      return silent !== undefined && !isLiteral(silent, true);
    // node: spawn pipes by default; execFile captures.
    default:
      return stdio ? stdioShows(stdio) : false;
  }
}

/** `file:line` of every call that spawns kubectl and shows its stdout. */
function kubectlShownCalls(file: string, text: string): string[] {
  const out: string[] = [];
  walkAst(parseAst(text), (n) => {
    if (n.type !== 'CallExpression') return;
    const name = calleeName(n);
    if (!name || !SPAWNERS.has(name)) return;
    const argvText = (n.arguments ?? [])
      .filter((a: Node) => a.type !== 'ObjectExpression')
      .map((a: Node) => text.slice(a.start, a.end))
      .join(' ');
    if (name !== 'sshKubectl' && !/kubectl/i.test(argvText)) return;
    if (showsStdout(name, n)) out.push(`${file}:${text.slice(0, n.start).split('\n').length}`);
  });
  return out;
}

const SRC = join(REPO_ROOT, 'src');
const shown = sourceFiles(SRC, { exts: ['.js', '.mjs'] }).flatMap((f) =>
  kubectlShownCalls(relative(SRC, f), readFileSync(f, 'utf8')),
);

describe('census: no kubectl spawn in src/ shows its stdout on the terminal', () => {
  it('only the calls listed with a reason do', () => {
    const byFile: Record<string, number> = {};
    for (const site of shown) {
      const file = site.slice(0, site.lastIndexOf(':'));
      byFile[file] = (byFile[file] ?? 0) + 1;
    }
    expect(byFile, shown.join('\n')).toEqual(
      Object.fromEntries(Object.entries(SHOWN_ON_PURPOSE).map(([f, { count }]) => [f, count])),
    );
  });

  it('the k3s.js waits that inherited stdout pipe it now', () => {
    expect(shown.filter((s) => s.startsWith('lib/deploy/k8s/k3s.js:'))).toEqual([]);
  });

  it('positive control: the walk flags the shapes it must, and passes the quiet ones', () => {
    const src = [
      "runCommandAsync(['kubectl', 'apply'], { env });", // 1: default inherit
      "runCommandAsync(['kubectl', 'rollout'], { silent: false, ignoreError: true });", // 2
      "spawn('kubectl', args, { stdio: 'inherit', env });", // 3
      "spawn('kubectl', args, { stdio: ['ignore', 'inherit', 'pipe'] });", // 4
      "sshKubectl(ip, key, ['get', 'pods'], { silent: false });", // 5
      "runCommand(['bash', '-c', 'kubectl get pods'], { silent: verbose });", // 6: unknown
      "runCommandAsync(['kubectl', 'apply'], { silent: true });",
      "spawn('kubectl', args, { stdio: ['ignore', 'pipe', 'pipe'] });",
      "spawn('kubectl', args, { env });",
      "sshKubectl(ip, key, ['get', 'pods']);",
      "execFileSync('kubectl', ['version']);",
      "runCommandAsync(['docker', 'ps'], { env });",
    ].join('\n');
    expect(kubectlShownCalls('x.js', src)).toEqual([
      'x.js:1',
      'x.js:2',
      'x.js:3',
      'x.js:4',
      'x.js:5',
      'x.js:6',
    ]);
  });
});
