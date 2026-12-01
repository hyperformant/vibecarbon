import { describe, expect, it } from 'vitest';
import * as configure from '../../../src/configure.js';
import { promptProviders } from '../../../src/lib/configure-providers.js';
import { readRepoFile } from '../../_shared/source-files.js';

// PR 7 added `vibecarbon configure cicd <env>` as a subcommand. The actual
// body invokes process.exit() on missing pre-conditions and dynamic-imports
// gh-CLI / Pulumi-state machinery, so we don't end-to-end the function here.
// What we DO pin: the export surface and the run-routing decision, since
// both load-bear for the CLI wiring.

describe('configure module export surface (PR 7)', () => {
  it('exports run() as the CLI entry point', () => {
    expect(typeof configure.run).toBe('function');
  });

  it('exports runConfigureCicd() so the cicd subcommand body is reachable', () => {
    // run() routes args[0] === 'cicd' to runConfigureCicd. Exporting the
    // function lets future tests / programmatic callers invoke it directly,
    // and lets us pin the surface so a refactor doesn't silently rename it.
    expect(typeof configure.runConfigureCicd).toBe('function');
  });
});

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
// on every run. It is said once at the end now, however the run ends after
// Stage 1: every exit and every outro there names what is left to commit
// (cicd-uncommitted.test.ts drives the line itself).
describe('configure cicd says what it left uncommitted at every end after Stage 1', () => {
  const src = readRepoFile('src/configure.js');
  const body = src.slice(
    src.indexOf('export async function runConfigureCicd('),
    src.indexOf('\nexport ', src.indexOf('export async function runConfigureCicd(') + 1),
  );
  const afterStage1 = body.slice(body.indexOf('const noteChanges = '));

  it('each process.exit and outro after Stage 1 follows noteChanges', () => {
    const ends = [...afterStage1.matchAll(/process\.exit\(1\)|p\.outro\(/g)];
    expect(ends.length).toBeGreaterThanOrEqual(6);
    for (const end of ends) {
      const before = afterStage1.slice(0, end.index).trimEnd();
      // The line before the end, or the error the stop prints just before it.
      expect(
        before.split('\n').slice(-1)[0].trim(),
        afterStage1.slice(end.index ?? 0, (end.index ?? 0) + 40),
      ).toBe('await noteChanges();');
    }
  });

  it('Stage 1 prints no commit line of its own, and the menu entry notes what it left', () => {
    const stage1 = src.slice(
      src.indexOf('async function promptCicd()'),
      src.indexOf('const CICD_COMMIT_MESSAGE'),
    );
    expect(stage1).not.toContain('Next:');
    expect(stage1).not.toContain('git add');
    const cicd = configure.FEATURES.find((f: { value: string }) => f.value === 'cicd');
    expect(cicd?.promptFn?.name).toBe('promptCicdFromMenu');
  });
});
