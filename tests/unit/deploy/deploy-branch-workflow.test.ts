/**
 * The build workflow's deploy-branch job (carbon/.github/workflows/
 * vibecarbon-build.yml): on a green build of main it moves vibecarbon/deploy,
 * the branch Flux follows, to main's commit with the app image pinned to the
 * digest just pushed.
 *
 * Two halves. The shape: no job's GITHUB_TOKEN writes to the repo, the job
 * takes its key from the vibecarbon-deploy environment and pushes over ssh
 * trusting only GitHub's published host keys, when it runs, what it waits
 * on, and that its branch is the one the CLI and the cluster file name. The
 * ordering property, run for real: the job's own script, pulled out of the
 * workflow, against throwaway git repositories (a bare origin and a full
 * clone, as actions/checkout with fetch-depth 0 leaves it), its push going
 * through a stand-in `ssh` that records what it was handed. Whatever order
 * builds of main finish in, the branch ends on the newest one; an older
 * build finishing late never puts an older commit back, while a main reset
 * to an older commit does deploy it.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEPLOY_BRANCH_ENVIRONMENT,
  DEPLOY_BRANCH_GATE_VARIABLE,
  DEPLOY_BRANCH_KEY_SECRET,
} from '../../../src/lib/deploy/k8s/deploy-branch-guard.js';
import { FLUX_DEPLOY_BRANCH } from '../../../src/lib/deploy/k8s/unrendered-placeholders.js';
import { gitScrubbedEnv } from '../../_shared/git-env.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  shell?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = {
  environment?: string | { name: string };
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean | string };
  outputs?: Record<string, string>;
  steps?: Step[];
};
type Workflow = {
  on: { push?: { branches?: string[]; tags?: string[] } };
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, Job>;
};

const WORKFLOW = 'carbon/.github/workflows/vibecarbon-build.yml';
const workflow = loadYaml(readRepoFile(WORKFLOW)) as Workflow;
const job = workflow.jobs['deploy-branch'];
const pinStep = (job?.steps ?? []).find((s) => s.run) as Step;
/** The host keys the job pins, as the workflow writes them. */
const HOST_KEYS = String(pinStep?.env?.GITHUB_HOST_KEYS ?? '');
/** A literal GitHub expression, without tripping the template-string lint. */
const expr = (inner: string) => `$${'{{'} ${inner} }}`;

