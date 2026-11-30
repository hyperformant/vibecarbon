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
 * call of settleFailedStackDestroys. Every top-level function of
 * src/destroy.js the window names (a declaration or a `const` holding a
 * function, called or passed by reference), and every one those name in
 * turn, is held to the same rule. Nothing there may:
 *   - touch the ledger's `leak` or `unverified` (called, passed on, or
 *     reached by a computed key), hand the ledger itself to anything, or
 *     take it apart;
 *   - hand `results`, which carries the ledger, to anything but a function
 *     of src/destroy.js (which the census then reads too), whether as an
 *     argument, inside an object, or as any other value.
 * Only recordSweepLine writes those lines. `foreign` lines, which neither
 * fail the exit code nor keep the entry, may be recorded directly.
 */
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { calleeName, type AstNode as Node, walkAst } from '../../_shared/ast-walk.js';
import { readRepoFile } from '../../_shared/source-files.js';

/** The one writer of the lines, exempt from the rule it enforces. */
const WRITER = 'recordSweepLine';

/** The sweeps that run between the passes today, each of which must be reached. */
const SWEEPS = [
  'sweepOrphanedServers',
  'sweepK8sBackstopTargets',
  'sweepByName',
  'releaseRecordedReservedIp',
  'sweepTaggedReservedIps',
  'deleteBackstopNetwork',
];

const isLeaksMember = (n: Node) =>
  n?.type === 'MemberExpression' &&
  !n.computed &&
  n.property?.type === 'Identifier' &&
  n.property.name === 'leaks';

/** Whether this Identifier names a binding or a property, rather than reading a value. */
function isBinding(n: Node, parent: Node, grandparent: Node) {
  if (!parent) return false;
  if (parent.type === 'MemberExpression') return parent.property === n && !parent.computed;
  if (parent.type === 'Property') {
    if (grandparent?.type === 'ObjectPattern') return true;
    return parent.key === n && !parent.computed && !parent.shorthand;
  }
  if (
    parent.type === 'FunctionDeclaration' ||
    parent.type === 'FunctionExpression' ||
    parent.type === 'ArrowFunctionExpression'
  ) {
    return parent.id === n || parent.params.includes(n);
  }
  if (parent.type === 'VariableDeclarator') return parent.id === n;
  return parent.type === 'AssignmentPattern' && parent.left === n;
}

/**
 * Audit one version of src/destroy.js: the window, every function reached
 * from it, and what in each breaks the rule (`line N: what`).
 */
function audit(text: string) {
  const ast = parseAst(text);
  const lineOf = (node: Node) => text.slice(0, node.start).split('\n').length;

  // Top-level functions by name: declarations, exported or not, and
  // `const name = (...) => ...` or `= function ...`.
  const functions = new Map<string, Node>();
  for (const stmt of ast.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
    if (decl?.type === 'FunctionDeclaration' && decl.id?.name) functions.set(decl.id.name, decl);
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        const init = d.init;
        if (
          d.id?.type === 'Identifier' &&
          (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression')
        ) {
          functions.set(d.id.name, init);
        }
      }
    }
  }

  /** Whether `call` calls a top-level function of src/destroy.js by name. */
  const callsOurs = (call: Node) =>
    call.callee.type === 'Identifier' && functions.has(call.callee.name);

  type Flag = (node: Node, what: string) => void;

  /**
   * `results` read as a value. `results.x` is fine (`.leaks` is checked on
   * its own), and so is `results` handed to a destroy.js function, directly
   * or inside an object literal, since the census reads that function too.
   * Anything else hands the ledger somewhere the census cannot follow.
   */
  function checkResults(n: Node, ancestors: Node[], flag: Flag) {
    const parent = ancestors.at(-1);
    if (parent?.type === 'MemberExpression' && parent.object === n) {
      if (parent.computed) flag(parent, 'reaches into results by a computed key');
      return;
    }
    // Climb out of the object literals it sits in, to what holds them. In
    // `{ results }` the shorthand key reads the value too.
    let child = n;
    let at = ancestors.length - 1;
    const holdsAsValue = (prop: Node, node: Node) =>
      prop.value === node || (prop.shorthand && prop.key === node);
    while (
      at >= 1 &&
      ((ancestors[at].type === 'Property' && holdsAsValue(ancestors[at], child)) ||
        ancestors[at].type === 'ObjectExpression')
    ) {
      child = ancestors[at];
      at -= 1;
    }
    const holder = ancestors[at];
    if (holder?.type === 'CallExpression' && holder.arguments.includes(child)) {
      if (!callsOurs(holder)) {
        flag(holder, `hands results to ${text.slice(holder.callee.start, holder.callee.end)}`);
      }
      return;
    }
    flag(n, 'hands results on as a value');
  }

  /** What in `root` breaks the rule, and the destroy.js functions it names. */
  function scan(root: Node, within?: { start: number; end: number }) {
    const violations = new Map<number, string>();
    const flag: Flag = (node, what) => violations.set(node.start, `line ${lineOf(node)}: ${what}`);
    const names = new Set<string>();
    walkAst(root, (n, ancestors) => {
      if (within && (n.start < within.start || n.end > within.end)) return;
      const parent = ancestors.at(-1);

      // Destructuring the ledger off results: `const { leaks } = results`.
      if (n.type === 'Property' && parent?.type === 'ObjectPattern') {
        if ((n.key?.name ?? n.key?.value) === 'leaks') flag(n, 'takes the ledger apart');
      }

      if (n.type === 'Identifier' && !isBinding(n, parent, ancestors.at(-2))) {
        // A destroy.js function named here, called or passed by reference.
        if (functions.has(n.name)) names.add(n.name);
        if (n.name === 'results') checkResults(n, ancestors, flag);
      }

      if (!isLeaksMember(n)) return;
      if (parent?.type === 'MemberExpression' && parent.object === n) {
        const prop = parent.property;
        if (parent.computed) flag(parent, 'reaches the ledger by a computed key');
        else if (prop?.name === 'leak' || prop?.name === 'unverified') {
          flag(parent, `.leaks.${prop.name}`);
        }
        return;
      }
      flag(n, 'hands the ledger on as a value');
    });
    return { violations: [...violations.values()], names };
  }

  const tier = functions.get('destroyK8sTier');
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

  const reached = new Map<string, string[]>();
  if (tier && firstPass && settle) {
    const inWindow = scan(tier, { start: firstPass.end, end: settle.start });
    reached.set('destroyK8sTier (window)', inWindow.violations);
    const queue = [...inWindow.names];
    while (queue.length > 0) {
      const name = queue.shift() as string;
      if (reached.has(name) || name === WRITER) continue;
      const found = scan(functions.get(name));
      reached.set(name, found.violations);
      queue.push(...found.names);
    }
  }
  const offenders = [...reached]
    .filter(([, violations]) => violations.length > 0)
    .map(([name, violations]) => `${name}: ${violations.join('; ')}`);
  return { functions, tier, firstPass, settle, reached, offenders };
}

