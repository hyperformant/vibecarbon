/**
 * v0.54.1's configure cicd installed a push-model deploy.yml in every mode,
 * which reached the cluster from GitHub with a cluster-admin kubeconfig
 * (KUBECONFIG_B64). Nothing dispatches it now; upgrade owns template files by
 * checksum, so it takes out the CLI's own copy (CRLF line endings too) and
 * leaves a changed one, warning only while that copy still reads
 * KUBECONFIG_B64, since configure cicd keeps the credential at GitHub for a
 * workflow that reads it. Flux is named only where an environment runs k8s.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashContent } from '../../../../src/lib/checksum.js';
import { readRepoFile } from '../../../_shared/source-files.js';
import { assertSuccess, destroyRealProject, realProject, runCli } from '../../_harness/index.js';

const DEPLOY = '.github/workflows/deploy.yml';
const V0541 = readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml');

let project: string;
beforeEach(() => {
  project = realProject();
});
afterEach(() => {
  destroyRealProject(project);
});

/**
 * The workflow at DEPLOY, the checksum v0.54.1's configure recorded for it
 * when asked, and the project's one environment in that mode.
 */
function withDeployWorkflow(
  text: string,
  { recorded, mode = 'kubernetes' }: { recorded: boolean; mode?: 'kubernetes' | 'compose' },
) {
  mkdirSync(join(project, '.github/workflows'), { recursive: true });
  writeFileSync(join(project, DEPLOY), text);
  const configPath = join(project, '.vibecarbon.json');
  const config = JSON.parse(readFileSync(configPath, 'utf-8'));
  if (recorded) config.fileChecksums[DEPLOY] = hashContent(V0541);
  else delete config.fileChecksums[DEPLOY];
  config.environments = {
    prod: { provider: 'hetzner', region: 'nbg1', deployMode: mode, status: 'deployed' },
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

const upgrade = (...flags: string[]) => {
  const r = runCli('upgrade', ['-y', ...flags], { cwd: project, timeoutMs: 120_000 });
  if (r.exitCode === null) throw new Error(`upgrade timed out:\n${r.stderr}`);
  assertSuccess(r);
  return (r.stdout + r.stderr).replace(/\s+/g, ' ');
};

describe('vibecarbon upgrade and the retired deploy workflow', () => {
  it('removes a copy exactly as a release shipped it, and says why it is dead', () => {
    withDeployWorkflow(V0541, { recorded: true });
    const out = upgrade();
    expect(existsSync(join(project, DEPLOY))).toBe(false);
    expect(out).toContain(
      `removed ${DEPLOY}, the deploy workflow an earlier vibecarbon installed, as it shipped. ` +
        'nothing dispatches it now: flux pulls your k8s/ from inside the cluster',
    );
    expect(
      JSON.parse(readFileSync(join(project, '.vibecarbon.json'), 'utf-8')).fileChecksums,
    ).not.toHaveProperty(DEPLOY);
    // Once gone, nothing more to say.
    expect(upgrade()).not.toContain(DEPLOY);
  });

  it('on a compose project it says nothing of flux', () => {
    withDeployWorkflow(V0541, { recorded: true, mode: 'compose' });
    const out = upgrade();
    expect(existsSync(join(project, DEPLOY))).toBe(false);
    expect(out).toContain(
      'nothing dispatches it now: vibecarbon deploy applies your secrets from .env.local.',
    );
    expect(out).not.toMatch(/flux/i);
  });

  it('removes a copy a Windows checkout wrote with CRLF line endings', () => {
    withDeployWorkflow(V0541.replace(/\n/g, '\r\n'), { recorded: true });
    upgrade();
    expect(existsSync(join(project, DEPLOY))).toBe(false);
  });

  it('removes it with no record too: before checksums, the bytes are the proof', () => {
    withDeployWorkflow(V0541, { recorded: false });
    upgrade();
    expect(existsSync(join(project, DEPLOY))).toBe(false);
  });

  it('-dry says it would remove it, and leaves it', () => {
    withDeployWorkflow(V0541, { recorded: true });
    const r = runCli('upgrade', ['-dry'], { cwd: project, timeoutMs: 120_000 });
    assertSuccess(r);
    expect(readFileSync(join(project, DEPLOY), 'utf-8')).toBe(V0541);
    expect((r.stdout + r.stderr).replace(/\s+/g, ' ')).toContain(`would remove ${DEPLOY}`);
  });

  it('leaves a changed copy that still reads KUBECONFIG_B64, says to commit its removal first, and ends on the command', () => {
    const changed = `${V0541}# our staging deploy\n`;
    withDeployWorkflow(changed, { recorded: true });
    const out = upgrade();
    expect(readFileSync(join(project, DEPLOY), 'utf-8')).toBe(changed);
    expect(out).toContain(
      `${DEPLOY} is the deploy workflow an earlier vibecarbon installed, changed since, so upgrade ` +
        'leaves it to you. nothing dispatches it now',
    );
    expect(out).toContain(
      'while a workflow reads KUBECONFIG_B64, configure cicd keeps that cluster-admin credential ' +
        'at github, and it reads the workflows in your last commit too, so remove the workflow ' +
        'and commit that before you run configure cicd again:',
    );
    // The command on a line of its own, last.
    expect(out).toMatch(
      new RegExp(`again: │ git rm ${DEPLOY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} │`),
    );
  });

  it('on a compose project a changed copy that reads KUBECONFIG_B64 gets the command alone', () => {
    const changed = `${V0541}# ours\n`;
    withDeployWorkflow(changed, { recorded: true, mode: 'compose' });
    const out = upgrade();
    expect(out).toContain(
      'changed since, so upgrade leaves it to you. nothing dispatches it now: vibecarbon deploy ' +
        `applies your secrets from .env.local. remove it with: │ git rm ${DEPLOY}`,
    );
    expect(out).not.toMatch(/flux|configure cicd/i);
  });

  it('says nothing of a recorded copy the user rewrote into a workflow of their own', () => {
    const theirs =
      'name: Deploy\non: push\njobs:\n  ship:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./ship.sh\n';
    withDeployWorkflow(theirs, { recorded: true });
    const out = upgrade();
    expect(readFileSync(join(project, DEPLOY), 'utf-8')).toBe(theirs);
    expect(out).not.toContain(DEPLOY);
  });

  it("says nothing about a deploy.yml of the user's own", () => {
    const theirs =
      'name: Deploy\non: push\njobs:\n  ship:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./ship.sh\n';
    withDeployWorkflow(theirs, { recorded: false });
    const out = upgrade();
    expect(readFileSync(join(project, DEPLOY), 'utf-8')).toBe(theirs);
    expect(out).not.toContain(DEPLOY);
  });
});
