/**
 * resolveKubeconfigPath must follow the serving ROLE, not the stack NAME
 * (d4 run 7 RCA, 2026-08-28).
 *
 * Stacks are born `<env>-primary` / `<env>-standby` and keep those names for
 * life; failover swaps only the ROLE pointers (envConfig.ha.{primary,
 * standby}.stack). The health probe's ACME watchdog and the failure
 * diagnostics both key off this path — preferring the `-primary` FILE meant
 * that after a failover they inspected the DEMOTED cluster (certs all Ready,
 * nothing to repair) while the SERVING cluster's invalid order sat
 * unrepaired for the probe's whole 20-minute budget, twice (runs 5 and 7's
 * reconverge). The serving cluster is whatever stack
 * `envConfig.ha.primary.stack` names.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clusterKubeconfigs,
  resolveKubeconfigPath as resolveIn,
} from '../../../src/lib/kubeconfig.js';
import { recordedEnv } from '../../_shared/recorded-env.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/** The serving kubeconfig for `environment`, from the project made below. */
const resolveKubeconfigPath = (environment: string, envConfig?: object) =>
  resolveIn(process.cwd(), environment, envConfig);

let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  process.chdir('/');
});

function makeProject(files: string[]) {
  dir = createTempDir('vc-kcfg-');
  mkdirSync(join(dir, '.vibecarbon'), { recursive: true });
  for (const f of files) writeFileSync(join(dir, '.vibecarbon', f), 'kubeconfig');
  process.chdir(dir);
}

describe('resolveKubeconfigPath', () => {
  it('post-failover: follows ha.primary.stack to the SERVING cluster (the -standby stack)', () => {
    makeProject(['kubeconfig-d4-primary', 'kubeconfig-d4-standby']);
    const { path } = resolveKubeconfigPath('d4', {
      ha: { primary: { stack: 'd4-standby' }, standby: { stack: 'd4-primary' } },
    });
    expect(path.endsWith('kubeconfig-d4-standby')).toBe(true);
  });

  it('pre-failover: ha.primary.stack names the -primary stack — unchanged behavior', () => {
    makeProject(['kubeconfig-d4-primary', 'kubeconfig-d4-standby']);
    const { path } = resolveKubeconfigPath('d4', {
      ha: { primary: { stack: 'd4-primary' }, standby: { stack: 'd4-standby' } },
    });
    expect(path.endsWith('kubeconfig-d4-primary')).toBe(true);
  });

  it('no ha config (single k8s): resolves kubeconfig-<env>-primary then kubeconfig-<env>', () => {
    makeProject(['kubeconfig-e3']);
    const { path } = resolveKubeconfigPath('e3', {});
    expect(path.endsWith('kubeconfig-e3')).toBe(true);
  });

  it('legacy HA config without .stack falls back to the -primary file (old behavior)', () => {
    makeProject(['kubeconfig-d4-primary']);
    const { path } = resolveKubeconfigPath('d4', { ha: { primary: {} } });
    expect(path.endsWith('kubeconfig-d4-primary')).toBe(true);
  });

  it('missing everything still returns the standalone path (loud file-not-found downstream)', () => {
    makeProject([]);
    const { path } = resolveKubeconfigPath('d4', undefined);
    expect(path.endsWith('kubeconfig-d4')).toBe(true);
  });
});

describe('a k8s-ha environment is found by every reader that names the environment', () => {
  it('nothing on disk: a k8s-ha record names the role primary file, never a kubeconfig-<env> no pair has', () => {
    makeProject([]);
    const { path } = resolveKubeconfigPath(
      'prod',
      recordedEnv('k8s-ha', { ha: { primary: { stack: 'prod-standby' } } }),
    );
    expect(path.endsWith('kubeconfig-prod-standby')).toBe(true);
    expect(resolveKubeconfigPath('prod', recordedEnv('k8s')).path.endsWith('kubeconfig-prod')).toBe(
      true,
    );
  });

  it('diagnose and shell read the serving cluster kubeconfig, through the one resolver', () => {
    // shell exports the serving one; diagnose reads every cluster, the serving
    // one first, through clusterKubeconfigs, whose first is the resolver's.
    expect(readRepoFile('src/shell.js')).toContain(
      'const { path: kubeconfig } = resolveKubeconfigPath(cwd, envName, envConfig);',
    );
    expect(readRepoFile('src/diagnose.js')).toContain(
      'clusterKubeconfigs(cwd, envName, envConfig)',
    );
    for (const file of ['src/diagnose.js', 'src/shell.js']) {
      expect(readRepoFile(file), file).not.toContain('localKubeconfigPath');
    }
  });
});

