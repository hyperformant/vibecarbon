/**
 * Census: every command that takes an environment takes it as its first
 * positional, `vibecarbon <command> <env>`.
 *
 * Proof run 3 (2026-12-01) typed `vibecarbon status e4` and was refused
 * ("unexpected argument: e4"): status took the env only as `-env e4`, while
 * deploy, destroy, backup, restore, failover, scale, update, shell and
 * diagnose all take the positional. A user who learns the shape on one
 * command types it on the next, so the shape is one rule for all of them.
 *
 * A command "takes an env" when its SPEC declares an `env` flag or an `env`
 * positional, or its registry usage names `[env]`. Each one must declare the
 * positional first, optional (a bare command still prompts or defaults),
 * parse `<command> e4` to it, keep `-env e4` working where it has the flag,
 * and read the positional in its own code (or hand it to resolveEnvContext,
 * which does).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadAllSpecs } from '../../../src/lib/cli/command-registry.js';
import { parseFlags } from '../../../src/lib/cli/parse-flags.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const specs = await loadAllSpecs();

type Spec = {
  flags?: Array<{ name: string }>;
  positional?: Array<{ name: string; optional?: boolean }>;
};

const takesEnv = (entry: { usage: string }, spec: Spec) =>
  (spec.flags ?? []).some((f) => f.name === 'env') ||
  (spec.positional ?? []).some((p) => p.name === 'env') ||
  /\benv\b/.test(entry.usage);

const envCommands = specs.filter(({ entry, spec }) => takesEnv(entry, spec as Spec));

describe('every command that takes an env takes it as a positional', () => {
  it('finds the env-scoped commands (status among them)', () => {
    const names = envCommands.map(({ entry }) => entry.name);
    for (const name of [
      'status',
      'deploy',
      'destroy',
      'backup',
      'restore',
      'failover',
      'scale',
      'update',
      'shell',
      'diagnose',
    ]) {
      expect(names).toContain(name);
    }
  });

  for (const { entry, spec } of envCommands) {
    const s = spec as Spec;
    describe(entry.name, () => {
      it('declares env as its first positional, optional', () => {
        expect(s.positional?.[0]?.name).toBe('env');
        expect(s.positional?.[0]?.optional).toBe(true);
        expect(entry.usage).toMatch(/^\[env\]/);
      });

      it(`parses \`${entry.name} e4\` to the env`, () => {
        const parsed = parseFlags(['e4'], spec);
        expect(parsed.errors ?? []).toEqual([]);
        expect(parsed.positional.env).toBe('e4');
      });

      if ((s.flags ?? []).some((f) => f.name === 'env')) {
        it('still takes -env e4', () => {
          const parsed = parseFlags(['-env', 'e4'], spec);
          expect(parsed.errors ?? []).toEqual([]);
          expect(parsed.values.env).toBe('e4');
        });
      }

      it('reads the positional in its own code', () => {
        const source = readFileSync(join(REPO_ROOT, 'src', `${entry.name}.js`), 'utf-8');
        // Its own read, or resolveEnvContext({ positional }), which reads it.
        expect(source).toMatch(/positional\.env|resolveEnvContext\(\{[^}]*\bpositional\b/s);
      });
    });
  }
});
