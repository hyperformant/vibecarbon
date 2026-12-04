import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sourceFiles } from '../../_shared/source-files.js';

/**
 * CENSUS: no unit test pins a provider-facing VALUE by echoing the product's
 * source. `scaleway-compose.js` shipped `volumeType: 'sbsVolume'` (Pulumi
 * camelCases names, not enum values; the API wants `sbs_volume`) and its
 * test stayed green by asserting the file held that very text (f7d6a854).
 *
 * A source pin may assert structure (a call exists, a flag is at every call
 * site, a spelling is absent), never a bare `key: 'value'` pair. The fix when
 * this fails: extract the value, assert membership in the provider's
 * documented accepted set, then the specific value. Out of scope: output the
 * code generated from real inputs (rendered bundles, manifests), so the
 * discriminator is the SUBJECT (a file from `src/`), never the literal.
 */

const UNIT_TEST_ROOT = 'tests/unit';

/**
 * Pins that predate this guard and are accepted as-is. Every entry needs a
 * reason. Empty is the goal — an entry here is debt, not a settlement.
 */
const ALLOWED: Array<{ file: string; literal: string; why: string }> = [];

/** `key: 'value'` / `key: "value"` — a config VALUE an external contract owns. */
const VALUE_PIN = /^[A-Za-z_][\w]*\s*:\s*['"][^'"]+['"]$/;

/** Does this expression reference a path under the product's `src/` tree? */
function mentionsSrc(expr: string): boolean {
  return /['"`]src['"`]|['"`][^'"`]*src\//.test(expr);
}

/**
 * Variables in `text` that hold the text of a file under `src/`.
 * Resolves one level of indirection (`const P = join(..,'src',..)` then
 * `readFileSync(P)`), which is how these tests are actually written.
 */
function sourceTextVars(text: string): Set<string> {
  const pathConsts = new Set<string>();
  const constRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]*(?:\n[^;\n]*){0,4}?);/g;
  for (let c = constRe.exec(text); c !== null; c = constRe.exec(text)) {
    if (!c[2].includes('readFileSync') && mentionsSrc(c[2])) pathConsts.add(c[1]);
  }

  const vars = new Set<string>();
  const readRe =
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*readFileSync\(\s*([\s\S]{0,200}?)\)/g;
  for (let r = readRe.exec(text); r !== null; r = readRe.exec(text)) {
    const args = r[2];
    const firstArg = args.split(',')[0].trim();
    if (mentionsSrc(args) || pathConsts.has(firstArg)) vars.add(r[1]);
  }
  return vars;
}

type Violation = { file: string; line: number; variable: string; literal: string };

function findEchoPins(): Violation[] {
  const violations: Violation[] = [];
  for (const file of sourceFiles(UNIT_TEST_ROOT, { exts: ['.test.ts'] })) {
    const text = readFileSync(file, 'utf-8');
    for (const variable of sourceTextVars(text)) {
      // POSITIVE toContain only. `not.toContain` encodes a rule the source can
      // break, so it is a legitimate pin and is excluded by this pattern.
      const useRe = new RegExp(
        `expect\\(\\s*${variable}\\s*\\)\\s*\\.toContain\\(\\s*(['"\`])([\\s\\S]*?)\\1\\s*\\)`,
        'g',
      );
      for (let u = useRe.exec(text); u !== null; u = useRe.exec(text)) {
        const literal = u[2].trim();
        if (!VALUE_PIN.test(literal)) continue;
        if (ALLOWED.some((a) => file.endsWith(a.file) && a.literal === literal)) continue;
        violations.push({
          file,
          line: text.slice(0, u.index).split('\n').length,
          variable,
          literal,
        });
      }
    }
  }
  return violations;
}

describe('source pins may not echo provider-facing values', () => {
  it('finds no `key: value` pin asserted against the product’s own source', () => {
    const violations = findEchoPins();
    const report = violations
      .map((v) => `  ${v.file}:${v.line}  expect(${v.variable}).toContain("${v.literal}")`)
      .join('\n');

    expect(
      violations,
      violations.length === 0
        ? ''
        : `Source pins that only echo the source (see this file's header for the fix):\n${report}\n\n` +
            'Assert membership in the provider’s ACCEPTED SET first, then the specific value.',
    ).toEqual([]);
  });

  it('detects the shape it exists to catch', () => {
    // Self-test: the guard is a regex over test sources, so a silent break
    // would look exactly like "no violations". Feed it the REAL pre-fix
    // scaleway-compose pin (f7d6a854^) and require a hit.
    const preFix = [
      "const PROGRAM_PATH = join(process.cwd(), 'src/lib/iac/programs/scaleway-compose.js');",
      "const programSource = readFileSync(PROGRAM_PATH, 'utf-8');",
      'expect(programSource).toContain("volumeType: \'sbsVolume\'");',
    ].join('\n');

    const vars = sourceTextVars(preFix);
    expect(vars.has('programSource')).toBe(true);
    expect(VALUE_PIN.test("volumeType: 'sbsVolume'")).toBe(true);
  });

  it('does not flag structural or absence pins', () => {
    expect(VALUE_PIN.test('new scaleway.instance.Server(')).toBe(false);
    expect(VALUE_PIN.test('deleteOnTermination: true')).toBe(false); // boolean, no external vocabulary
    expect(VALUE_PIN.test('runcmd:')).toBe(false);
  });

  it('every allowlist entry carries a reason', () => {
    for (const entry of ALLOWED) {
      expect(entry.why.length, `${entry.file} allowlist entry needs a reason`).toBeGreaterThan(20);
    }
  });
});
