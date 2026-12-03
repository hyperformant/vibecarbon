/**
 * An HA environment `e2` gives its sides' stacks, servers and labels
 * `e2-primary` and `e2-standby`. An environment literally called `e2-primary`
 * in the same project shares them: compose-ha's destroy of `e2` sweeps the
 * `environment` labels `e2`, `e2-primary` and `e2-standby` and so takes its
 * servers, its firewall `<project>-e2-primary-firewall` is the HA primary's,
 * and findOwnServerByName matches either. So no environment name ends in
 * -primary or -standby, and deploy refuses one before anything is made.
 */
import * as p from '@clack/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertOperatorConfig } from '../../../src/lib/deploy/preflight.js';
import { gatherDeploymentConfig, promptEnvironmentName } from '../../../src/lib/deploy/prompts.js';
import { environmentForStack, environmentNameProblem } from '../../../src/lib/environment-name.js';

// deploy's gates before the environment prompt pass; everything after it is a
// spy that must never run.
vi.mock('../../../src/lib/project-guard.js', () => ({ assertInProjectDir: vi.fn() }));
vi.mock('../../../src/lib/secret-scan.js', () => ({ refuseIfSecretsPresent: vi.fn() }));
vi.mock('../../../src/lib/deploy/preflight.js', () => ({
  projectUpgradeProblem: vi.fn(() => null),
  assertOperatorConfig: vi.fn(),
  operatorCheckEnvs: vi.fn(() => ({})),
}));
vi.mock('../../../src/lib/project.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  findMissingRequiredEnv: vi.fn(() => []),
  findEnvDrift: vi.fn(() => []),
}));
vi.mock('../../../src/lib/deploy/prompts.js', () => ({
  promptEnvironmentName: vi.fn(),
  gatherDeploymentConfig: vi.fn(),
}));
vi.mock('../../../src/lib/deploy/orchestrator.js', () => ({ executeDeployment: vi.fn() }));
vi.mock('../../../src/lib/deploy-logger.js', () => ({
  withDeployLog: async (_env: string, fn: () => Promise<unknown>) => {
    await fn();
    return { logPath: 'deploy.log' };
  },
}));

describe('environmentNameProblem', () => {
  it.each([
    ['e2-primary', 'primary', 'e2'],
    ['prod-standby', 'standby', 'prod'],
    ['a-b-primary', 'primary', 'a-b'],
  ])('refuses %s, naming the HA environment it would collide with', (name, side, base) => {
    expect(environmentNameProblem(name)).toBe(
      `"${name}" can't name an environment: an HA environment called "${base}" names its ` +
        `${side} side "${name}", so the two would share servers and labels, and destroying one ` +
        'could delete the other. Pick a name that does not end in -primary or -standby.',
    );
  });

  it.each(['prod', 'primary', 'standby', 'primary-db', 'e2-new', 'e2-primaryx', 'staging-2'])(
    'accepts %s',
    (name) => {
      expect(environmentNameProblem(name)).toBeUndefined();
    },
  );

  it('refuses exactly the names environmentForStack would read as another environment', () => {
    for (const name of ['e2-primary', 'e2-standby', 'prod', 'e2-new']) {
      expect(environmentNameProblem(name) !== undefined).toBe(environmentForStack(name) !== name);
    }
  });
});

describe('deploy refuses such a name before anything is made', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['picked at the prompt', []],
    ['given as the argument', ['e2-primary']],
  ])(
    'main checks the environment it settles on, right after the prompt (%s)',
    async (_how, argv) => {
      vi.mocked(promptEnvironmentName).mockImplementation(async (args) => args.env || 'e2-primary');
      const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });
      const { run } = await import('../../../src/deploy.js');

      await expect(run(argv)).rejects.toThrow('exit 1');

      expect(error).toHaveBeenCalledWith(
        `${environmentNameProblem('e2-primary')} Nothing was provisioned.`,
      );
      expect(assertOperatorConfig).not.toHaveBeenCalled();
      expect(gatherDeploymentConfig).not.toHaveBeenCalled();
    },
  );
});
