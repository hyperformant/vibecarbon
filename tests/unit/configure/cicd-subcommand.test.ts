import { afterEach, describe, expect, it, vi } from 'vitest';
import * as configure from '../../../src/configure.js';
import { promptProviders } from '../../../src/lib/configure-providers.js';

// Stage 1's outside world, for the menu-entry test. Every other test here
// reads only static exports, so none of these mocks is reached by them.
const infos: string[] = [];
vi.mock('@clack/prompts', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  const log = actual.log as Record<string, unknown>;
  return {
    ...actual,
    log: { ...log, info: (m: string) => infos.push(m), success() {}, error() {}, warn() {} },
  };
});
const stage1 = vi.hoisted(() => ({ ghInstalled: true }));
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as object),
  checkDependency: () => stage1.ghInstalled,
  runCommand: () => '',
}));
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as object),
  loadProjectConfig: () => ({ projectName: 'app' }),
  updateProjectConfig: () => {},
}));
vi.mock('../../../src/lib/ci-setup.js', async (orig) => ({
  ...((await orig()) as object),
  getGitHubRepo: () => ({ owner: 'me', name: 'app' }),
  updateImageReferences: () => {},
  installWorkflowFile: () => true,
}));
const uncommittedLine = vi.fn(() => 'COMMIT THESE');
vi.mock('../../../src/lib/uncommitted-changes.js', async (orig) => ({
  ...((await orig()) as object),
  snapshotFiles: () => new Map(),
  uncommittedChanges: () => ['.vibecarbon.json'],
  uncommittedChangesLine: () => uncommittedLine(),
}));

// PR 7 added `vibecarbon configure cicd <env>` as a subcommand. The actual
// body invokes process.exit() on missing pre-conditions and dynamic-imports
// gh-CLI / Pulumi-state machinery, so we don't end-to-end the function here.
// What we DO pin: the help text and the menu wiring.

// A3e: CI/CD on k8s is pull only. The help says the cluster pulls with its
// own read-only deploy key and that nothing at GitHub connects to it, and it
// no longer offers deploy workflows.
describe('configure cicd help (A3e)', () => {
  const description = configure.SPEC.description ?? '';
  const examples = configure.SPEC.examples ?? [];
  const block = description.slice(
    description.indexOf('CICD SUBCOMMAND'),
    description.indexOf('STORAGE SUBCOMMAND'),
  );

  it('the help says flux pulls and nothing at GitHub reaches the cluster', () => {
    expect(block.startsWith('CICD SUBCOMMAND')).toBe(true);
    // Flattened, since the block wraps its lines.
    const said = block.replace(/\s+/g, ' ');
    expect(said).toContain('pulls');
    expect(said).toContain('read-only deploy key');
    expect(said).toContain('nothing at GitHub ever connects to it');
    expect(said).not.toContain('deploy workflows');
    for (const text of [description, ...examples.flatMap((e) => [e.command, e.description])]) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('the cicd examples say what each form does', () => {
    const cicd = examples.filter((e) => e.command.startsWith('vibecarbon configure cicd'));
    expect(cicd).toEqual([
      {
        command: 'vibecarbon configure cicd',
        description: 'Install the GitHub Actions build workflow',
      },
      {
        command: 'vibecarbon configure cicd prod',
        description: "The same, then let prod's cluster pull from your repo",
      },
    ]);
  });
});

// B1: Providers is the FIRST configurable feature (OWNER-PINNED label/hint).
// Real, unmocked import (no @clack/prompts mock needed) — this only inspects
// the FEATURES array's static shape, never invokes a prompt.
describe('FEATURES — Providers is first (B1)', () => {
  it('has the OWNER-PINNED value/label/hint, wired to promptProviders', () => {
    const providers = configure.FEATURES[0];
    expect(providers.value).toBe('providers');
    expect(providers.label).toBe('Providers');
    expect(providers.hint).toBe('Cloud + DNS API credentials');
    expect(providers.promptFn).toBe(promptProviders);
  });

  it('isConfigured is always false — per-provider ✓-state lives in the sub-list', () => {
    expect(configure.FEATURES[0].isConfigured()).toBe(false);
    expect(configure.FEATURES[0].isConfigured({ HETZNER_API_TOKEN: 'x' })).toBe(false);
  });

  it('summary masks operator-secret values (never raw)', () => {
    const lines = configure.FEATURES[0].summary({ HETZNER_API_TOKEN: 'abcdefghijklmnop' });
    expect(lines.some((l: string) => l.includes('HETZNER_API_TOKEN'))).toBe(true);
    expect(lines.join('\n')).not.toContain('abcdefghijklmnop');
  });
});

// Proof run 3: configure cicd's "Next:" commit line came mid-run (Stage 1),
// on every run. The menu entry says what Stage 1 left once it finishes, as
// the subcommand does at every end (cicd-uncommitted.test.ts drives both).
describe('the configure menu entry notes what Stage 1 left to commit', () => {
  const cicd = configure.FEATURES.find((f: { value: string }) => f.value === 'cicd');
  afterEach(() => {
    infos.length = 0;
    uncommittedLine.mockClear();
    stage1.ghInstalled = true;
  });

  it('says what to commit once Stage 1 finishes, as its last line', async () => {
    expect(await cicd?.promptFn()).toEqual({});
    expect(uncommittedLine).toHaveBeenCalledTimes(1);
    expect(infos.at(-1)).toBe('COMMIT THESE');
  });

  it('says nothing to commit when Stage 1 stops early', async () => {
    stage1.ghInstalled = false;
    expect(await cicd?.promptFn()).toBeNull();
    expect(uncommittedLine).not.toHaveBeenCalled();
    expect(infos).not.toContain('COMMIT THESE');
  });
});