describe('the deploy-branch job: its shape', () => {
  it('runs after the image is pushed, on main only (a v* tag build never moves the branch)', () => {
    expect(workflow.on.push).toEqual({ branches: ['main'], tags: ['v*'] });
    expect(job.needs).toEqual(['build']);
    // ...and only on a repo configure cicd set up: anywhere else (compose)
    // the job is skipped, so it names no environment GitHub would create.
    expect(job.if).toBe(
      `github.ref == 'refs/heads/main' && vars.${DEPLOY_BRANCH_GATE_VARIABLE} == 'true'`,
    );
    // build waits on the tests, so the branch moves only for a green build.
    expect(workflow.jobs.build.needs).toEqual(['test']);
  });

  it('takes its key from the main-only environment, and no GITHUB_TOKEN writes to the repo', () => {
    // A GITHUB_TOKEN can't be the gate: any writer gets one with contents:
    // write from a workflow on their own branch. So none writes here.
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(job.permissions).toEqual({ contents: 'read' });
    for (const [name, other] of Object.entries(workflow.jobs)) {
      expect(other.permissions?.contents ?? 'read', name).toBe('read');
    }
    expect(job.environment).toBe(DEPLOY_BRANCH_ENVIRONMENT);
    expect(DEPLOY_BRANCH_ENVIRONMENT).toBe('vibecarbon-deploy');
    // git and nothing from the project: no action but checkout, no npm, so
    // nothing the project ships runs beside the key.
    expect(job.steps?.filter((s) => s.uses).map((s) => s.uses)).toEqual(['actions/checkout@v4']);
    expect(pinStep.run).not.toMatch(/\bnpm\b|\bnpx\b|\bnode\b/);
  });

  it('pins the digest the build job pushed, read from its outputs', () => {
    const build = workflow.jobs.build;
    expect(build.outputs?.digest).toBe(expr('steps.push.outputs.digest'));
    expect(build.steps?.find((s) => s.id === 'push')?.uses).toMatch(/^docker\/build-push-action@/);
    expect(pinStep.env).toEqual({
      BRANCH: FLUX_DEPLOY_BRANCH,
      SOURCE: expr('github.sha'),
      REPOSITORY: expr('github.repository'),
      DIGEST: expr('needs.build.outputs.digest'),
      DEPLOY_KEY: expr(`secrets.${DEPLOY_BRANCH_KEY_SECRET}`),
      GITHUB_HOST_KEYS: HOST_KEYS,
    });
    // Every value reaches the script as an env var, never spliced into it.
    expect(pinStep.run).not.toContain('${{');
    expect(pinStep.shell).toBe('bash');
  });

  it('moves one at a time, with the full history checked out for the ancestry checks', () => {
    expect(job.concurrency).toEqual({
      group: 'vibecarbon-deploy-branch',
      'cancel-in-progress': false,
    });
    // A newer push cancels an older run's test and build, never its
    // deploy-branch: a finished build always moves the branch (the source
    // check keeps the order), and a rerun waits instead of cancelling the
    // newest run.
    expect(workflow.concurrency).toBeUndefined();
    for (const name of ['test', 'build']) {
      expect(workflow.jobs[name].concurrency, name).toEqual({
        group: `${name}-${expr('github.ref')}`,
        'cancel-in-progress': expr("github.run_attempt == '1'"),
      });
    }
    expect(job.steps?.[0]).toEqual({
      uses: 'actions/checkout@v4',
      with: { 'fetch-depth': 0 },
    });
  });

  it('pushes over ssh with a lease on what it read, never to main', () => {
    expect(pinStep.run).toContain(
      'git push --quiet --force-with-lease="refs/heads/$BRANCH:$lease" "git@github.com:$REPOSITORY.git" "HEAD:refs/heads/$BRANCH"',
    );
    expect(pinStep.run?.match(/git push/g)).toHaveLength(1);
    expect(pinStep.run).not.toMatch(/refs\/heads\/main\b(?!:refs\/remotes)/);
  });

  it("trusts GitHub's published host keys and nothing else", () => {
    const ssh = /export GIT_SSH_COMMAND="([^"]*)"/.exec(String(pinStep.run))?.[1] ?? '';
    for (const option of [
      "-i '$ssh_dir/key'",
      '-o IdentitiesOnly=yes',
      '-o BatchMode=yes',
      '-o StrictHostKeyChecking=yes',
      "-o UserKnownHostsFile='$ssh_dir/known_hosts'",
      '-o GlobalKnownHostsFile=/dev/null',
    ]) {
      expect(ssh).toContain(option);
    }
    expect(pinStep.run).not.toMatch(/accept-new|StrictHostKeyChecking=no|ssh-keyscan/);
    // GitHub's fingerprints, as its docs publish them ("GitHub's SSH key
    // fingerprints"), checked 2026-12-01.
    const fingerprints = HOST_KEYS.trim()
      .split('\n')
      .map((line) => {
        const [host, type, key] = line.split(' ');
        const sha = createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64');
        return `${host} ${type} SHA256:${sha.replace(/=+$/, '')}`;
      });
    expect(fingerprints).toEqual([
      'github.com ssh-ed25519 SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU',
      'github.com ecdsa-sha2-nistp256 SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM',
      'github.com ssh-rsa SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s',
    ]);
  });
});

// The ordering property, against real git.

const DIGEST = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const IMAGE = 'ghcr.io/acme/shop.app';

const DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
spec:
  template:
    spec:
      initContainers:
        - name: migrate
          image: ghcr.io/Acme/Shop.App:main
      containers:
        - name: app
          image: "ghcr.io/acme/shop.app:main"  # the app
        - name: sidecar
          image: ghcr.io/acme/other:main
