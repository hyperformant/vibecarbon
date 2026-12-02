/**
 * Census: a test of which tiers something applies to is written once, in the
 * tier registry (isHATier, isComposeTier, isK8sTier in
 * src/lib/deploy/tier-registry.js).
 *
 * The CLI and the e2e harness both branch on the tier, and the harness decides
 * from it which checks a real-server run makes. A second copy of a predicate
 * can drift from the registry's for one tier (the hidden compose-ha is the
 * one a hand-written copy forgets), and then that tier skips a check or runs
 * the wrong one with nothing failing.
 *
 * Read from the code (vite's parseAst), so a comment never counts. A
 * hand-written tier predicate is any of:
 *   - a chain of `||` or `&&` that compares one value with two or more tier
 *     ids (`tier === 'k8s' || tier === 'k8s-ha'`, and the `!==`/`&&` form)
 *   - a `.startsWith(...)` or `.endsWith(...)` that selects two or more tier
 *     ids (`mode.startsWith('compose')`, `mode.endsWith('-ha')`)
 *   - a list of two or more tier ids searched for a value
 *     (`['k8s', 'k8s-ha'].includes(tier)`)
 * A comparison with one tier id (`tier === 'compose-ha'`) names a tier, not a
 * class of tiers, and is not one.
 *
 * Two rules:
 *   1. Every one found, anywhere in src/ and tests/e2e/, answers exactly as a
 *      registry predicate (or its negation) for every tier id the registry
 *      knows. This is the proof that replacing it changes nothing.
 *   2. HAND_WRITTEN lists every one there is, so a new one fails here until
 *      it calls the registry or is listed with its reason.
 */
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  isComposeTier,
  isHATier,
  isK8sTier,
  TIERS,
} from '../../../../src/lib/deploy/tier-registry.js';
import { type AstNode, walkAst } from '../../../_shared/ast-walk.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../../_shared/source-files.js';

const REGISTRY = 'src/lib/deploy/tier-registry.js';
const TIER_IDS = TIERS as readonly string[];

/** What a hand-written predicate may equal: each registry predicate and its negation. */
const REGISTRY_ANSWERS: ReadonlyArray<{ name: string; answer: (tier: string) => boolean }> = [
  { name: 'isHATier', answer: isHATier },
  { name: 'isComposeTier', answer: isComposeTier },
  { name: 'isK8sTier', answer: isK8sTier },
].flatMap(({ name, answer }) => [
  { name, answer },
  { name: `!${name}`, answer: (tier: string) => !answer(tier) },
]);

/**
 * Every hand-written tier predicate, as `file: the predicate = the registry
 * predicate it equals for every tier id`. One line per occurrence.
 */
