/**
 * A `Promise.race` timeout arm must not hold the event loop open after
 * the race is decided.
 *
 * 2026-08-23, handle-probe evidence from the perf matrix (hetzner batch +
 * DO re-leg): every `destroy` CLI lingered ~175s past its own completion
 * banner — `cli.destroy.total 41739ms` but `loop drained at +220845ms`.
 * The cause: destroy's backup-bucket purge races the S3 purge against a
 * bare `setTimeout(..., 180_000)`. When the purge wins (the normal case),
 * the losing timer keeps the process alive until it fires. Three destroys
 * per scenario × 3 minutes = ~9 wasted CI minutes per leg, and any
 * step-wall measurement of destroy silently absorbs the tail.
 *
 * status.js already carries the correct idiom (`t.unref()` + comment).
 * This census walks EVERY Promise.race in src/ whose function starts a
 * timer and requires the timer be unref'd or cleared, so the next timeout arm
 * cannot reintroduce the class.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { type AstNode, calleeName, isFunctionNode, walkAst } from '../../_shared/ast-walk.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const SRC = join(REPO_ROOT, 'src');

interface RaceSite {
  file: string;
  line: number;
  /** The calls made in the function around the race, by name. */
  calls: Set<string>;
}

/**
 * A function given a name inside the race's function (a declaration, or one
 * assigned to a const): a helper of its own, whose timers (a retry's sleep)
 * are not the race's.
 */
function namedHelper(node: AstNode, i: number, within: AstNode[]): boolean {
  if (i === 0 || !isFunctionNode(node)) return false;
  return node.type === 'FunctionDeclaration' || within[i - 1].type === 'VariableDeclarator';
}

/**
 * Every Promise.race call, with the calls made in the innermost function
 * around it, outside its named helpers: a timer built before the race (an
 * `expired` promise) counts as much as one built inside its arguments. Read as code, so a
 * comment mentioning unref cannot satisfy the census.
 */
function raceSites(): RaceSite[] {
  const sites: RaceSite[] = [];
  for (const file of sourceFiles(SRC, { exts: ['.js'] })) {
    const source = readFileSync(file, 'utf-8');
    const ast = parseAst(source);
    walkAst(ast, (node, ancestors) => {
      if (
        node.type !== 'CallExpression' ||
        node.callee.type !== 'MemberExpression' ||
        node.callee.object.type !== 'Identifier' ||
        node.callee.object.name !== 'Promise' ||
        calleeName(node) !== 'race'
      ) {
        return;
      }
      const scope = ancestors.findLast(isFunctionNode) ?? ast;
      const calls = new Set<string>();
      walkAst(scope, (n: AstNode, within: AstNode[]) => {
        const name = n.type === 'CallExpression' && calleeName(n);
        if (name && !within.some(namedHelper)) calls.add(name);
      });
      sites.push({
        file: file.slice(SRC.length + 1),
        line: source.slice(0, node.start).split('\n').length,
        calls,
      });
    });
  }
  return sites;
}

describe('Promise.race timer arms must not hold the event loop', () => {
  const sites = raceSites();
  // A race of promises with no timer anywhere in its function holds nothing.
  const timed = sites.filter((s) => s.calls.has('setTimeout'));

  it('walks a non-trivial surface (never vacuously green)', () => {
    // destroy.js purge, status.js replication probe, two admin-probe races.
    expect(sites.length).toBeGreaterThanOrEqual(4);
    expect(timed.length).toBeGreaterThanOrEqual(4);
  });

  it.each(timed.map((s) => [`${s.file}:${s.line}`, s] as const))(
    '%s: a setTimeout arm is unref’d or cleared',
    (_label, site) => {
      expect(
        site.calls.has('unref') || site.calls.has('clearTimeout'),
        `Promise.race at ${site.file}:${site.line} starts a timer ` +
          'that outlives the race: unref() it (see status.js) or clearTimeout in a finally',
      ).toBe(true);
    },
  );
});