`;

type Repos = { origin: string; work: string; commits: string[] };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    env: gitScrubbedEnv({ isolateConfig: true }),
    encoding: 'utf-8',
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * A bare origin whose main has `n` commits, and a full clone of it. Each
 * commit writes `deployment` as k8s/base/app/deployment.yaml, or, with
 * `template`, the template's whole k8s/ tree as `vibecarbon create` fills it.
 */
function repos(n: number, { deployment = DEPLOYMENT, template = false } = {}): Repos {
  const root = createTempDir('vc-deploy-branch-');
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const work = join(root, 'work');
  git(root, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(root, 'init', '--quiet', '-b', 'main', seed);
  git(seed, 'config', 'user.name', 'dev');
  git(seed, 'config', 'user.email', 'dev@example.com');
  mkdirSync(join(seed, 'k8s', 'base', 'app'), { recursive: true });
  if (template) {
    cpSync(join(REPO_ROOT, 'carbon', 'k8s'), join(seed, 'k8s'), { recursive: true });
    for (const file of sourceFiles(join(seed, 'k8s'))) {
      const text = readFileSync(file, 'utf-8');
      writeFileSync(
        file,
        text.replaceAll('{{GITHUB_OWNER}}', 'Acme').replaceAll('{{PROJECT_NAME}}', 'shop.app'),
      );
    }
  }
  const commits: string[] = [];
  for (let i = 1; i <= n; i++) {
    if (!template) writeFileSync(join(seed, 'k8s', 'base', 'app', 'deployment.yaml'), deployment);
    writeFileSync(join(seed, 'app.txt'), `version ${i}\n`);
    git(seed, 'add', '-A');
    git(seed, 'commit', '--quiet', '-m', `change ${i}`);
    commits.push(git(seed, 'rev-parse', 'HEAD'));
  }
  git(seed, 'push', '--quiet', origin, 'main');
  git(root, 'clone', '--quiet', origin, work);
  return { origin, work, commits };
}

/**
 * A stand-in `ssh` for git's push: it records what it was handed (its
 * arguments, the key file's mode and bytes, the known_hosts it was pointed
 * at), then serves the push from the local origin, as GitHub would serve
 * `git@github.com:Acme/Shop.App.git`. The key is a test string, not a key.
 */
const FAKE_SSH = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$@" > "$FAKE_SSH_LOG/args"
key="" known="" prev=""
for a in "$@"; do
  if [ "$prev" = "-i" ]; then key="$a"; fi
  case "$a" in UserKnownHostsFile=*) known="\${a#UserKnownHostsFile=}" ;; esac
  prev="$a"
done
stat -c '%a' "$key" > "$FAKE_SSH_LOG/key-mode" 2>/dev/null || stat -f '%Lp' "$key" > "$FAKE_SSH_LOG/key-mode"
cp "$key" "$FAKE_SSH_LOG/key"
cp "$known" "$FAKE_SSH_LOG/known_hosts"
command="\${!#}"
if [ -n "\${FAKE_SSH_REFUSE:-}" ]; then
  # GitHub, to a deploy key a configure cicd run has since replaced.
  echo "git@github.com: Permission denied (publickey)." >&2
  exit 255
fi
if [ "$command" != "git-receive-pack 'Acme/Shop.App.git'" ]; then
  echo "fake ssh: unexpected $command" >&2
  exit 1
fi
exec git receive-pack "$FAKE_ORIGIN"
`;

/** What the stand-in ssh saw on the last push, or null when nothing was pushed. */
function sshSaw(log: string) {
  if (!readdirSync(log).includes('args')) return null;
  const read = (name: string) => readFileSync(join(log, name), 'utf-8');
  return {
    args: read('args').trimEnd().split('\n'),
    keyMode: read('key-mode').trim(),
    key: read('key'),
    knownHosts: read('known_hosts'),
  };
}

/** The key the step is handed, a test string: no real key is made or printed here. */
const TEST_KEY = 'test-deploy-key';

/**
 * The job's step, run as GitHub runs a `shell: bash` step, in the clone,
 * with `ssh` on PATH the stand-in. `key` is the secret the job gets (empty
 * when the environment has none). `refused` has GitHub turn the key down,
 * as it does a key a configure cicd run replaced mid-build.
 */
function runStep(
  work: string,
  source: string,
  digest: string,
  { key = TEST_KEY, refused = false } = {},
) {
  const root = join(work, '..');
  const script = join(root, 'step.sh');
  writeFileSync(script, String(pinStep.run));
  const bin = join(root, 'bin');
  const log = join(root, 'ssh-log');
  const runnerTemp = join(root, 'runner-temp');
  for (const dir of [bin, log, runnerTemp]) mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(log)) rmSync(join(log, name));
  writeFileSync(join(bin, 'ssh'), FAKE_SSH);
  chmodSync(join(bin, 'ssh'), 0o755);
  const base = gitScrubbedEnv({ isolateConfig: true });
  // The step sets its own; one from the operator's shell must not stand in.
  delete base.GIT_SSH_COMMAND;
  delete base.GIT_SSH;
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd: work,
    env: {
      ...base,
      PATH: `${bin}:${base.PATH ?? ''}`,
      BRANCH: FLUX_DEPLOY_BRANCH,
      SOURCE: source,
      REPOSITORY: 'Acme/Shop.App',
      DIGEST: digest,
      DEPLOY_KEY: key,
      GITHUB_HOST_KEYS: HOST_KEYS,
      RUNNER_TEMP: runnerTemp,
      FAKE_SSH_LOG: log,
      FAKE_ORIGIN: join(root, 'origin.git'),
      ...(refused && { FAKE_SSH_REFUSE: '1' }),
    },
    encoding: 'utf-8',
  });
  return {
    status: r.status,
    out: `${r.stdout}${r.stderr}`,
    ssh: sshSaw(log),
    leftInTemp: readdirSync(runnerTemp),
  };
}