const HAND_WRITTEN: readonly string[] = [
  "src/deploy.js: mode === 'compose' || mode === 'compose-ha' = isComposeTier",
  "src/deploy.js: mode === 'compose-ha' || mode === 'k8s-ha' = isHATier",
  "src/deploy.js: mode === 'k8s' || mode === 'k8s-ha' = isK8sTier",
  "src/lib/deploy/compose/app-image.js: tier !== 'compose' && tier !== 'compose-ha' = !isComposeTier",
  "src/lib/deploy/failover-guard.js: tier !== 'compose-ha' && tier !== 'k8s-ha' = !isHATier",
  "src/lib/deploy/orchestrator.js: tier === 'compose-ha' || tier === 'k8s-ha' = isHATier",
  "src/lib/deploy/plan/destroy-plan.js: tier === 'k8s' || tier === 'k8s-ha' = isK8sTier",
  "src/lib/deploy/plan/scale-plan.js: tier === 'compose' || tier === 'compose-ha' = isComposeTier",
  "src/lib/deploy/plan/scale-plan.js: tier === 'k8s' || tier === 'k8s-ha' = isK8sTier",
  "src/lib/deploy/preflight.js: tier !== 'k8s' && tier !== 'k8s-ha' = !isK8sTier",
  "src/lib/deploy/preflight.js: tier === 'k8s' || tier === 'k8s-ha' = isK8sTier",
  "src/lib/deploy/retired-fence.js: tier === 'k8s-ha' || tier === 'compose-ha' = isHATier",
  "src/lib/destroy/preview.js: tier === 'k8s' || tier === 'k8s-ha' = isK8sTier",
  "src/lib/walg/post-promote-backup.js: tier !== 'compose' && tier !== 'k8s' = isHATier, on tier ids only",
  "tests/e2e/checks/addons-ready.ts: opts.mode.startsWith('compose') = isComposeTier",
  "tests/e2e/checks/addons-ready.ts: opts.mode.startsWith('compose') = isComposeTier",
  "tests/e2e/checks/app-functional.ts: opts.mode.endsWith('-ha') = isHATier",
  "tests/e2e/checks/deploy-budget.ts: mode === 'compose-ha' || mode === 'k8s-ha' = isHATier",
  "tests/e2e/checks/ha-integrity.ts: mode.startsWith('compose') = isComposeTier",
  "tests/e2e/checks/host-restart.ts: mode.startsWith('k8s') = isK8sTier",
  "tests/e2e/checks/replication.ts: mode.startsWith('compose') = isComposeTier",
  "tests/e2e/checks/replication.ts: mode.startsWith('compose') = isComposeTier",
  "tests/e2e/checks/standby-addons.ts: mode.startsWith('compose') = isComposeTier",
  "tests/e2e/runner.ts: m === 'k8s' || m === 'k8s-ha' = isK8sTier",
  "tests/e2e/runner.ts: mode.endsWith('-ha') = isHATier",
  "tests/e2e/runner.ts: s.mode.endsWith('-ha') = isHATier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode === 'compose' || config.mode === 'compose-ha' = isComposeTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode === 'compose-ha' || config.mode === 'k8s-ha' = isHATier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode === 'compose-ha' || config.mode === 'k8s-ha' = isHATier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode === 'k8s' || config.mode === 'k8s-ha' = isK8sTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode === 'k8s' || config.mode === 'k8s-ha' = isK8sTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode === 'k8s' || config.mode === 'k8s-ha' = isK8sTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode.startsWith('compose') = isComposeTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode.startsWith('compose') = isComposeTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode.startsWith('compose') = isComposeTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode.startsWith('k8s') = isK8sTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode.startsWith('k8s') = isK8sTier",
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode.startsWith('k8s') = isK8sTier",
  "tests/e2e/scenarios/add-features-step.ts: opts.mode.startsWith('compose') = isComposeTier",
  "tests/e2e/utils/region-resolver.ts: mode.endsWith('-ha') = isHATier",
  "tests/e2e/utils/region-resolver.ts: mode.startsWith('k8s') = isK8sTier",
  "tests/e2e/utils/region-resolver.ts: mode.startsWith('k8s') = isK8sTier",
  "tests/e2e/utils/region-resolver.ts: mode.startsWith('k8s') = isK8sTier",
  "tests/e2e/utils/scale-output.ts: mode !== 'k8s' && mode !== 'k8s-ha' = !isK8sTier",
];

/**
 * One copy another branch replaces the same night (refactor/provider-classes
 * owns src/lib/providers/). Rule 2 passes with it there or gone, so the two
 * branches merge in either order; rule 1 still proves it. Delete this once
 * both are on main.
 */
const REPLACED_ELSEWHERE = "src/lib/providers/index.js: tier === 'k8s' || tier === 'k8s-ha'";

interface Atom {
  /** The value tested, as written (`config.mode`). */
  subject: string;
  /** The tier ids this one test selects. */
  selects: string[];
  test: (tier: string) => boolean;
  /** A string-method or list test: a predicate by itself when it selects two or more. */
  standalone: boolean;
  node: AstNode;
}

interface Found {
  file: string;
  /** The predicate as written, on one line. */
  text: string;
  /** The registry predicate it equals for every tier id, or null. */
  same: string | null;
}

/** Strip the wrappers that leave a value as it is: `a?.b`, `x!`, `(x as T)`. */
function bare(n: AstNode): AstNode {
  let node = n;
  while (
    node &&
    (node.type === 'ChainExpression' ||
      node.type === 'TSNonNullExpression' ||
      node.type === 'TSAsExpression' ||
      node.type === 'ParenthesizedExpression')
  ) {
    node = node.expression;
  }
  return node;
}

