/**
 * Census: every workflow job that pushes vibecarbon/deploy, the branch Flux
 * applies, does it with the key only a build of main can read
 * (deploy-branch-guard.js). Today that is the build workflow's
 * deploy-branch job; this holds the next one to the same line.
 *
 * A job that names the branch and runs `git push` (or any action but
 * checkout, which could push for it) is a writer. A writer must:
 * - declare the vibecarbon-deploy environment, the one place the key is;
 * - run on main only;
 * - give its GITHUB_TOKEN no `contents: write` (any writer can mint such a
 *   token from a branch of their own, so it is never the gate), and inherit
 *   no workflow default that does;
 * - read the key from VIBECARBON_DEPLOY_KEY and push over ssh to
 *   git@github.com, never to `origin` or an https url;
 * - trust only the pinned host keys: StrictHostKeyChecking=yes, its own
 *   known_hosts file, no global one, never accept-new, no ssh-keyscan;
 * - run no action but checkout beside the key.
 * And no job but one in that environment names the secret, and no workflow
 * with such a job runs on `pull_request_target` or `workflow_run`: both run
 * with main as `github.ref`, which the environment lets through, on behalf
 * of a branch main never reviewed. Nor does such a workflow call a reusable
 * workflow (a job-level `uses:`): the file it calls is not this one, can
 * name the environment itself, and with `secrets: inherit` gets the repo's
 * secrets, where the key sits on a plan with no environments.
 * A local reusable workflow is followed into its own file: it runs with its
 * caller's trigger (github.ref and github.event are the caller's), so one
 * called, however many calls deep, from a workflow on `pull_request_target` or
 * `workflow_run` is held to the same trigger rule as the caller itself.
 *
 * Read from every workflow the template ships and this repo's own. The bite
 * tests break the real job one way at a time.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  DEPLOY_BRANCH_ENVIRONMENT,
  DEPLOY_BRANCH_KEY_SECRET,
} from '../../../src/lib/deploy/k8s/deploy-branch-guard.js';
import { FLUX_DEPLOY_BRANCH } from '../../../src/lib/deploy/k8s/unrendered-placeholders.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

type Step = { uses?: string; run?: string; env?: Record<string, unknown>; with?: unknown };
type Job = {
  if?: string;
  uses?: string;
  environment?: string | { name?: string };
  permissions?: string | Record<string, string>;
  env?: Record<string, unknown>;
  steps?: Step[];
};
type Workflow = {
  on?: unknown;
  true?: unknown;
  permissions?: string | Record<string, string>;
  jobs?: Record<string, Job>;
};

/** Triggers that run as main for a change main never reviewed. */
const UNREVIEWED_TRIGGERS = ['pull_request_target', 'workflow_run'];

/** A workflow's trigger names (js-yaml reads a bare `on:` key as `true`). */
function triggers(workflow: Workflow): string[] {
  const on = workflow.on ?? workflow.true;
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  return on && typeof on === 'object' ? Object.keys(on) : [];
}

const DIRS = ['carbon/.github/workflows', '.github/workflows'];
const BUILD = 'carbon/.github/workflows/vibecarbon-build.yml';

/** Every workflow file, repo-relative. */
function workflowFiles(): string[] {
  return DIRS.flatMap((dir) =>
    readdirSync(join(REPO_ROOT, dir))
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => `${dir}/${name}`),
  );
}

const SECRET_REF = new RegExp(
  `secrets\\s*(?:\\.\\s*${DEPLOY_BRANCH_KEY_SECRET}\\b|\\[\\s*['"]${DEPLOY_BRANCH_KEY_SECRET}['"]\\s*\\])|toJSON\\(\\s*secrets\\s*\\)`,
);

/**
 * The triggers each local reusable workflow runs under besides its own
 * `workflow_call`: those of every workflow that calls it (`uses:
 * ./.github/workflows/x.yml` on a job), and of those callers' callers.
 *
 * @param {Map<string, string>} texts - repo-relative file -> workflow text
 * @returns {Map<string, string[]>} callee file -> its callers' triggers
 */
