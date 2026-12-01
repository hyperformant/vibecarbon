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
import { resolveKubeconfigPath as resolveIn } from '../../../src/lib/kubeconfig.js';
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
    for (const file of ['src/diagnose.js', 'src/shell.js']) {
      const src = readRepoFile(file);
      expect(src, file).toContain(
        'const { path: kubeconfig } = resolveKubeconfigPath(cwd, envName, envConfig);',
      );
      expect(src, file).not.toContain('localKubeconfigPath');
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