const isString = (n: AstNode): boolean => n?.type === 'Literal' && typeof n.value === 'string';
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The single test `n` makes of a value against tier ids, or null. */
function atomOf(n: AstNode, src: string): Atom | null {
  const node = bare(n);
  const text = (m: AstNode) => oneLine(src.slice(bare(m).start, bare(m).end));
  if (node?.type === 'BinaryExpression' && /^[!=]==?$/.test(node.operator)) {
    const literal = [node.left, node.right].find(
      (side) => isString(side) && TIER_IDS.includes(side.value),
    );
    if (!literal) return null;
    const equal = node.operator.startsWith('=');
    return {
      subject: text(literal === node.left ? node.right : node.left),
      selects: [literal.value],
      test: (tier) => (tier === literal.value) === equal,
      standalone: false,
      node,
    };
  }
  if (node?.type !== 'CallExpression' || node.arguments.length !== 1) return null;
  const callee = bare(node.callee);
  if (callee?.type !== 'MemberExpression' || callee.computed) return null;
  const method = callee.property?.name;
  const [arg] = node.arguments;
  if ((method === 'startsWith' || method === 'endsWith') && isString(arg)) {
    const test = (tier: string) =>
      method === 'startsWith' ? tier.startsWith(arg.value) : tier.endsWith(arg.value);
    const selects = TIER_IDS.filter(test);
    // `rel.startsWith('k8s/')` selects no tier: a path, not a mode.
    if (selects.length === 0) return null;
    return { subject: text(callee.object), selects, test, standalone: true, node };
  }
  const list = bare(callee.object);
  if (method === 'includes' && list?.type === 'ArrayExpression') {
    if (!list.elements.every(isString)) return null;
    const ids: string[] = list.elements.map((el: AstNode) => el.value);
    const selects = TIER_IDS.filter((tier) => ids.includes(tier));
    if (selects.length === 0) return null;
    return {
      subject: text(arg),
      selects,
      test: (tier) => ids.includes(tier),
      standalone: true,
      node,
    };
  }
  return null;
}

/** A value that is no tier id: what `tierOrNull` or a sentinel can hand a predicate. */
const NO_TIER = 'no-such-tier';

/**
 * The registry predicate `test` equals for every tier id, or null.
 *
 * On the four tier ids isK8sTier and !isComposeTier are one answer, so the
 * name given is the one that also agrees on a value that is no tier id: the
 * registry call that can stand where the expression is written. When none
 * agrees there, the name says so (`on tier ids only`).
 */
function sameAs(test: (tier: string) => boolean): string | null {
  const equal = REGISTRY_ANSWERS.filter(({ answer }) =>
    TIER_IDS.every((tier) => answer(tier) === test(tier)),
  );
  if (equal.length === 0) return null;
  const exact = equal.find(({ answer }) => answer(NO_TIER) === test(NO_TIER));
  return exact ? exact.name : `${equal[0].name}, on tier ids only`;
}

/** Every hand-written tier predicate in one file's text. */
function handWrittenPredicates(file: string, src: string): Found[] {
  const ast = parseAst(src, { lang: file.endsWith('.ts') ? 'ts' : 'js' } as never);
  const found: Found[] = [];
  const inChain = new Set<AstNode>();

  walkAst(ast, (n, ancestors) => {
    if (n.type !== 'LogicalExpression' || (n.operator !== '||' && n.operator !== '&&')) return;
    // Only the top of a chain: `a || b || c` is one chain, not two.
    const parent = ancestors.at(-1);
    if (parent?.type === 'LogicalExpression' && parent.operator === n.operator) return;
    const operands: AstNode[] = [];
    const flatten = (m: AstNode) => {
      const inner = bare(m);
      if (inner?.type === 'LogicalExpression' && inner.operator === n.operator) {
        flatten(inner.left);
        flatten(inner.right);
      } else {
        operands.push(m);
      }
    };
    flatten(n);
    const bySubject = new Map<string, Atom[]>();
    for (const operand of operands) {
      const atom = atomOf(operand, src);
      if (atom) bySubject.set(atom.subject, [...(bySubject.get(atom.subject) ?? []), atom]);
    }
    for (const atoms of bySubject.values()) {
      if (atoms.length < 2 || new Set(atoms.flatMap((a) => a.selects)).size < 2) continue;
      for (const atom of atoms) inChain.add(atom.node);
      const test = (tier: string) =>
        n.operator === '||' ? atoms.some((a) => a.test(tier)) : atoms.every((a) => a.test(tier));
      found.push({
        file,
        text: atoms
          .map((a) => oneLine(src.slice(a.node.start, a.node.end)))
          .join(` ${n.operator} `),
        same: sameAs(test),
      });
    }
  });

  walkAst(ast, (n) => {
    if (n.type !== 'CallExpression' || inChain.has(n)) return;
    const atom = atomOf(n, src);
    if (!atom?.standalone || atom.selects.length < 2) return;
    found.push({ file, text: oneLine(src.slice(n.start, n.end)), same: sameAs(atom.test) });
  });

  return found;
}