/** What origin's vibecarbon/deploy holds: its parent and its trailers. */
function deployed(origin: string) {
  const ref = `refs/heads/${FLUX_DEPLOY_BRANCH}`;
  const r = spawnSync('git', ['rev-parse', '--verify', '-q', ref], {
    cwd: origin,
    env: gitScrubbedEnv({ isolateConfig: true }),
    encoding: 'utf-8',
  });
  if (r.status !== 0) return null;
  const trailer = (key: string) =>
    git(origin, 'log', '-1', `--format=%(trailers:key=${key},valueonly)`, ref).trim();
  return {
    parent: git(origin, 'rev-parse', `${ref}^`),
    source: trailer('Vibecarbon-Source'),
    image: trailer('Vibecarbon-Image'),
    deployment: git(origin, 'show', `${ref}:k8s/base/app/deployment.yaml`),
    files: git(origin, 'diff', '--name-only', `${ref}^`, ref),
  };
}

const deleteBranch = ({ origin, work }: Repos) => {
  git(origin, 'update-ref', '-d', `refs/heads/${FLUX_DEPLOY_BRANCH}`);
  git(work, 'update-ref', '-d', `refs/remotes/origin/${FLUX_DEPLOY_BRANCH}`);
};

describe('the deploy-branch job: what it does to the branch', () => {
  // Fresh repos per test: each starts with no deploy branch, whatever ran before.
  let r: Repos;
  beforeEach(() => {
    r = repos(3);
  });

  it('a first green build makes the branch: main’s commit plus one, every app image pinned', () => {
    const [, c2, c3] = r.commits;
    const { status, out } = runStep(r.work, c2, DIGEST(2));
    expect(status, out).toBe(0);
    const d = deployed(r.origin);
    expect(d?.parent).toBe(c2);
    expect(d?.source).toBe(c2);
    expect(d?.image).toBe(`${IMAGE}@${DIGEST(2)}`);
    expect(d?.files).toBe('k8s/base/app/deployment.yaml');
    // Both app lines, whatever their case or quoting, keep their indent and
    // comment; another image is left alone.
    expect(d?.deployment).toContain(`          image: ${IMAGE}@${DIGEST(2)}\n`);
    expect(d?.deployment).toContain(`          image: ${IMAGE}@${DIGEST(2)}  # the app\n`);
    expect(d?.deployment).toMatch(/^ {10}image: ghcr\.io\/acme\/other:main$/m);
    expect(d?.deployment).not.toMatch(/shop\.app:main/i);
    // Main never gets the bot commit.
    expect(git(r.origin, 'rev-parse', 'main')).toBe(c3);
  });

  it("the push goes over ssh to github.com with the job's key, trusting only the pinned host keys", () => {
    const own = repos(1);
    const { status, out, ssh, leftInTemp } = runStep(own.work, own.commits[0], DIGEST(3));
    expect(status, out).toBe(0);
    expect(deployed(own.origin)?.source).toBe(own.commits[0]);
    const args = ssh?.args ?? [];
    expect(args.at(-2)).toBe('git@github.com');
    expect(args.at(-1)).toBe("git-receive-pack 'Acme/Shop.App.git'");
    const opts = args.flatMap((arg, i) => (args[i - 1] === '-o' ? [arg] : []));
    expect(opts).toEqual(
      expect.arrayContaining([
        'IdentitiesOnly=yes',
        'BatchMode=yes',
        'StrictHostKeyChecking=yes',
        'GlobalKnownHostsFile=/dev/null',
      ]),
    );
    expect(args[args.indexOf('-i') + 1]).toMatch(/\/runner-temp\/vibecarbon-deploy\.[^/]+\/key$/);
    // The key file is the secret's, readable by the runner's user alone,
    // and it is gone once the step ends.
    expect(ssh?.keyMode).toBe('600');
    expect(ssh?.key).toBe(`${TEST_KEY}\n`);
    expect(ssh?.knownHosts.trim()).toBe(HOST_KEYS.trim());
    expect(leftInTemp).toEqual([]);
  });

  it('a key replaced mid-build: the push fails, saying why and what moves it', () => {
    const own = repos(1);
    const { status, out, leftInTemp } = runStep(own.work, own.commits[0], DIGEST(3), {
      refused: true,
    });
    expect(status).toBe(1);
    expect(out).toContain(
      `::error::github refused the push to ${FLUX_DEPLOY_BRANCH}. if vibecarbon configure cicd ` +
        'ran during this build, it replaced the deploy key this job had read, so the old one no ' +
        'longer works. the next push to main moves the branch with the new key, or rerun this job',
    );
    expect(deployed(own.origin)).toBeNull();
    expect(leftInTemp).toEqual([]);
  });

  it('an older build finishing late leaves the newer one in place', () => {
    const [c1, c2] = r.commits;
    expect(runStep(r.work, c2, DIGEST(2)).status).toBe(0);
    const { status, out } = runStep(r.work, c1, DIGEST(1));
    expect(status, out).toBe(0);
    expect(out).toContain(`already runs ${c2}, which is newer than ${c1}`);
    expect(deployed(r.origin)?.source).toBe(c2);
  });

  it('a newer build moves it, and a rerun of the same commit repins it', () => {
    const [, , c3] = r.commits;
    expect(runStep(r.work, c3, DIGEST(3)).status).toBe(0);
    expect(deployed(r.origin)).toMatchObject({ parent: c3, image: `${IMAGE}@${DIGEST(3)}` });
    expect(runStep(r.work, c3, DIGEST(4)).status).toBe(0);
    expect(deployed(r.origin)).toMatchObject({ parent: c3, image: `${IMAGE}@${DIGEST(4)}` });
  });

  it('in whatever order three builds finish, the branch ends on the newest', () => {
    const [c1, c2, c3] = r.commits;
    const orders = [
      [c1, c2, c3],
      [c1, c3, c2],
      [c2, c1, c3],
      [c2, c3, c1],
      [c3, c1, c2],
      [c3, c2, c1],
    ];
    for (const order of orders) {
      deleteBranch(r);
      for (const source of order) {
        const { status, out } = runStep(r.work, source, DIGEST(r.commits.indexOf(source) + 1));
        expect(status, out).toBe(0);
      }
      const d = deployed(r.origin);
      const label = order.map((c) => r.commits.indexOf(c) + 1).join(',');
      expect(d?.source, label).toBe(c3);
      expect(d?.parent, label).toBe(c3);
      expect(d?.image, label).toBe(`${IMAGE}@${DIGEST(3)}`);
    }
  });
});