/**
 * Proof run 3 (2026-12-01): on k8s-ha, diagnose read only the role primary's
 * cluster and shell named only its kubeconfig. clusterKubeconfigs names
 * both, each with the side it was born as and the role it holds now.
 */
describe('clusterKubeconfigs: every cluster of an environment, the serving one first', () => {
  const clusters = (environment: string, envConfig?: object) =>
    clusterKubeconfigs(process.cwd(), environment, envConfig).map(({ path, ...rest }) => ({
      ...rest,
      file: path.split('/').at(-1),
    }));

  it('a pair before a failover: the primary side serves', () => {
    makeProject(['kubeconfig-e4-primary', 'kubeconfig-e4-standby']);
    expect(
      clusters('e4', recordedEnv('k8s-ha', { ha: { primary: { stack: 'e4-primary' } } })),
    ).toEqual([
      { stack: 'e4-primary', side: 'primary', role: 'primary', file: 'kubeconfig-e4-primary' },
      { stack: 'e4-standby', side: 'standby', role: 'standby', file: 'kubeconfig-e4-standby' },
    ]);
  });

  it('a pair after a failover: the standby side is the role primary, and comes first', () => {
    makeProject(['kubeconfig-e4-primary', 'kubeconfig-e4-standby']);
    const record = recordedEnv('k8s-ha', {
      ha: { primary: { stack: 'e4-standby' }, standby: { stack: 'e4-primary' } },
    });
    expect(clusters('e4', record)).toEqual([
      { stack: 'e4-standby', side: 'standby', role: 'primary', file: 'kubeconfig-e4-standby' },
      { stack: 'e4-primary', side: 'primary', role: 'standby', file: 'kubeconfig-e4-primary' },
    ]);
  });

  it('a pair that recorded no stacks yet: the birth names, nothing on disk needed', () => {
    makeProject([]);
    expect(clusters('e4', recordedEnv('k8s-ha')).map((c) => c.file)).toEqual([
      'kubeconfig-e4-primary',
      'kubeconfig-e4-standby',
    ]);
  });

  it('single k8s has one cluster, with no side', () => {
    makeProject(['kubeconfig-e3']);
    expect(clusters('e3', recordedEnv('k8s'))).toEqual([
      { stack: 'e3', side: null, role: 'primary', file: 'kubeconfig-e3' },
    ]);
  });

  it("the serving cluster's kubeconfig is always resolveKubeconfigPath's", () => {
    makeProject(['kubeconfig-e4-primary', 'kubeconfig-e4-standby', 'kubeconfig-e3']);
    for (const [environment, record] of [
      ['e4', recordedEnv('k8s-ha', { ha: { primary: { stack: 'e4-standby' } } })],
      ['e4', recordedEnv('k8s-ha')],
      ['e3', recordedEnv('k8s')],
      ['e3', undefined],
    ] as const) {
      expect(clusterKubeconfigs(process.cwd(), environment, record)[0].path).toBe(
        resolveKubeconfigPath(environment, record).path,
      );
    }
  });
});

/**
 * The census: a kubeconfig file is named in one place (kubeconfig.js), and
 * every caller of localKubeconfigPath hands it a stack, never an environment
 * name that on k8s-ha has no file. A new caller lands here, to be read once.
 */
describe('kubeconfig path census', () => {
  const STACK_CALLERS: Record<string, string> = {
    'src/configure.js': "each gitopsTargets side's stack",
    'src/scale.js': "the side's clusterEnv",
    'src/destroy.js': '<env>, <env>-primary and <env>-standby, every file that may exist',
    'src/lib/deploy/orchestrator.js': 'each stack of the plan',
    'src/lib/deploy/k8s/k3s.js': "deployK3s's environment, which is the side's stack",
  };

  const listSourceFiles = () =>
    sourceFiles(join(REPO_ROOT, 'src'), { exts: ['.js'], relativeTo: REPO_ROOT });

  it('only kubeconfig.js builds a kubeconfig-<name> path', () => {
    const builders = listSourceFiles().filter((file) => /kubeconfig-\$\{/.test(readRepoFile(file)));
    expect(builders).toEqual(['src/lib/kubeconfig.js']);
  });

  it('localKubeconfigPath is called only where the name is a stack', () => {
    const callers = listSourceFiles().filter(
      (file) =>
        file !== 'src/lib/kubeconfig.js' && /localKubeconfigPath\(/.test(readRepoFile(file)),
    );
    expect(callers.sort()).toEqual(Object.keys(STACK_CALLERS).sort());
  });
});