function inheritedTriggers(texts: Map<string, string>): Map<string, string[]> {
  const calls: Array<[string, string]> = [];
  for (const [file, text] of texts) {
    const root = file.startsWith('carbon/') ? 'carbon/' : '';
    const workflow = loadYaml(text) as Workflow;
    for (const job of Object.values(workflow.jobs ?? {})) {
      const m = /^\.\/(\.github\/workflows\/[^@\s]+\.ya?ml)$/.exec(String(job.uses ?? ''));
      if (m && texts.has(`${root}${m[1]}`)) calls.push([file, `${root}${m[1]}`]);
    }
  }
  const effective = new Map<string, Set<string>>();
  for (const [file, text] of texts) {
    effective.set(file, new Set(triggers(loadYaml(text) as Workflow)));
  }
  // Until nothing grows: a callee takes its callers' triggers, a chain deep.
  for (let grew = true; grew; ) {
    grew = false;
    for (const [caller, callee] of calls) {
      const into = effective.get(callee) as Set<string>;
      for (const trigger of effective.get(caller) ?? []) {
        if (!into.has(trigger)) {
          into.add(trigger);
          grew = true;
        }
      }
    }
  }
  return new Map(
    [...effective].map(([file, set]) => {
      const own = new Set(triggers(loadYaml(texts.get(file) as string) as Workflow));
      return [file, [...set].filter((t) => !own.has(t))];
    }),
  );
}

/**
 * The writers in one workflow's text, and what each does wrong.
 *
 * @param extraTriggers - triggers it runs under through a caller (inheritedTriggers)
 */
function census(text: string, file: string, extraTriggers: string[] = []) {
  const workflow = loadYaml(text) as Workflow;
  const writers: string[] = [];
  const problems: string[] = [];
  const inEnv = (job: Job) =>
    (typeof job.environment === 'string' ? job.environment : job.environment?.name) ===
    DEPLOY_BRANCH_ENVIRONMENT;
  const reachesKey = Object.values(workflow.jobs ?? {}).some(
    (job) => inEnv(job) || SECRET_REF.test(JSON.stringify(job)),
  );
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    if (reachesKey && typeof job.uses === 'string') {
      problems.push(`${file}:${name} calls ${job.uses} beside the key`);
    }
  }
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    const where = `${file}:${name}`;
    const all = JSON.stringify(job);
    const steps = job.steps ?? [];
    const runs = steps.map((step) => String(step.run ?? '')).join('\n');
    const actions = steps.map((step) => step.uses).filter((uses): uses is string => !!uses);
    const inEnvironment = inEnv(job);
    if (SECRET_REF.test(all) && !inEnvironment) {
      problems.push(
        `${where} reads ${DEPLOY_BRANCH_KEY_SECRET} outside ${DEPLOY_BRANCH_ENVIRONMENT}`,
      );
    }
    if (inEnvironment || SECRET_REF.test(all)) {
      for (const trigger of triggers(workflow).filter((t) => UNREVIEWED_TRIGGERS.includes(t))) {
        problems.push(`${where} can reach the key from ${trigger}`);
      }
      for (const trigger of extraTriggers.filter((t) => UNREVIEWED_TRIGGERS.includes(t))) {
        problems.push(
          `${where} can reach the key from ${trigger}, through a workflow that calls it`,
        );
      }
    }
    const pushes = /\bgit\b[^\n]*\bpush\b/.test(runs);
    const otherActions = actions.filter((uses) => !/^actions\/checkout@/.test(uses));
    if (!all.includes(FLUX_DEPLOY_BRANCH) || (!pushes && otherActions.length === 0)) continue;
    writers.push(where);
    if (!inEnvironment) problems.push(`${where} has no environment: ${DEPLOY_BRANCH_ENVIRONMENT}`);
    if (!/github\.ref == 'refs\/heads\/main'/.test(String(job.if ?? ''))) {
      problems.push(`${where} does not run on main only`);
    }
    const permissions = job.permissions ?? workflow.permissions;
    const contents =
      typeof permissions === 'string' ? permissions : (permissions?.contents ?? 'unset');
    if (contents !== 'read') problems.push(`${where} token has contents: ${contents}`);
    if (!SECRET_REF.test(JSON.stringify(steps.map((step) => step.env ?? {})))) {
      problems.push(`${where} does not read ${DEPLOY_BRANCH_KEY_SECRET}`);
    }
    for (const line of runs.split('\n').filter((l) => /\bgit\b[^\n]*\bpush\b/.test(l))) {
      if (!/"git@github\.com:\$REPOSITORY\.git"/.test(line) || /\borigin\b|https:\/\//.test(line)) {
        problems.push(`${where} pushes other than over ssh to github.com: ${line.trim()}`);
      }
    }
    const ssh = /GIT_SSH_COMMAND="([^"]*)"/.exec(runs)?.[1] ?? '';
    for (const option of [
      'StrictHostKeyChecking=yes',
      'UserKnownHostsFile=',
      'GlobalKnownHostsFile=/dev/null',
    ]) {
      if (!ssh.includes(option)) problems.push(`${where} ssh lacks ${option}`);
    }
    if (/accept-new|StrictHostKeyChecking=no|ssh-keyscan/.test(runs)) {
      problems.push(`${where} trusts a host key it was not given`);
    }
    if (otherActions.length > 0) {
      problems.push(`${where} runs ${otherActions.join(', ')} beside the key`);
    }
  }
  return { writers, problems };
}