const TEXT = readRepoFile('src/destroy.js');
const REAL = audit(TEXT);

describe('the sweep lines between the two passes all go through recordSweepLine', () => {
  it('finds the window in destroyK8sTier', () => {
    expect(REAL.tier).toBeTruthy();
    expect(
      REAL.firstPass,
      'the first pass: Promise.allSettled calling destroyStackEnv',
    ).toBeTruthy();
    expect(REAL.settle, 'the call of settleFailedStackDestroys').toBeTruthy();
    expect(REAL.settle.start).toBeGreaterThan(REAL.firstPass.end);
  });

  it('reaches every sweep that runs between them', () => {
    const names = [...REAL.reached.keys()];
    for (const sweep of SWEEPS) expect(names, sweep).toContain(sweep);
  });

  it('none of them writes a leak or unverified line itself, or hands the ledger out', () => {
    expect(REAL.offenders).toEqual([]);
  });

  it('each sweep that records a line records it through recordSweepLine', () => {
    for (const sweep of SWEEPS.filter((s) => s !== 'sweepK8sBackstopTargets')) {
      let calls = 0;
      walkAst(REAL.functions.get(sweep), (n) => {
        if (n.type === 'CallExpression' && calleeName(n) === WRITER) calls += 1;
      });
      expect(calls, sweep).toBeGreaterThan(0);
    }
  });
});

describe('the census catches each way around it', () => {
  // Planted into an in-memory copy of src/destroy.js, between the passes:
  // the file on disk is never changed.
  const anchor = '      const ranAgain = await settleFailedStackDestroys({';
  const plant = (inWindow: string, atTop = '') => {
    expect(TEXT.split(anchor)).toHaveLength(2);
    return audit(`${TEXT.replace(anchor, `      ${inWindow}\n${anchor}`)}\n${atTop}\n`).offenders;
  };

  it('the copy without a plant is clean, so each plant is what fails', () => {
    expect(plant('void 0;')).toEqual([]);
  });

  it.each([
    [
      'a direct write in the window',
      ['results.leaks.leak({});'],
      /destroyK8sTier \(window\): line \d+: \.leaks\.leak/,
    ],
    [
      'a top-level const arrow function that writes',
      [
        'await sweepArrow(results);',
        'const sweepArrow = async (results) => { results.leaks.leak({}); };',
      ],
      /sweepArrow: line \d+: \.leaks\.leak/,
    ],
    [
      'results handed to a function in another module',
      ['await sweepElsewhere({ provider, results });'],
      /destroyK8sTier \(window\): line \d+: hands results to sweepElsewhere/,
    ],
    [
      'results handed directly to a method',
      ['await other.sweep(provider, results);'],
      /hands results to other\.sweep/,
    ],
    [
      'a destroy.js function passed by reference',
      ['[1].map(sweepByRef);', 'function sweepByRef() { results.leaks.unverified({}); }'],
      /sweepByRef: line \d+: \.leaks\.unverified/,
    ],
    [
      'a destroy.js function passed by reference, with results in an array (the review of #629)',
      [
        'await Promise.all([results].map(sweepByRef));',
        'function sweepByRef(results) { results.leaks.leak({ resourceClass: "network" }); }',
      ],
      /sweepByRef: line \d+: \.leaks\.leak/,
    ],
    ['results handed out in an array', ['[results].map((r) => r);'], /hands results on as a value/],
    ['a computed key on the ledger', ["results.leaks['leak']({});"], /computed key/],
    ['a computed key on results', ["results['leaks'].leak({});"], /reaches into results/],
    ['the ledger handed on', ['other(results.leaks);'], /hands the ledger on as a value/],
    ['the ledger taken apart', ['const { leaks } = results;'], /takes the ledger apart/],
    ['results aliased', ['const r = results;'], /hands results on as a value/],
  ])('%s', (_, [inWindow, atTop], caught) => {
    expect(plant(inWindow, atTop).join('\n')).toMatch(caught);
  });

  it('a foreign line, a read of the ledger and the writer itself are allowed', () => {
    expect(
      plant('results.leaks.foreign({}); void results.leaks.entries; recordSweepLine(results);'),
    ).toEqual([]);
  });
});
