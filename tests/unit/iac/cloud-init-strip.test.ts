/**
 * Comment-only and blank lines are not sent to a k8s node: BaseProvider's one
 * k8s user-data render drops them from the script (stripShellComments in
 * src/lib/iac/cloud-init.js), so comments cost no user data. Hetzner refuses
 * more than 32 KiB at server create, and half of every script was comments.
 *
 * The guard is parse identity: bash must parse what is sent to the same
 * program as the script in the repo. `declare -f` prints a parsed function
 * body without its comments and with every heredoc verbatim, so equal output
 * means the stripper removed nothing bash reads and nothing a heredoc writes.
 *
 * If a render differs here, the stripper is wrong: fix the stripper, never
 * this test.
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  loadCloudInit,
  masterAddedVars,
  renderScript,
  stripShellComments,
} from '../../../src/lib/iac/cloud-init.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';

/** The program bash parses `script` to, as `declare -f` prints it. */
function parsed(script: string): string {
  const run = spawnSync('bash', ['-c', `f() {\n${script}\n}; declare -f f`], { encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

/** True when `sent` is `whole` minus whole lines that are blank or only a comment. */
function onlyCommentLinesGone(whole: string, sent: string): boolean {
  const kept = sent.split('\n');
  let next = 0;
  for (const line of whole.split('\n')) {
    if (kept[next] === line) next++;
    else if (!/^\s*(#.*)?$/.test(line)) return false;
  }
  return next === kept.length;
}

const VARS = {
  k3s_version: 'v1.37.2+k3s1',
  k3s_token: 'deadbeefcafe1234567890abcdef',
  master_ip: '10.0.1.1',
  cluster_name: 'acme-prod',
  disable_traefik: 'true',
  floating_ip: '203.0.113.10',
  project_name: 'acme',
  project_tag: 'project:acme',
};

const GETTERS = {
  master: 'getK8sMasterUserData',
  worker: 'getK8sWorkerUserData',
  db: 'getK8sDbUserData',
} as const;

const renders = Object.entries(PROVIDERS).flatMap(([id, Provider]) =>
  (Object.keys(GETTERS) as (keyof typeof GETTERS)[]).map((role) => ({ id, role, Provider })),
);

describe.each(renders)('$id $role: what the node is sent', ({ id, role, Provider }) => {
  // The script as the repo has it, rendered with the same vars: every line.
  const { master, worker } = Provider.K8S_BOOT;
  const whole = Provider.k8sUserDataForWire(
    role === 'master'
      ? renderScript(loadCloudInit(master), { ...VARS, ...masterAddedVars(id) })
      : renderScript(loadCloudInit(worker, { role }), VARS),
  );
  const sent = () => Provider[GETTERS[role]](VARS) as Promise<string>;

  it('is the same program to bash as the script with its comments', async () => {
    const program = parsed(whole);
    // A real function body, not an empty one two broken scripts would share.
    expect(program.length).toBeGreaterThan(2000);
    expect(parsed(await sent())).toBe(program);
  });

  it('lost only whole lines that are blank or a comment, and kept its shebang', async () => {
    const text = await sent();
    expect(text.split('\n')[0]).toBe('#!/bin/bash');
    expect(text.length).toBeLessThan(whole.length);
    expect(onlyCommentLinesGone(whole, text)).toBe(true);
    expect(text.endsWith('\n')).toBe(whole.endsWith('\n'));
  });

  it('passes bash -n', async () => {
    const check = spawnSync('bash', ['-n'], { input: await sent(), encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);
  });
});

describe('stripShellComments', () => {
  // Every line of a small script, with what bash does with it: reads it
  // (kept) or skips it (gone).
  const LINES: [string, 'kept' | 'gone'][] = [
    ['#!/bin/bash', 'kept'],
    ['# a comment', 'gone'],
    ['', 'gone'],
    ['set -euo pipefail', 'kept'],
    ['   # an indented comment', 'gone'],
    ['echo "a # in a string"  # a trailing comment, and its don\'t opens no quote', 'kept'],
    ['# after the trailing comment', 'gone'],
    ["python3 -c '", 'kept'],
    ['# python inside a quoted string', 'kept'],
    ['', 'kept'],
    ["print(1)'", 'kept'],
    ['echo "open', 'kept'],
    ['# still the string', 'kept'],
    ['closed"', 'kept'],
    ['cat > /tmp/f << EOF', 'kept'],
    ['# written to the file', 'kept'],
    ['', 'kept'],
    ['EOF', 'kept'],
    ["cat > /tmp/g <<-'TABBED'", 'kept'],
    ['\t# also written', 'kept'],
    ['\tTABBED', 'kept'],
    ['echo one \\', 'kept'],
    ['# the line a backslash continues', 'kept'],
    ['read -r a <<<"x"', 'kept'],
    ['# a here-string opens no heredoc', 'gone'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal shell expansion, not a template
    ['echo $# ${#a} a#b', 'kept'],
    ['# none of those began a comment', 'gone'],
    ['  ', 'gone'],
    ['echo done', 'kept'],
    ['', 'kept'],
  ];
  const script = LINES.map(([line]) => line).join('\n');
  const stripped = stripShellComments(script);

  it('drops exactly the lines bash skips, and keeps the final newline', () => {
    expect(stripped.split('\n')).toEqual(
      LINES.filter(([, fate]) => fate === 'kept').map(([line]) => line),
    );
    expect(stripped.endsWith('echo done\n')).toBe(true);
  });

  it('leaves bash the same program', () => {
    expect(parsed(stripped)).toBe(parsed(script));
  });

  it('changes nothing in a script with no such line', () => {
    expect(stripShellComments(stripped)).toBe(stripped);
  });
});