describe('the deploy-branch job on the template’s own k8s/', () => {
  it('pins every app image line Flux applies, and nothing else', () => {
    const r = repos(1, { template: true });
    const appLines = (text: string) =>
      text.split('\n').filter((l) => /^\s*(- )?image:\s*ghcr\.io\/acme\/shop\.app\b/i.test(l));
    const before = sourceFiles(join(r.work, 'k8s')).flatMap((f) =>
      appLines(readFileSync(f, 'utf-8')),
    );
    // carbon/k8s/base/app/deployment.yaml: the app and its migrate init container.
    expect(before.length).toBeGreaterThanOrEqual(2);
    const { status, out } = runStep(r.work, r.commits[0], DIGEST(7));
    expect(status, out).toBe(0);
    const files = git(r.origin, 'diff', '--name-only', `${FLUX_DEPLOY_BRANCH}^`, FLUX_DEPLOY_BRANCH)
      .split('\n')
      .filter(Boolean);
    expect(files).toContain('k8s/base/app/deployment.yaml');
    const after = files.flatMap((f) =>
      appLines(git(r.origin, 'show', `${FLUX_DEPLOY_BRANCH}:${f}`)),
    );
    expect(after).toHaveLength(before.length);
    for (const line of after) expect(line).toMatch(new RegExp(`image: ${IMAGE}@${DIGEST(7)}$`));
    // Only image lines changed.
    const diff = git(r.origin, 'diff', '-U0', `${FLUX_DEPLOY_BRANCH}^`, FLUX_DEPLOY_BRANCH);
    for (const line of diff.split('\n').filter((l) => /^[-+] /.test(l))) {
      expect(line).toMatch(/^[-+]\s*(- )?image: /);
    }
  });
});

