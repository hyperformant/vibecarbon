/**
 * The unit tier never reaches a real server: a real ssh depends on DNS and
 * network (`ssh root@null` once stalled past the test timeout on a runner)
 * and writes a control socket under ~/.vibecarbon. Each unit test's PATH
 * starts at stand-in `ssh`, `scp` and `ssh-keyscan` that record and fail, and
 * a test that ran one fails, naming it. Stub sshRun/sshRunAsync instead; a
 * test needing ssh's process behaviour puts its own stand-in first on PATH
 * (compose-ssh-timeout-retry.test.ts, e2e/ssh-reachability.test.ts).
 *
 * The log path is baked into each script, so a scrubbed env still records if
 * it keeps PATH. PATH is set before each test (global-setup.ts restores env).
 * The scripts sit beside the census dir, not in it, so temp leftover checks
 * never see them.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';

const SHIMMED = ['ssh', 'scp', 'ssh-keyscan'];

// global-setup.ts runs first and points TMPDIR at <file root>/tmp.
const fileRoot = dirname(tmpdir());
if (!basename(fileRoot).startsWith('vc-test-')) {
  throw new Error(
    `no-real-ssh.ts runs after global-setup.ts, which points TMPDIR into a vc-test- root; ` +
      `TMPDIR is ${tmpdir()} here`,
  );
}
const binDir = join(fileRoot, 'no-real-ssh');
mkdirSync(binDir);
const log = join(binDir, 'calls.log');
writeFileSync(log, '');
for (const name of SHIMMED) {
  const script = join(binDir, name);
  writeFileSync(
    script,
    [
      '#!/bin/sh',
      `printf '%s %.200s\\n' '${name}' "$*" >> '${log}'`,
      `echo '${name}: a unit test never runs a real ${name} (tests/setup/no-real-ssh.ts)' >&2`,
      'exit 255',
      '',
    ].join('\n'),
  );
  chmodSync(script, 0o755);
}

beforeEach(() => {
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
});

afterEach(() => {
  const calls = readFileSync(log, 'utf8').trim();
  if (!calls) return;
  writeFileSync(log, '');
  throw new Error(
    `This test ran a real ssh command, which the unit tier never does (tests/setup/no-real-ssh.ts). ` +
      `Stub the step that runs it. Calls:\n${calls}`,
  );
});
