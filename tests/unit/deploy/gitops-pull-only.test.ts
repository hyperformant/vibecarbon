/**
 * CI/CD on k8s is pull only: `configure cicd <env>` hands each cluster to Flux
 * from the operator's machine, and nothing at GitHub reaches the cluster. So
 * the template ships no deploy workflow, and the CLI copies no secret, no
 * variable and no kubeconfig into a GitHub Environment for one to read; a
 * failover has no GitHub copy to refresh, and nothing deletes at a GitHub
 * Environment.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CICD_WORKFLOW_FILES } from '../../../src/lib/ci-setup.js';
import { SHIPPED_WORKFLOWS } from '../../../src/lib/shipped-workflows.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

/**
 * Each string literal naming a GitHub Environments API path in a `gh` call
 * that deletes (DELETE within the call's reach).
 */
function environmentDeletes(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(/['"`][^'"`\n]*\/environments\b[^'"`\n]*['"`]/g)) {
    const at = m.index ?? 0;
    const call = text.slice(Math.max(0, at - 200), at + m[0].length + 200);
    if (/['"`]gh['"`]|\bgh api\b/.test(call) && /\bDELETE\b/.test(call)) hits.push(m[0]);
  }
  return hits;
}

const BUILD_WORKFLOW = '.github/workflows/vibecarbon-build.yml';
const DEPLOY_WORKFLOW = '.github/workflows/deploy.yml';

describe('nothing at GitHub reaches the cluster', () => {
  it('the template ships no deploy workflow, and configure installs only the build workflow', () => {
    expect(existsSync(join('carbon', DEPLOY_WORKFLOW))).toBe(false);
    expect(CICD_WORKFLOW_FILES).toEqual([BUILD_WORKFLOW]);
    expect(Object.keys(SHIPPED_WORKFLOWS)).toEqual([BUILD_WORKFLOW]);
  });

  it('nothing copies a secret, a variable or a kubeconfig to a GitHub Environment', async () => {
    const environments = await vi.importActual<Record<string, unknown>>(
      '../../../src/lib/github-environments.js',
    );
    for (const name of [
      'seedEnvironmentSecrets',
      'uploadKubeconfig',
      'triggerDeployWorkflow',
      'waitForLatestWorkflowRun',
      'ensureEnvironment',
    ]) {
      expect(Object.keys(environments), name).not.toContain(name);
    }
    const gitops = await vi.importActual<Record<string, unknown>>(
      '../../../src/lib/deploy/k8s/gitops-deploy.js',
    );
    for (const name of ['buildPerEnvSecrets', 'refreshGitopsTlsVars', 'gitopsTlsCertificateVars']) {
      expect(Object.keys(gitops), name).not.toContain(name);
    }
  });

  it('nothing deletes at a GitHub Environment, and destroy never reaches GitHub', () => {
    // An Environment vibecarbon did not make is the operator's own, with its
    // protection rules and secrets.
    const files = sourceFiles(join(REPO_ROOT, 'src'), {
      exts: ['.js', '.mjs'],
      relativeTo: REPO_ROOT,
    });
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((rel) =>
      environmentDeletes(readFileSync(join(REPO_ROOT, rel), 'utf8')).map((hit) => `${rel}: ${hit}`),
    );
    expect(hits).toEqual([]);
    expect(readRepoFile('src/destroy.js')).not.toMatch(/github-environments/);
  });

  it('the guard bites a gh delete at an Environments path, and spares a read', () => {
    // Source text fed to the guard as input, so its `${}` stays literal.
    const deletes = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: sample source fed to the guard
      "runCommand(['gh', 'api', `repos/${repo}/environments/${env}`, '-X', 'DELETE'], {});",
      "run('gh api --method DELETE repos/acme/app/environments/prod');",
    ];
    for (const text of deletes) expect(environmentDeletes(text), text).toHaveLength(1);
    const reads = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: sample source fed to the guard
      "run(['gh', 'api', `repos/${repo}/environments/${env}`]);",
      "run(['gh', 'secret', 'list', '--env', env]);",
    ];
    for (const text of reads) expect(environmentDeletes(text), text).toEqual([]);
  });

  it('a failover leaves GitHub alone', () => {
    expect(readRepoFile('src/failover.js')).not.toMatch(/gitops-deploy\.js|refreshGitopsTls/);
  });

  it('the renderers are modules only', () => {
    for (const rel of [
      'src/lib/deploy/renderers/render-backup-settings.mjs',
      'src/lib/deploy/renderers/render-cert-manager.mjs',
      'src/lib/deploy/renderers/render-tls-certificate.mjs',
    ]) {
      expect(readRepoFile(rel), rel).not.toContain('process.argv');
    }
    expect(existsSync('carbon/scripts/await-cert-manager-leader.sh')).toBe(false);
  });

  it('no renderer ships into a new project: only the CLI runs them, so none is in the template', () => {
    expect(
      readdirSync(join(REPO_ROOT, 'carbon/scripts')).filter((n) => n.startsWith('render-')),
    ).toEqual([]);
    const files = sourceFiles(join(REPO_ROOT, 'carbon'), { skip: ['node_modules', 'dist'] });
    for (const file of files) {
      expect(readFileSync(file, 'utf-8'), file).not.toMatch(/scripts\/render-/);
    }
  });
});
