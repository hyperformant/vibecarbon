/**
 * Census: every LEAK or UNVERIFIED line the k8s teardown records between the
 * stacks' first `pulumi destroy` and their second goes through
 * recordSweepLine, so a later sweep class cannot skip the read that may take
 * its line back.
 *
 * Why (e2e run 46477456182, Vultr k8s, 2026-11-30): the backstop's VPC
 * delete was refused while a server the orphaned-server sweep had just
 * deleted was still detaching. The stack's second pass then deleted the VPC,
 * and the LEAK line, recorded straight into the ledger, stayed: the buckets
 * were kept and destroy exited 2 over an empty account. recordSweepLine
 * refuses a line that names neither the provider read that can prove it gone
 * nor why no later step can change it (stale-sweep-line.test.ts pins that,
 * and the withdrawal), and this census holds every line in that window to
 * it.
 *
 * Read with vite's parseAst, so a comment never counts. The window is sliced
 * from destroyK8sTier, the code that runs: from the end of the first pass
 * (the `Promise.allSettled` whose callback calls destroyStackEnv) to the
 * call of settleFailedStackDestroys. Every function of src/destroy.js called
 * in it, and every one those call in turn, is held to the same rule. Nothing
 * there may touch the ledger's `leak` or `unverified` (called, passed on, or
 * reached by a computed key), hand the ledger itself to anything, or take it
 * apart: only recordSweepLine writes those lines. `foreign` lines, which
 * neither fail the exit code nor keep the entry, may be recorded directly.
 */
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { calleeName, type AstNode as Node, walkAst } from '../../_shared/ast-walk.js';
import { readRepoFile } from '../../_shared/source-files.js';

const TEXT = readRepoFile('src/destroy.js');
const AST = parseAst(TEXT);
const lineOf = (node: Node) => TEXT.slice(0, node.start).split('\n').length;

/** The top-level function declarations of src/destroy.js, exported or not, by name. */
const FUNCTIONS = new Map<string, Node>();
for (const stmt of AST.body) {
  const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
  if (decl?.type === 'FunctionDeclaration' && decl.id?.name) FUNCTIONS.set(decl.id.name, decl);
}

/** The one writer of the lines, exempt from the rule it enforces. */
const WRITER = 'recordSweepLine';

const isLeaksMember = (n: Node) =>
  n?.type === 'MemberExpression' &&
  !n.computed &&
  n.property?.type === 'Identifier' &&
  n.property.name === 'leaks';

/**
 * What in `root` breaks the rule, as `line N: what`, and the destroy.js
 * functions it calls. With `within`, only nodes inside that span count.
 */
function scan(root: Node, within?: { start: number; end: number }) {
  const violations: string[] = [];
  const callees = new Set<string>();
  walkAst(root, (n, ancestors) => {
    if (within && (n.start < within.start || n.end > within.end)) return;
    if (n.type === 'CallExpression') {
      const name = calleeName(n);
      if (n.callee.type === 'Identifier' && name && FUNCTIONS.has(name)) callees.add(name);
    }
    // Destructuring the ledger off results: `const { leaks } = results`.
    if (n.type === 'Property' && ancestors.at(-1)?.type === 'ObjectPattern') {
      if ((n.key?.name ?? n.key?.value) === 'leaks') {
        violations.push(`line ${lineOf(n)}: takes the ledger apart`);
      }
    }
    if (!isLeaksMember(n)) return;
    const parent = ancestors.at(-1);
    if (parent?.type === 'MemberExpression' && parent.object === n) {
      const prop = parent.property;
      if (parent.computed) {
        violations.push(`line ${lineOf(parent)}: reaches the ledger by a computed key`);
      } else if (prop?.name === 'leak' || prop?.name === 'unverified') {
        violations.push(`line ${lineOf(parent)}: .leaks.${prop.name}`);
      }
      return;
    }
    violations.push(`line ${lineOf(n)}: hands the ledger on as a value`);
  });
  return { violations, callees };
}

const tier = FUNCTIONS.get('destroyK8sTier');

/** The window: from the end of the first pass to the call of settleFailedStackDestroys. */
function window() {
  let firstPass: Node | null = null;
  let settle: Node | null = null;
  walkAst(tier, (n) => {
    if (n.type !== 'CallExpression') return;
    const c = n.callee;
    if (
      c.type === 'MemberExpression' &&
      c.object?.name === 'Promise' &&
      c.property?.name === 'allSettled'
    ) {
      let callsDestroy = false;
      walkAst(n, (m) => {
        if (m.type === 'CallExpression' && calleeName(m) === 'destroyStackEnv') callsDestroy = true;
      });
      if (callsDestroy) firstPass ??= n;
    }
    if (calleeName(n) === 'settleFailedStackDestroys') settle ??= n;
  });
  return { firstPass, settle };
}

describe('the sweep lines between the two passes all go through recordSweepLine', () => {
  const { firstPass, settle } = window();

  it('finds the window in destroyK8sTier', () => {
    expect(tier).toBeTruthy();
    expect(firstPass, 'the first pass: Promise.allSettled calling destroyStackEnv').toBeTruthy();
    expect(settle, 'the call of settleFailedStackDestroys').toBeTruthy();
    expect(settle.start).toBeGreaterThan(firstPass.end);
  });

  /** Every destroy.js function reached from the window, with its violations. */
  function reached() {
    const span = { start: firstPass.end, end: settle.start };
    const inWindow = scan(tier, span);
    const seen = new Map<string, string[]>([['destroyK8sTier (window)', inWindow.violations]]);
    const queue = [...inWindow.callees];
    while (queue.length > 0) {
      const name = queue.shift() as string;
      if (seen.has(name) || name === WRITER) continue;
      const found = scan(FUNCTIONS.get(name));
      seen.set(name, found.violations);
      queue.push(...found.callees);
    }
    return seen;
  }

  it('reaches every sweep that runs between them', () => {
    const names = [...reached().keys()];
    for (const sweep of [
      'sweepOrphanedServers',
      'sweepK8sBackstopTargets',
      'sweepByName',
      'releaseRecordedReservedIp',
      'sweepTaggedReservedIps',
      'deleteBackstopNetwork',
    ]) {
      expect(names, sweep).toContain(sweep);
    }
  });

  it('none of them writes a leak or unverified line itself', () => {
    const offenders = [...reached()]
      .filter(([, violations]) => violations.length > 0)
      .map(([name, violations]) => `${name}: ${violations.join('; ')}`);
    expect(offenders).toEqual([]);
  });

  it('each sweep that records a line records it through recordSweepLine', () => {
    for (const sweep of [
      'sweepOrphanedServers',
      'sweepByName',
      'releaseRecordedReservedIp',
      'sweepTaggedReservedIps',
      'deleteBackstopNetwork',
    ]) {
      let calls = 0;
      walkAst(FUNCTIONS.get(sweep), (n) => {
        if (n.type === 'CallExpression' && calleeName(n) === WRITER) calls += 1;
      });
      expect(calls, sweep).toBeGreaterThan(0);
    }
  });

  it('the census itself catches a direct write, a computed key and a ledger handed on', () => {
    const probe = parseAst(
      [
        'function a(results) { results.leaks.leak({}); }',
        "function b(results) { results.leaks['unverified']({}); }",
        'function c(results) { other(results.leaks); }',
        'function d(results) { const { leaks } = results; }',
        'function e(results) { results.leaks.foreign({}); return results.leaks.entries; }',
      ].join('\n'),
    );
    const verdicts = probe.body.map((fn: Node) => scan(fn).violations.length);
    expect(verdicts).toEqual([1, 1, 1, 1, 0]);
  });
});