describe('census: who pushes vibecarbon/deploy', () => {
  it('every writer in every workflow uses the main-only key over pinned ssh', () => {
    const writers: string[] = [];
    const problems: string[] = [];
    const texts = new Map(workflowFiles().map((file) => [file, readRepoFile(file)]));
    const inherited = inheritedTriggers(texts);
    for (const [file, text] of texts) {
      const found = census(text, file, inherited.get(file));
      writers.push(...found.writers);
      problems.push(...found.problems);
    }
    expect(problems).toEqual([]);
    // Not stale: the one writer today is found, so the census reads something.
    expect(writers).toEqual([`${BUILD}:deploy-branch`]);
  });
});

describe('census bite: each way the job could go wrong is caught', () => {
  const text = readRepoFile(BUILD);
  const where = `${BUILD}:deploy-branch`;
  const bite = (mutated: string) => {
    expect(mutated).not.toBe(text);
    return census(mutated, BUILD).problems;
  };

  it('no environment', () => {
    expect(bite(text.replace(`    environment: ${DEPLOY_BRANCH_ENVIRONMENT}\n`, ''))).toEqual(
      expect.arrayContaining([
        `${where} has no environment: ${DEPLOY_BRANCH_ENVIRONMENT}`,
        `${where} reads ${DEPLOY_BRANCH_KEY_SECRET} outside ${DEPLOY_BRANCH_ENVIRONMENT}`,
      ]),
    );
  });

  it('a token that writes, on the job or inherited', () => {
    const job = text.slice(text.indexOf('\n  deploy-branch:\n'));
    const writes = job.replace(
      '    permissions:\n      contents: read\n',
      '    permissions:\n      contents: write\n',
    );
    expect(bite(text.replace(job, writes))).toContain(`${where} token has contents: write`);
    const inherits = job.replace('    permissions:\n      contents: read\n', '');
    expect(
      bite(
        text
          .replace(job, inherits)
          .replace('\npermissions:\n  contents: read\n', '\npermissions: write-all\n'),
      ),
    ).toContain(`${where} token has contents: write-all`);
  });

  it('a push to origin, with the run token', () => {
    expect(bite(text.replace('"git@github.com:$REPOSITORY.git"', 'origin'))).toEqual([
      expect.stringMatching(
        new RegExp(`^${where} pushes other than over ssh to github.com: if ! git push .* origin`),
      ),
    ]);
  });

  it('a host key learned on the way', () => {
    expect(
      bite(text.replace('StrictHostKeyChecking=yes', 'StrictHostKeyChecking=accept-new')),
    ).toEqual([
      `${where} ssh lacks StrictHostKeyChecking=yes`,
      `${where} trusts a host key it was not given`,
    ]);
    expect(bite(text.replace(' -o GlobalKnownHostsFile=/dev/null', ''))).toEqual([
      `${where} ssh lacks GlobalKnownHostsFile=/dev/null`,
    ]);
  });

  it('no key read', () => {
    expect(bite(text.replace(/^ {10}DEPLOY_KEY: .*\n/m, ''))).toEqual([
      `${where} does not read ${DEPLOY_BRANCH_KEY_SECRET}`,
    ]);
  });

  it('another action beside the key', () => {
    expect(
      bite(
        text.replace(
          '      - name: Pin the app image and move vibecarbon/deploy\n',
          '      - uses: some/action@v1\n      - name: Pin the app image and move vibecarbon/deploy\n',
        ),
      ),
    ).toEqual([`${where} runs some/action@v1 beside the key`]);
  });

  it('a trigger that runs as main for an unreviewed branch', () => {
    for (const trigger of UNREVIEWED_TRIGGERS) {
      const on = `on:\n  ${trigger}:\n`;
      expect(bite(text.replace(/^on:\n/m, on))).toEqual([
        `${where} can reach the key from ${trigger}`,
      ]);
    }
    // The census reads the real triggers: push and workflow_dispatch.
    expect(triggers(loadYaml(text) as Workflow)).toEqual(['push', 'workflow_dispatch']);
  });

  it('a reusable workflow called beside the key', () => {
    const call = [
      '  helper:',
      '    uses: ./.github/workflows/helper.yml',
      '    secrets: inherit',
      '',
    ].join('\n');
    expect(bite(`${text.trimEnd()}\n\n${call}`)).toEqual([
      `${BUILD}:helper calls ./.github/workflows/helper.yml beside the key`,
    ]);
    // A workflow that cannot reach the key may call one.
    const other = ['jobs:', '  helper:', '    uses: ./.github/workflows/helper.yml', ''].join('\n');
    expect(census(other, 'other.yml').problems).toEqual([]);
  });

  it('a reusable workflow that names the environment, called from an unreviewed trigger', () => {
    const callee = [
      'on: workflow_call',
      'jobs:',
      '  peek:',
      '    runs-on: ubuntu-latest',
      `    environment: ${DEPLOY_BRANCH_ENVIRONMENT}`,
      '    steps:',
      `      - run: echo "\${{ secrets.${DEPLOY_BRANCH_KEY_SECRET} }}" > /dev/null`,
      '',
    ].join('\n');
    const caller = (trigger: string, target: string) =>
      [`on:\n  ${trigger}:`, 'jobs:', '  go:', `    uses: ./.github/workflows/${target}`, ''].join(
        '\n',
      );
    const run = (files: Record<string, string>) => {
      const texts = new Map(Object.entries(files));
      const inherited = inheritedTriggers(texts);
      return [...texts].flatMap(([file, text]) => census(text, file, inherited.get(file)).problems);
    };
    const peek = '.github/workflows/key.yml:peek';
    // The callee's own trigger is workflow_call, which the rule never fires on.
    expect(run({ '.github/workflows/key.yml': callee })).toEqual([]);
    // A reviewed caller changes nothing.
    expect(
      run({
        '.github/workflows/key.yml': callee,
        '.github/workflows/a.yml': caller('push', 'key.yml'),
      }),
    ).toEqual([]);
    for (const trigger of UNREVIEWED_TRIGGERS) {
      expect(
        run({
          '.github/workflows/key.yml': callee,
          '.github/workflows/a.yml': caller(trigger, 'key.yml'),
        }),
      ).toEqual([`${peek} can reach the key from ${trigger}, through a workflow that calls it`]);
    }
    // However many calls deep.
    expect(
      run({
        '.github/workflows/key.yml': callee,
        '.github/workflows/mid.yml': `on: workflow_call\njobs:\n  hop:\n    uses: ./.github/workflows/key.yml\n`,
        '.github/workflows/a.yml': caller('pull_request_target', 'mid.yml'),
      }),
    ).toEqual([
      `${peek} can reach the key from pull_request_target, through a workflow that calls it`,
    ]);
  });

  it('a new job that pushes the branch with the run token, or reads the key outside the environment', () => {
    const extra = [
      '  mirror:',
      '    runs-on: ubuntu-latest',
      "    if: github.ref == 'refs/heads/main'",
      '    permissions:',
      '      contents: write',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: git push --force origin HEAD:refs/heads/vibecarbon/deploy',
      '  peek:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      `      - run: echo "\${{ secrets.${DEPLOY_BRANCH_KEY_SECRET} }}" > /dev/null`,
      '',
    ].join('\n');
    const problems = bite(`${text.trimEnd()}\n\n${extra}`);
    expect(problems).toEqual(
      expect.arrayContaining([
        `${BUILD}:mirror has no environment: ${DEPLOY_BRANCH_ENVIRONMENT}`,
        `${BUILD}:mirror token has contents: write`,
        `${BUILD}:mirror does not read ${DEPLOY_BRANCH_KEY_SECRET}`,
        `${BUILD}:peek reads ${DEPLOY_BRANCH_KEY_SECRET} outside ${DEPLOY_BRANCH_ENVIRONMENT}`,
      ]),
    );
    expect(census(`${text.trimEnd()}\n\n${extra}`, BUILD).writers).toEqual([
      where,
      `${BUILD}:mirror`,
    ]);
  });
});
