/**
 * An HA environment `e2` gives its sides' stacks, servers and labels
 * `e2-primary` and `e2-standby`. An environment literally called `e2-primary`
 * in the same project shares them: compose-ha's destroy of `e2` sweeps the
 * `environment` labels `e2`, `e2-primary` and `e2-standby` and so takes its
 * servers, its firewall `<project>-e2-primary-firewall` is the HA primary's,
 * and findOwnServerByName matches either. So no environment name ends in
 * -primary or -standby, and deploy refuses one before anything is made.
 */
import { describe, expect, it } from 'vitest';
import { environmentForStack, environmentNameProblem } from '../../../src/lib/environment-name.js';
import { readRepoFile } from '../../_shared/source-files.js';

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
  it('main checks the environment it settles on, right after the prompt', () => {
    const deploy = readRepoFile('src/deploy.js');
    const asked = deploy.indexOf('args.env = await promptEnvironmentName(args);');
    const checked = deploy.indexOf(
      "environmentNameProblem(normalizeEnvName(args.env || 'prod'))",
      asked,
    );
    expect(asked).toBeGreaterThan(0);
    expect(checked).toBeGreaterThan(asked);
    // Nothing but the check sits between the prompt and the refusal.
    expect(deploy.slice(asked, deploy.indexOf('process.exit(1);', checked))).not.toMatch(
      /await (?!promptEnvironmentName)/,
    );
  });
});
