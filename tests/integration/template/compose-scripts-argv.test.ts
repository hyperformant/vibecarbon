import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * The generated project's compose scripts (carbon/scripts/docker-up.js,
 * docker-down.js, docker-logs.js) hand docker one argument per compose file
 * and never go through a shell. A compose file is whatever sits in the
 * project directory, so its name can hold `$(...)`, `;` or a space: each one
 * reaches docker as that one literal argument, and nothing in it runs.
 *
 * Each script runs for real in a temp project, against a `docker` on PATH
 * that records its arguments and stdin. A shell between the script and
 * docker would run the `touch` in a name and split the name with the space.
 */

const SCRIPTS = join(REPO_ROOT, 'carbon', 'scripts');

/** A compose file name a shell would run a command from. */
const SUBST = 'docker-compose.sub$(touch pwned-subst).yml';
/** One with a space, which a shell would split into two arguments. */
const SPACED = 'docker-compose.my addon.yml';
/** The service SUBST names, and so its init script's name. */
const SUBST_SERVICE = 'sub$(touch pwned-subst)';

interface DockerCall {
  argv: string[];
  stdin?: string;
}

/**
 * A temp project with the core compose file and the two hostile ones, and a
 * `docker` that appends `{argv, stdin}` to calls.jsonl. DOCKER_STUB_FAIL_UP
 * makes `up` fail, and DOCKER_STUB_LOGS is what `logs` prints on stderr.
 */
function project(files: Record<string, string> = {}) {
  const dir = createTempDir('vc-compose-argv-');
  const bin = join(dir, '.bin');
  mkdirSync(bin);
  const log = join(dir, '.bin', 'calls.jsonl');
  writeFileSync(
    join(bin, 'docker'),
    [
      `#!${process.execPath}`,
      "const { appendFileSync, readFileSync } = require('node:fs');",
      'const argv = process.argv.slice(2);',
      "const stdin = argv.includes('exec') ? readFileSync(0, 'utf-8') : undefined;",
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, stdin }) + '\\n');`,
      "if (argv.includes('logs') && process.env.DOCKER_STUB_LOGS) process.stderr.write(process.env.DOCKER_STUB_LOGS);",
      "if (argv.includes('up') && process.env.DOCKER_STUB_FAIL_UP) process.exit(1);",
    ].join('\n'),
  );
  chmodSync(join(bin, 'docker'), 0o755);
  writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
  writeFileSync(join(dir, SUBST), 'services: {}\n');
  writeFileSync(join(dir, SPACED), 'services: {}\n');
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const run = (script: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
      cwd: dir,
      encoding: 'utf-8',
      env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
      timeout: 30_000,
    });
  const calls = (): DockerCall[] =>
    existsSync(log)
      ? readFileSync(log, 'utf-8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  /** Files a shell would have created by running the `touch` in a name. */
  const pwned = () => readdirSync(dir).filter((f) => f.startsWith('pwned'));
  return { dir, run, calls, pwned };
}

/** The values of every `-f` in argv, in order. */
const composeFiles = (argv: string[]) =>
  argv.flatMap((arg, i) => (i > 0 && argv[i - 1] === '-f' ? [arg] : []));

describe('docker-up.js', () => {
  it('passes each compose file and init script path as one literal argument, running nothing', () => {
    const p = project({ [`volumes/db/${SUBST_SERVICE}-init.sh`]: 'echo init body\n' });
    const r = p.run('docker-up.js', ['--all']);
    expect(r.status, r.stderr).toBe(0);
    expect(p.pwned()).toEqual([]);

    const [core, init, full] = p.calls();
    expect(core.argv).toEqual(['compose', '-f', 'docker-compose.yml', 'up', '-d', '--wait']);
    // The init script reaches the db's bash on stdin, read by the script.
    expect(init).toEqual({
      argv: ['compose', '-f', 'docker-compose.yml', 'exec', '-T', 'db', 'bash'],
      stdin: 'echo init body\n',
    });
    expect(full.argv.slice(-2)).toEqual(['up', '-d']);
    expect(full.argv[0]).toBe('compose');
    expect(composeFiles(full.argv).sort()).toEqual(['docker-compose.yml', SPACED, SUBST].sort());
    expect(p.calls()).toHaveLength(3);
  });

  it('a failed up still reads the logs for a credentials mismatch, stderr included', () => {
    const p = project();
    const r = p.run('docker-up.js', [], {
      DOCKER_STUB_FAIL_UP: '1',
      DOCKER_STUB_LOGS: 'db-1  | FATAL:  password authentication failed for user "postgres"\n',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Database credentials mismatch detected');
    expect(p.calls().at(-1)?.argv).toEqual(['compose', 'logs', '--tail', '20', 'app', 'db']);
  });

  it('--dry-run prints a command that pastes into a shell as the same arguments', () => {
    const p = project();
    const r = p.run('docker-up.js', ['--all', '--dry-run']);
    expect(r.status, r.stderr).toBe(0);
    expect(p.calls()).toEqual([]);
    const line = r.stdout.split('\n').find((l) => l.startsWith('Phase 2 (optional, background): '));
    expect(line, r.stdout).toBeDefined();
    const printed = (line as string).slice('Phase 2 (optional, background): '.length);
    // Run what was printed, with the recording docker first on PATH.
    const sh = spawnSync('sh', ['-c', printed], {
      cwd: p.dir,
      encoding: 'utf-8',
      env: { PATH: `${join(p.dir, '.bin')}:/usr/bin:/bin` },
    });
    expect(sh.status, sh.stderr).toBe(0);
    expect(p.pwned()).toEqual([]);
    expect(composeFiles(p.calls()[0].argv).sort()).toEqual(
      ['docker-compose.yml', SPACED, SUBST].sort(),
    );
  });
});

describe('docker-down.js', () => {
  it('passes each compose file as one literal argument, running nothing', () => {
    const p = project();
    const r = p.run('docker-down.js', ['--all', '-v', '--rmi']);
    expect(r.status, r.stderr).toBe(0);
    expect(p.pwned()).toEqual([]);
    const [down] = p.calls();
    expect(down.argv.slice(-4)).toEqual(['down', '-v', '--rmi', 'local']);
    expect(composeFiles(down.argv).sort()).toEqual(['docker-compose.yml', SPACED, SUBST].sort());
  });
});

describe('docker-logs.js', () => {
  it('passes a service from the manifest and one from the command line as literal arguments', () => {
    const p = project({
      '.vibecarbon.json': JSON.stringify({ version: '1', services: { [SUBST_SERVICE]: true } }),
    });
    const r = p.run('docker-logs.js', ['app;touch pwned-arg']);
    expect(r.status, r.stderr).toBe(0);
    expect(p.pwned()).toEqual([]);
    expect(p.calls()).toEqual([
      {
        argv: [
          'compose',
          '-f',
          'docker-compose.yml',
          '-f',
          SUBST,
          'logs',
          '-f',
          'app;touch pwned-arg',
        ],
      },
    ]);
  });
});
