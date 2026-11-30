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

  it('installs, typechecks, runs both hooks and builds, in the project, in that order', () => {
    const order = [
      'npm ci',
      'npm run typecheck',
      './.git/hooks/pre-commit',
      './.git/hooks/pre-push',
      'npm run build',
    ].map((cmd) => {
      const at = indexOf(cmd);
      expect(at, cmd).toBeGreaterThan(indexOf('src/cli.js" create'));
      expect(steps[at]?.['working-directory'], cmd).toBe(IN_PROJECT);
      return at;
    });
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('runs no step in carbon/ but the shipped-lockfile audit', () => {
    const inCarbon = steps.filter((s) => s['working-directory'] === 'carbon');
    expect(inCarbon.map((s) => s.run)).toEqual(['node ../scripts/audit-shipped-lockfile.mjs']);
  });
});