const line = (f: Found) => `${f.file}: ${f.text}`;

/** Every hand-written tier predicate in src/ and the e2e harness, outside the registry. */
function census(): Found[] {
  const files = [
    ...sourceFiles(`${REPO_ROOT}/src`, {
      exts: ['.js'],
      skip: ['node_modules'],
      relativeTo: REPO_ROOT,
    }),
    ...sourceFiles(`${REPO_ROOT}/tests/e2e`, {
      exts: ['.ts'],
      skip: ['node_modules'],
      relativeTo: REPO_ROOT,
    }),
  ].filter((file) => file !== REGISTRY);
  return files.flatMap((file) => handWrittenPredicates(file, readRepoFile(file)));
}

describe('the census reads the shapes it is for', () => {
  const read = (text: string, file = 'x.js') =>
    handWrittenPredicates(file, text).map((f) => `${f.text} = ${f.same}`);

  it('names the registry predicate a hand-written one equals, negated or not', () => {
    expect(
      read(
        [
          "const a = tier === 'compose-ha' || tier === 'k8s-ha';",
          "if (tier !== 'k8s' && tier !== 'k8s-ha') stop();",
          "const b = cfg.mode.startsWith('compose');",
          "const c = mode.endsWith('-ha');",
          "const d = ['k8s', 'k8s-ha'].includes(env?.tier);",
          "const e = 'compose' === t || t === 'compose-ha' || other;",
          "if (kind !== 'compose' && kind !== 'k8s') refuse();",
        ].join('\n'),
      ),
    ).toEqual([
      "tier === 'compose-ha' || tier === 'k8s-ha' = isHATier",
      "tier !== 'k8s' && tier !== 'k8s-ha' = !isK8sTier",
      "'compose' === t || t === 'compose-ha' = isComposeTier",
      // A value that is neither is refused here and is no HA tier there.
      "kind !== 'compose' && kind !== 'k8s' = isHATier, on tier ids only",
      "cfg.mode.startsWith('compose') = isComposeTier",
      "mode.endsWith('-ha') = isHATier",
      "['k8s', 'k8s-ha'].includes(env?.tier) = isK8sTier",
    ]);
  });

  it('reads TypeScript, and through `as` and `!`', () => {
    expect(
      read(
        "const f = (mode: DeployMode) => (mode as string) === 'k8s' || mode! === 'k8s-ha';",
        'x.ts',
      ),
    ).toEqual(["(mode as string) === 'k8s' || mode! === 'k8s-ha' = isK8sTier"]);
  });

  it('says so when one answers like no registry predicate', () => {
    expect(read("const odd = tier === 'compose' || tier === 'k8s-ha';")).toEqual([
      "tier === 'compose' || tier === 'k8s-ha' = null",
    ]);
  });

  it('passes over one tier named alone, two values, a registry call and a path', () => {
    expect(
      read(
        [
          "if (tier === 'compose-ha') a();",
          "const b = tier === 'compose-ha' || (isK8sTier(tier) && secondaryRegion);",
          "const c = mode === 'k8s' || kind === 'k8s-ha';",
          "const d = rel.startsWith('k8s/') || target.startsWith('k8s.io/');",
          "const e = mode.startsWith('compose-');",
          'const f = isHATier(tier) || isComposeTier(tier);',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

describe('a tier predicate is written once, in the registry', () => {
  const found = census();

  it('every hand-written one answers as a registry predicate for every tier id', () => {
    expect(found.filter((f) => f.same === null).map(line)).toEqual([]);
  });

  it('and HAND_WRITTEN lists every one', () => {
    expect(
      found
        .map((f) => `${line(f)} = ${f.same}`)
        .filter((entry) => !entry.startsWith(`${REPLACED_ELSEWHERE} = `))
        .sort(),
    ).toEqual([...HAND_WRITTEN].sort());
  });
});
