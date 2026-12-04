/**
 * Census: the e2e harness reaches a server over ssh one way, the CLI's.
 *
 * Every harness ssh call goes through the CLI's runner (src/lib/ssh.js
 * sshRun or sshKubectl), most of them by way of tests/e2e/utils/ssh.ts. The
 * harness used to spawn ssh itself in six places, each with its own option
 * list, a new connection per call and one attempt, so the harness and the
 * CLI disagreed about a server whose sshd had not started answering: a
 * scenario failed where the CLI's next command would have gone through
 * (vultr/k8s verify-scale, CI run 47266814350).
 *
 * A file under tests/e2e that spawns ssh, scp, sftp or rsync, or writes an
 * ssh option or a `root@` target of its own, fails here. Move the call onto
 * sshOutput or sshExecOnce (tests/e2e/utils/ssh.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles, stripComments } from '../../_shared/source-files.js';

const E2E_DIR = join(REPO_ROOT, 'tests', 'e2e');

/** A child process started on ssh or one of its siblings. */
const SPAWNS_SSH =
  /\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec|safeRun)\s*\(\s*['"`](?:ssh|scp|sftp|rsync)\b/;
/** An ssh option or target written out by hand: the runner owns those. */
const OWN_SSH_OPTIONS =
  /StrictHostKeyChecking|UserKnownHostsFile|ControlMaster|BatchMode\s*=|ConnectTimeout\s*=|['"`]root@/;

function offendingLines(text: string): string[] {
  return stripComments(text)
    .split('\n')
    .filter((line) => SPAWNS_SSH.test(line) || OWN_SSH_OPTIONS.test(line))
    .map((line) => line.trim());
}

describe('census: the e2e harness has one ssh path', () => {
  const files = sourceFiles(E2E_DIR, {
    exts: ['.ts', '.js'],
    skip: ['node_modules'],
    relativeTo: E2E_DIR,
  });

  it('no file under tests/e2e spawns ssh or carries its own ssh options', () => {
    // The census scans something: the two files that hold the shared path.
    expect(files).toEqual(expect.arrayContaining(['utils/ssh.ts', 'checks/host-restart.ts']));
    const offenders = files.flatMap((file) =>
      offendingLines(readFileSync(join(E2E_DIR, file), 'utf-8')).map((line) => `${file}: ${line}`),
    );
    expect(offenders).toEqual([]);
  });

  it('positive control: flags each shape the harness used to carry', () => {
    const was = [
      "    return execFileSync('ssh', [...e2eSshOpts(10), '-i', sshKeyPath, target, remote], {",
      "    capture('ssh', () => execFileSync('ssh', argv, execOpts(timeoutMs)));",
      "  '-o', 'ConnectTimeout=10',",
      "  '-o', 'StrictHostKeyChecking=no',",
      "const sshOpts = [...e2eSshOpts(10), '-i', sshKeyPath, 'root@' + ip];",
      "spawnSync('scp', ['-i', key, file, target]);",
    ];
    for (const line of was) expect(offendingLines(line)).toEqual([line.trim()]);
  });

  it('does not flag the shared path, a label or a comment', () => {
    const fine = [
      "const out = await sshOutput(ip, key, 'uptime', 10_000);",
      "return capture('ssh', () => res.stdout);",
      "details: { method: 'ssh', response: 'PONG' },",
      '// a single ssh callsite missing BatchMode=yes can pop a dialog',
      "import { sshRun } from '../../../src/lib/ssh.js';",
    ];
    expect(fine.flatMap(offendingLines)).toEqual([]);
  });
});
