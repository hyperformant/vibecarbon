/**
 * test.yml's `template` job runs the template's tests the way a customer's
 * project runs them: in a project `vibecarbon create` makes from the commit,
 * outside this checkout, after its own `npm ci`, through the hooks create
 * wrote. Inside carbon/ a test that climbed above its project root found this
 * repo and passed, and in every generated project it failed: the traefik
 * access-log test refused each project's pre-push hook, so `vibecarbon
 * configure cicd`'s own push, and its build workflow, for five weeks
 * (docs/history.md, 2026-11-30). This pins the job to that shape, so it cannot
 * drift back into carbon/.
 */
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

type Step = { name?: string; run?: string; 'working-directory'?: string; uses?: string };
type Job = { defaults?: { run?: { 'working-directory'?: string } }; steps?: Step[] };

const workflow = loadYaml(readRepoFile('.github', 'workflows', 'test.yml')) as {
  jobs: Record<string, Job>;
};
const job = workflow.jobs.template;
const steps = job?.steps ?? [];
const indexOf = (needle: string) => steps.findIndex((s) => s.run?.includes(needle));
/** A workflow expression, as test.yml spells it. */
const expr = (inner: string) => `\${{ ${inner} }}`;
const IN_PROJECT = expr('env.PROJECT_DIR');

describe('test.yml template job', () => {
  it('exists and does not run inside carbon/', () => {
    expect(job).toBeDefined();
    expect(job.defaults?.run?.['working-directory']).toBeUndefined();
  });

  it('creates the project from this checkout, in the runner temp dir, outside the checkout', () => {
    const create = steps[indexOf('src/cli.js" create')];
    expect(create?.['working-directory']).toBe(expr('runner.temp'));
    expect(create?.run).toContain('"$GITHUB_WORKSPACE/src/cli.js" create');
    // npm named, so the runner's environment never picks another manager.
    expect(create?.run).toContain('-pm npm');
    expect(create?.run).toContain('PROJECT_DIR=$RUNNER_TEMP/');
    // The CLI it runs has its dependencies.
    expect(indexOf('pnpm install')).toBeGreaterThan(-1);
    expect(indexOf('pnpm install')).toBeLessThan(indexOf('src/cli.js" create'));
  });

  it('installs, typechecks, runs both hooks and the db tier, and builds, in the project, in that order', () => {
    const order = [
      'npm ci',
      'npm run typecheck',
      './.git/hooks/pre-commit',
      './.git/hooks/pre-push',
      'npm run test:db',
      'npm run build',
    ].map((cmd) => {
      const at = indexOf(cmd);
      expect(at, cmd).toBeGreaterThan(indexOf('src/cli.js" create'));
      expect(steps[at]?.['working-directory'], cmd).toBe(IN_PROJECT);
      return at;
    });
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  // The project's build workflow runs `npm test`, which is every vitest
  // project: a tier this job leaves out could break every image build with
  // nothing here red (the db tier was left out until the PR #632 review).
  it("runs every tier the project's build workflow runs", () => {
    const pkg = JSON.parse(readRepoFile('carbon', 'package.json')) as {
      scripts: Record<string, string>;
    };
    // `npm test` is all of them; if that changes, so does what must run here.
    expect(pkg.scripts.test).toBe('vitest run');
    const build = readRepoFile('carbon', '.github', 'workflows', 'vibecarbon-build.yml');
    expect(build).toMatch(/^\s*- run: npm test$/m);

    const defined = [
      ...readRepoFile('carbon', 'vitest.config.ts').matchAll(/\bname:\s*'([\w-]+)'/g),
    ].map((m) => m[1]);
    expect(defined.length).toBeGreaterThan(2);

    // The scripts the job runs: test:prepush through the pre-push hook, and
    // each `npm run <script>` step in the project.
    const scripts = ['test:prepush'];
    for (const step of steps) {
      if (step['working-directory'] !== IN_PROJECT) continue;
      for (const m of (step.run ?? '').matchAll(/npm run ([\w:-]+)/g)) scripts.push(m[1]);
    }
    const run = new Set<string>();
    const visit = (name: string) => {
      const body = pkg.scripts[name] ?? '';
      for (const m of body.matchAll(/vitest run --project ([\w-]+)/g)) run.add(m[1]);
      for (const m of body.matchAll(/npm run ([\w:-]+)/g)) visit(m[1]);
    };
    for (const name of scripts) visit(name);
    expect([...run].sort()).toEqual([...defined].sort());
  });

  it('runs no step in carbon/ but the shipped-lockfile audit', () => {
    const inCarbon = steps.filter((s) => s['working-directory'] === 'carbon');
    expect(inCarbon.map((s) => s.run)).toEqual(['node ../scripts/audit-shipped-lockfile.mjs']);
  });
});