describe('the deploy-branch job: main reset, and what it refuses', () => {
  it('main reset to an older commit deploys it; a build of a commit no longer on main does not', () => {
    const r = repos(3);
    const [c1, , c3] = r.commits;
    expect(runStep(r.work, c3, DIGEST(3)).status).toBe(0);
    // A force-push puts main back on c1.
    git(r.origin, 'update-ref', 'refs/heads/main', c1);
    const back = runStep(r.work, c1, DIGEST(1));
    expect(back.status, back.out).toBe(0);
    expect(deployed(r.origin)).toMatchObject({ parent: c1, source: c1 });
    // A rerun of c3's build, now off main, leaves c1 deployed.
    const stale = runStep(r.work, c3, DIGEST(3));
    expect(stale.status, stale.out).toBe(0);
    expect(stale.out).toContain(`${c3} is no longer on main`);
    expect(deployed(r.origin)?.source).toBe(c1);
  });

  it('a tree with no image line for this repo makes no branch, and says why', () => {
    const r = repos(1, { deployment: DEPLOYMENT.replace(/shop\.app/gi, 'elsewhere') });
    const { status, out } = runStep(r.work, r.commits[0], DIGEST(1));
    expect(status, out).toBe(0);
    expect(out).toContain('no image line under k8s/ names ghcr.io/acme/shop.app');
    expect(deployed(r.origin)).toBeNull();
  });

  it('a branch that exists and a tree with no image line for this repo fails the build', () => {
    // A renamed or moved repository: the image lines still name the old path,
    // and a green build would leave the cluster on the last one.
    const r = repos(1);
    expect(runStep(r.work, r.commits[0], DIGEST(1)).status).toBe(0);
    const before = deployed(r.origin);
    git(r.work, 'config', 'user.name', 'dev');
    git(r.work, 'config', 'user.email', 'dev@example.com');
    git(r.work, 'checkout', '--quiet', 'main');
    writeFileSync(
      join(r.work, 'k8s', 'base', 'app', 'deployment.yaml'),
      DEPLOYMENT.replace(/shop\.app/gi, 'elsewhere'),
    );
    git(r.work, 'commit', '--quiet', '-am', 'renamed');
    git(r.work, 'push', '--quiet', 'origin', 'main');
    const renamed = git(r.work, 'rev-parse', 'HEAD');
    const { status, out } = runStep(r.work, renamed, DIGEST(2));
    expect(status, out).toBe(1);
    expect(out).toContain(
      `::error::no image line under k8s/ names ${IMAGE}, so ${FLUX_DEPLOY_BRANCH} cannot move`,
    );
    expect(deployed(r.origin)).toEqual(before);
  });

  it('no key yet and no branch: nothing is pushed, and the build stays green', () => {
    // A project before `configure cicd <env>` gave the job its key, or a
    // compose project: nothing runs the branch.
    const r = repos(1);
    const { status, out, ssh } = runStep(r.work, r.commits[0], DIGEST(1), { key: '' });
    expect(status, out).toBe(0);
    expect(out).toContain(
      `::notice::no ${DEPLOY_BRANCH_KEY_SECRET} yet, so ${FLUX_DEPLOY_BRANCH} is not made. the key comes with vibecarbon configure cicd <env>`,
    );
    expect(ssh).toBeNull();
    expect(deployed(r.origin)).toBeNull();
  });

  it('no key and a branch a cluster runs: the build fails, and the branch stays', () => {
    const r = repos(2);
    expect(runStep(r.work, r.commits[0], DIGEST(1)).status).toBe(0);
    const before = deployed(r.origin);
    const { status, out, ssh } = runStep(r.work, r.commits[1], DIGEST(2), { key: '' });
    expect(status, out).toBe(1);
    expect(out).toContain(
      `::error::this job has no ${DEPLOY_BRANCH_KEY_SECRET}, so ${FLUX_DEPLOY_BRANCH} cannot move and this build does not deploy. a new key comes with vibecarbon configure cicd <env>`,
    );
    expect(ssh).toBeNull();
    expect(deployed(r.origin)).toEqual(before);
  });

  it('no digest from the build is an error, before anything is pushed', () => {
    const r = repos(1);
    for (const digest of ['', 'sha256:abc', `${DIGEST(1)}\nrm -rf /`]) {
      const { status, out } = runStep(r.work, r.commits[0], digest);
      expect(status, JSON.stringify(digest)).toBe(1);
      expect(out).toContain('the build job reported no image digest');
    }
    expect(deployed(r.origin)).toBeNull();
  });
});
