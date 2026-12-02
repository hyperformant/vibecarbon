/**
 * Census: a test of which tiers something applies to is written once, in the
 * tier registry (isHATier, isComposeTier, isK8sTier, hasWriteFence in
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
 * Three rules:
 *   1. Every one found, anywhere in src/ and tests/e2e/, answers exactly as a
 *      registry predicate (or its negation) for every tier id the registry
 *      knows. This is the proof that replacing it changes nothing.
 *   2. HAND_WRITTEN lists every one there is, so a new one fails here until
 *      it calls the registry or is listed with its reason.
 *   3. NAMED holds the number of comparisons with one tier id in each src/
 *      file, so a new one fails here until a registry trait states it or the
 *      count is raised for a branch that really is about that one tier.
 */
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  hasWriteFence,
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
  { name: 'hasWriteFence', answer: hasWriteFence },
].flatMap(({ name, answer }) => [
  { name, answer },
  { name: `!${name}`, answer: (tier: string) => !answer(tier) },
]);

/**
 * Every hand-written tier predicate, as `file: the predicate = the registry
 * predicate it equals for every tier id`. One line per occurrence, and one
 * that stays says why above it.
 */
const HAND_WRITTEN: readonly string[] = [
  // Stays: a check of an argument, not a class of tiers. The function takes
  // 'compose' or 'k8s' and throws on anything else, a value that is no tier
  // id included, where isHATier would answer false and let it through.
  "src/lib/walg/post-promote-backup.js: tier !== 'compose' && tier !== 'k8s' = isHATier, on tier ids only",
  // Stays for now: tests/unit/e2e/verify-scale-dns-pin.test.ts pins this line
  // of postScaleResolutionPin by its text, and the replacement was made with
  // every existing test untouched. Change the two together.
  "tests/e2e/scenarios/_run-lifecycle.ts: config.mode.startsWith('compose') = isComposeTier",
];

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

/**
 * One file's text: every hand-written tier predicate in it (`found`), and every
 * comparison of a value with one tier id outside them (`named`, rule 3):
 * `tier === 'compose-ha'`, and `kind === 'k8s'` too, since 'compose' and 'k8s'
 * are also the runtime names (runtimeOf).
 */
function scan(file: string, src: string): { found: Found[]; named: string[] } {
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

  const named: string[] = [];
  walkAst(ast, (n) => {
    if (inChain.has(n)) return;
    const atom = atomOf(n, src);
    if (n.type === 'BinaryExpression' && atom) named.push(oneLine(src.slice(n.start, n.end)));
    if (n.type !== 'CallExpression' || !atom?.standalone || atom.selects.length < 2) return;
    found.push({ file, text: oneLine(src.slice(n.start, n.end)), same: sameAs(atom.test) });
  });

  return { found, named };
}

/** Every hand-written tier predicate in one file's text. */
const handWrittenPredicates = (file: string, src: string): Found[] => scan(file, src).found;

const line = (f: Found) => `${f.file}: ${f.text}`;

/**
 * How many comparisons name one tier id, per src/ file (rule 3). What is left
 * is about that one tier: its own plan and deploy branch, its own record shape
 * (compose-ha's servers[] pair, k8s-ha's ha.primary/ha.standby), a step only it
 * runs, or a runtime kind a target carries. A comparison a trait states (HA,
 * the runtime, the write fence) asks the registry instead.
 */
const NAMED: Readonly<Record<string, number>> = {
  'src/destroy.js': 1,
  'src/failover.js': 2,
  'src/lib/cli/resolve-primary.js': 1,
  'src/lib/deploy/compose/ha-role-swap.js': 2,
  'src/lib/deploy/k8s/gitops-deploy.js': 1,
  'src/lib/deploy/orchestrator.js': 10,
  'src/lib/deploy/plan/deploy-plan.js': 4,
  'src/lib/deploy/plan/destroy-plan.js': 2,
  'src/lib/deploy/prompts.js': 1,
  'src/lib/deploy/walg-role.js': 1,
  'src/lib/destroy/preview.js': 2,
  'src/lib/destroy/server-naming.js': 1,
  'src/lib/env-identity.js': 1,
  'src/lib/iac/resize-stall.js': 1,
  'src/lib/kubeconfig.js': 2,
  'src/lib/status/host-states.js': 1,
  'src/lib/status/remote-containers.js': 2,
  'src/lib/update/execute.js': 1,
  'src/lib/update/inspect.js': 4,
  'src/lib/update/inventory.js': 3,
  'src/lib/update/plan.js': 2,
  'src/lib/walg/post-promote-backup.js': 1,
  'src/restore.js': 2,
  'src/scale.js': 1,
  'src/status.js': 1,
};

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
          "const g = t === 'compose' || t === 'compose-ha' || t === 'k8s-ha';",
        ].join('\n'),
      ),
    ).toEqual([
      "tier === 'compose-ha' || tier === 'k8s-ha' = isHATier",
      "tier !== 'k8s' && tier !== 'k8s-ha' = !isK8sTier",
      "'compose' === t || t === 'compose-ha' = isComposeTier",
      // A value that is neither is refused here and is no HA tier there.
      "kind !== 'compose' && kind !== 'k8s' = isHATier, on tier ids only",
      "t === 'compose' || t === 'compose-ha' || t === 'k8s-ha' = hasWriteFence",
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

  it('counts each comparison with one tier id outside a predicate, a runtime kind too', () => {
    expect(
      scan(
        'x.js',
        [
          "if (tier === 'compose-ha') a();",
          "const b = 'k8s-ha' !== t && ready;",
          "const c = target.kind === 'k8s' ? 'pods' : 'containers';",
          "if (tier !== 'k8s' && tier !== 'k8s-ha') stop();",
          "const d = role === 'master' || runtimeOf(tier) == null;",
          "const e = cfg.mode.startsWith('compose');",
        ].join('\n'),
      ).named,
    ).toEqual(["tier === 'compose-ha'", "'k8s-ha' !== t", "target.kind === 'k8s'"]);
  });
});

describe('a tier predicate is written once, in the registry', () => {
  const found = census();

  it('every hand-written one answers as a registry predicate for every tier id', () => {
    expect(found.filter((f) => f.same === null).map(line)).toEqual([]);
  });

  it('and HAND_WRITTEN lists every one', () => {
    expect(found.map((f) => `${line(f)} = ${f.same}`).sort()).toEqual([...HAND_WRITTEN].sort());
  });
});

describe('a comparison names one tier only where it is about that tier', () => {
  it('NAMED holds the count of each src/ file', () => {
    const counts: Record<string, number> = {};
    for (const file of sourceFiles(`${REPO_ROOT}/src`, {
      exts: ['.js'],
      skip: ['node_modules'],
      relativeTo: REPO_ROOT,
    })) {
      if (file === REGISTRY) continue;
      const n = scan(file, readRepoFile(file)).named.length;
      if (n > 0) counts[file] = n;
    }
    expect(counts).toEqual(NAMED);
  });
});
