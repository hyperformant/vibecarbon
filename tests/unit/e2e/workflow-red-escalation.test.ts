/**
 * Census: the e2e dispatch workflow escalates red legs into a labeled GitHub
 * issue, and its pieces stay wired:
 *  - the `escalate` job `needs: matrix` and fires on
 *    `needs.matrix.result == 'failure'` under `always()` (any leg failed);
 *  - it holds `issues: write` and `actions: read` (the default is
 *    `contents: read`, so a lost one is a 403 seen only on a red run);
 *  - its artifact pattern and log lookup match the legs' upload prefix and
 *    `ci-batch-` tee filename;
 *  - its `E2E (<provider>)` leg-name parse matches the matrix job's `name:`.
 * Why: docs/decisions/2026-08-29-a-failed-e2e-run-files-an-issue-and-only-infrastructure.md
 */
import { readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const WORKFLOW_PATH = '.github/workflows/e2e-us-perf.yml';

type Step = {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type Job = {
  name?: string;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  steps?: Step[];
};

function loadJobs(): Record<string, Job> {
  const doc = loadYaml(readFileSync(WORKFLOW_PATH, 'utf8')) as { jobs?: Record<string, Job> };
  expect(doc.jobs, `${WORKFLOW_PATH}: no jobs`).toBeDefined();
  return doc.jobs ?? {};
}

describe('e2e-us-perf.yml red-leg escalation (the `escalate` job)', () => {
  it('exists, needs the matrix job, and fires on any failed leg (aggregate failure under always())', () => {
    const escalate = loadJobs().escalate;
    expect(
      escalate,
      'the `escalate` job was removed — red dispatches are silent again',
    ).toBeDefined();
    const needs = Array.isArray(escalate.needs) ? escalate.needs : [escalate.needs];
    expect(needs).toContain('matrix');
    expect(escalate.if).toContain('always()');
    expect(escalate.if).toContain("needs.matrix.result == 'failure'");
  });

  it('holds exactly the permissions the escalation needs: issues write, actions read', () => {
    const { permissions } = loadJobs().escalate;
    expect(permissions?.issues).toBe('write');
    expect(permissions?.actions).toBe('read');
  });

  it("downloads the legs' artifacts by the same name the legs upload under", () => {
    const jobs = loadJobs();
    const upload = jobs.matrix.steps?.find((s) => s.uses?.startsWith('actions/upload-artifact'));
    const download = jobs.escalate.steps?.find((s) =>
      s.uses?.startsWith('actions/download-artifact'),
    );
    expect(upload?.with?.name, 'matrix upload step missing').toBeDefined();
    expect(download?.with?.pattern, 'escalate download step missing').toBeDefined();
    // Upload name is `<prefix>-${{ matrix.provider }}`; the download pattern
    // must be that same prefix globbed.
    const prefix = String(upload?.with?.name ?? '').replace(/\$\{\{.*$/, '');
    expect(download?.with?.pattern).toBe(`${prefix}*`);
  });

  it('parses leg names and log filenames by the conventions the matrix job actually uses', () => {
    const jobs = loadJobs();
    const script = jobs.escalate.steps?.map((s) => s.run ?? '').join('\n') ?? '';
    // Leg-name parse ↔ matrix job name template.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions ${{ }} expression from the workflow YAML, asserted verbatim
    expect(jobs.matrix.name).toBe('E2E (${{ matrix.provider }})');
    expect(script).toContain('E2E (');
    // Log lookup ↔ the tee filename in the matrix run step.
    const matrixScript = jobs.matrix.steps?.map((s) => s.run ?? '').join('\n') ?? '';
    expect(matrixScript).toContain('ci-batch-');
    expect(script).toContain('ci-batch-');
  });

  it('feeds dispatch inputs to the script via env, never interpolated into the body', () => {
    const step = loadJobs().escalate.steps?.find((s) => s.run?.includes('gh issue'));
    expect(step, 'escalate issue step missing').toBeDefined();
    // The free-text `scenarios` input must enter through env (script
    // injection hygiene — same rule the rest of this workflow follows).
    expect(JSON.stringify(step?.env ?? {})).toContain('inputs.scenarios');
    expect(step?.run).not.toContain('${{');
  });

  it('pins GH_REPO — the job has no checkout, so gh cannot infer the repo from git', () => {
    // Run 33252884427: the first real red this job ever saw died at
    // `gh issue list` with "failed to run git: fatal: not a git repository"
    // and the escalation was lost. GH_REPO is how repo context reaches gh
    // in a checkout-less job.
    const step = loadJobs().escalate.steps?.find((s) => s.run?.includes('gh issue'));
    expect(String(step?.env?.GH_REPO ?? '')).toContain('github.repository');
  });
});
