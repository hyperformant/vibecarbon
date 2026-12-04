/**
 * CALL-SITE SWEEP: every package-manager spawn passes `cleanEnv: true`, and a
 * raw child_process spawn of one passes `env: gitSafeEnv(…)`, so the
 * wrapper's `npm_config_*` run context never reaches the npm we spawn (see
 * PM_RUN_CONTEXT_RE in src/lib/command.js).
 *
 * A sweep, not an inventory: each earlier round fixed the class and missed
 * one call site (`upgrade` and `up`, then `up`'s raw spawn for dev:start).
 * Source-text based, since running every command path needs a real registry
 * and a real install.
 * Why: docs/decisions/2026-08-05-spawned-package-managers-get-no-inherited-config.md
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sourceFiles } from '../../_shared/source-files.js';

const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

/** The spawn helpers in src/lib/command.js that accept `cleanEnv`. */
const SPAWN_FNS = ['runCommand', 'runCommandAsync', 'runCommandThroughTaskLog'];

/**
 * Raw node:child_process spawns. These have no `cleanEnv` option, so when the
 * command is a package manager they must scrub explicitly via
 * `env: gitSafeEnv(…)`.
 */
const RAW_SPAWN_FNS = ['spawn', 'spawnSync', 'execFile', 'execFileSync'];

/** First argument of a raw spawn that names a package manager. */
const RAW_PM_ARG_RE = /^\s*(?:pm|packageManager|['"](?:npm|pnpm|bun)['"])\s*,/;

/**
 * A call whose command argument invokes a package manager.
 *
 * Covers both spellings the codebase uses: an argv array opening with a literal
 * (`['npm', 'ci', …]`) or with the detected-manager variable (`[pm, …]`,
 * `[packageManager, …]`), and the string form (`'pnpm install …'`). Bare
 * variables holding a prebuilt command (`installCmd`, `lockfileCmd`) are named
 * explicitly — they are the two the product uses and both are PM commands.
 */
const PM_COMMAND_RE = new RegExp(
  [
    String.raw`\[\s*['"](?:npm|pnpm|bun)['"]`,
    String.raw`\[\s*(?:pm|packageManager)\s*[,\]]`,
    `['"](?:npm|pnpm|bun) (?:install|ci|run|exec)`,
    String.raw`\b(?:installCmd|lockfileCmd)\b`,
  ].join('|'),
);

/**
 * Every package-manager spawn call site, as `file:line`.
 *
 * A call can span lines, so each match is read from the opening paren to its
 * balanced close rather than by a line-oriented regex.
 */
function findPmSpawnCalls(): { site: string; raw: boolean; scrubbed: boolean }[] {
  const found: { site: string; raw: boolean; scrubbed: boolean }[] = [];

  for (const file of sourceFiles(SRC, { exts: ['.js'] })) {
    const text = readFileSync(file, 'utf-8');
    for (const fn of [...SPAWN_FNS, ...RAW_SPAWN_FNS]) {
      const raw = RAW_SPAWN_FNS.includes(fn);
      const opener = new RegExp(String.raw`\b${fn}\s*\(`, 'g');
      for (const m of text.matchAll(opener)) {
        const start = (m.index ?? 0) + m[0].length;
        let depth = 1;
        let i = start;
        for (; i < text.length && depth > 0; i++) {
          if (text[i] === '(') depth++;
          else if (text[i] === ')') depth--;
        }
        const call = text.slice(start, i - 1);
        if (raw ? !RAW_PM_ARG_RE.test(call) : !PM_COMMAND_RE.test(call)) continue;
        const line = text.slice(0, m.index).split('\n').length;
        found.push({
          site: `${relative(ROOT, file)}:${line}`,
          raw,
          scrubbed: raw
            ? /\benv\s*:\s*gitSafeEnv\s*\(/.test(call)
            : /\bcleanEnv\s*:\s*true\b/.test(call),
        });
      }
    }
  }
  return found;
}

describe('every package-manager spawn scrubs the wrapper run context', () => {
  const calls = findPmSpawnCalls();

  it('finds the known call sites (the sweep is actually sweeping)', () => {
    // Positive control. If a refactor renames the helpers or the command
    // spelling, this drops to zero and every assertion below passes vacuously
    // — the failure mode that makes a green sweep worthless.
    expect(
      calls.map((c) => c.site),
      'no package-manager spawns found in src/ — the sweep stopped matching',
    ).not.toEqual([]);
    expect(calls.length).toBeGreaterThanOrEqual(6);
    // `up`'s dev:start raw spawn is the known member of the raw category; if
    // this drops to zero the raw half of the sweep stopped matching.
    expect(
      calls.filter((c) => c.raw).length,
      'no RAW package-manager spawns found in src/ — the raw half of the sweep stopped matching',
    ).toBeGreaterThanOrEqual(1);
  });

  it('scrubs the run context at every one of them', () => {
    const missing = calls
      .filter((c) => !c.scrubbed)
      .map((c) => `${c.site}${c.raw ? ' (raw spawn: pass `env: gitSafeEnv()`)' : ''}`);
    expect(
      missing,
      'these spawn a package manager without scrubbing the wrapper run context, so the ' +
        "wrapper package manager's injected npm_config_* reaches the child. That is how " +
        '`vibecarbon create` died with EALLOWSCRIPTS on npm 12 (2026-08-05), and how ' +
        '`vibecarbon up` sprayed `npm warn Unknown env config` (2026-08-15). Helper calls ' +
        'take `cleanEnv: true`; raw child_process spawns take `env: gitSafeEnv()`.',
    ).toEqual([]);
  });
});
