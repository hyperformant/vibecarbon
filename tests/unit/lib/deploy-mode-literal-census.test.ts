/**
 * Census: an environment's mode is read through the tier registry, and a test
 * builds only the records the CLI writes.
 *
 * The CLI records `deployMode` as `compose`, `compose-ha` or `kubernetes`, and
 * k8s-ha as `kubernetes` plus `ha.enabled` (RECORDED_DEPLOY_MODES in
 * src/lib/deploy/tier-registry.js). `configure cicd` checked
 * `deployMode === 'k8s-ha'`, a value no deploy writes, so it took every real
 * k8s-ha environment for one cluster and never found either kubeconfig; its
 * tests passed because they built that same unwritable record (proof run 2,
 * 2026-12-01). `status` had the same miss through an alias
 * (`mode === 'kubernetes-ha'`).
 *
 * Rules, read from the code (vite's parseAst), so a comment never counts:
 *   1. In src/ and scripts/, outside tier-registry.js, nothing compares a
 *      `deployMode` (an identifier or a `.deployMode` read, a call on one
 *      such as `.toLowerCase()`, or a name bound from one, followed through
 *      every alias to a fixed point: `const`, `let` then `=`, a destructure,
 *      a parameter default) with anything but `undefined` or `null`: no
 *      `===`/`!==`/`==`/`!=` with a string or a named constant, no `case`,
 *      no `.includes(deployMode)`, `.has(deployMode)`, `.indexOf(deployMode)`
 *      or `/re/.test(deployMode)`, no `deployMode.startsWith(...)`, and no
 *      lookup keyed by it (`SIDES[deployMode]`). Read the tier (resolveTier,
 *      tierOrNull, the is*Tier predicates) instead.
 *   2. A `tier` (an identifier or a `.tier` read) is never compared with a
 *      mode string that is not a tier id (`kubernetes`, `kubernetes-ha`), so
 *      a mode never stands in for a tier.
 *   3. In tests/, a `deployMode:` written as a string is one the CLI records,
 *      and a comparison of a `deployMode` with a string names one too.
 *      tests/_shared/recorded-env.ts builds the record for a tier. The
 *      exceptions below are the tests of a refusal of a value no deploy
 *      writes, each with its reason.
 *   4. In tests/, an object written with a `deployMode` is a record some tier
 *      writes: one with a `secondaryRegion` (only an HA deploy records it)
 *      names its mode as a string, and on `kubernetes` carries
 *      `ha: { enabled: true }` beside it, else it reads as one cluster with a
 *      standby region no deploy leaves (k8s-ha-failover-mixed-types built
 *      that); a `compose` record has no `ha`. A k8s-ha record
 *      (`kubernetes` with `ha: { enabled: true }`) has its `secondaryRegion`,
 *      as every k8s-ha deploy records it, unless a spread may bring it. A
 *      boolean `ha` is a gathered config's (resolveDeployMode returns
 *      `{ deployMode, ha: true }`), never a record's: one beside a field only
 *      a record carries (`status`, `deployedAt`, `servers`, `backup`) is
 *      refused. recordedEnv builds them right.
 *   5. In src/ and scripts/, outside tier-registry.js, nothing is compared
 *      with a mode string that is not a tier id (`kubernetes`,
 *      `kubernetes-ha`), whatever it holds: no `===`/`!==`/`==`/`!=`, no
 *      `case`, no string test or lookup called with one
 *      (`x.includes('kubernetes')`), no searched list holding one
 *      (`['kubernetes'].includes(x)`, `new Set(['kubernetes-ha'])`). Rule 1
 *      follows a `deployMode` through the names it reaches; this one follows
 *      nothing, so a helper (`(m) => m === 'kubernetes-ha'`), a template
 *      literal or a destructure can't carry a mode past it. `compose-ha` is
 *      a tier id too, so a tier may be compared with it. The exceptions
 *      below compare a string that is not a mode, each with its reason.
 */
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { RECORDED_DEPLOY_MODES, TIERS } from '../../../src/lib/deploy/tier-registry.js';
import { type AstNode, walkAst } from '../../_shared/ast-walk.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

const REGISTRY = 'src/lib/deploy/tier-registry.js';

/**
 * The mode strings that are not tier ids: what a record, the picker or an old
 * fixture calls a mode where a tier id belongs. A `tier` holds a tier id or a
 * sentinel of its own (destroy's `unrecorded`), never one of these.
 */
const MODE_STRINGS = [...RECORDED_DEPLOY_MODES, 'kubernetes-ha'].filter(
  (mode) => !(TIERS as readonly string[]).includes(mode),
);

/** Test files that write a `deployMode` no deploy records, on purpose, and why. */
const UNRECORDED_ALLOWED: ReadonlyArray<{ file: string; value: string; why: string }> = [
  {
    file: 'tests/unit/lib/deploy/tier-registry.test.ts',
    value: 'swarm',
    why: 'resolveTier throws on a mode it does not know',
  },
  {
    file: 'tests/unit/destroy/plan-destroy-targets.test.ts',
    value: 'nope',
    why: 'destroy refuses a record whose mode it cannot plan',
  },
  {
    file: 'tests/unit/lib/recorded-env.test.ts',
    value: 'k8s-ha',
    why: 'recordedEnv overrides a deployMode handed to it',
  },
];

/** Test objects rule 4 reads as a record that are not one, and why. */
const SHAPE_ALLOWED: ReadonlyArray<{ file: string; shape: string; why: string }> = [
  {
    file: 'tests/_shared/recorded-env.ts',
    shape: 'k8s-ha with no standby region',
    why: "recordedEnv's tier table, not a record: the helper adds the standby region to each k8s-ha record it builds",
  },
];

/** Source files that compare a mode string as something other than a mode, and why. */
const MODE_STRING_ALLOWED: ReadonlyArray<{ file: string; value: string; why: string }> = [
  {
    file: 'src/lib/version-channel.js',
    value: 'kubernetes',
    why: "the version channel's group of Kubernetes images (channel.json), not a mode",
  },
];

// One parse per file text: the rules each read the same ~2,000 files.
const parsed = new Map<string, AstNode>();
const parse = (path: string, text: string): AstNode => {
  const lang = path.endsWith('.ts') ? 'ts' : 'js';
  const key = `${lang}:${text}`;
  let ast = parsed.get(key);
  if (!ast) {
    ast = parseAst(text, { lang } as never);
    parsed.set(key, ast);
  }
  return ast;
};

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

function memberName(n: AstNode): string | null {
  if (n?.type !== 'MemberExpression') return null;
  if (!n.computed && n.property?.type === 'Identifier') return n.property.name;
  if (n.computed && n.property?.type === 'Literal' && typeof n.property.value === 'string') {
    return n.property.value;
  }
  return null;
}

function stringOf(n: AstNode): string | null {
  const node = bare(n);
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

/**
 * Whether `n` reads the field `field` (`field`, `x.field`, `x?.field`, or a
 * name in `aliases`), also as either side of `a || b` / `a ?? b`, the
 * branches of `c ? a : b`, and a method called on one (`mode.toLowerCase()`,
 * `String(mode)` is a call on nothing and passes).
 */
function reads(n: AstNode, field: string, aliases: ReadonlySet<string>): boolean {
  const node = bare(n);
  if (!node) return false;
  if (node.type === 'Identifier') return node.name === field || aliases.has(node.name);
  if (node.type === 'MemberExpression') {
    return memberName(node) === field;
  }
  if (node.type === 'LogicalExpression') {
    return reads(node.left, field, aliases) || reads(node.right, field, aliases);
  }
  if (node.type === 'ConditionalExpression') {
    return reads(node.consequent, field, aliases) || reads(node.alternate, field, aliases);
  }
  if (node.type === 'CallExpression') {
    const callee = bare(node.callee);
    return callee?.type === 'MemberExpression' && reads(callee.object, field, aliases);
  }
  return false;
}

/**
 * The parameters of each function the file names (`function f(a) {}`,
 * `const f = (a) => ...`, `const f = function (a) {}`), by its name: the
 * name each takes at each position, or null for one that is not a plain
 * name (a pattern, a rest).
 */
function paramsByName(ast: AstNode): Map<string, Array<string | null>> {
  const fns = new Map<string, Array<string | null>>();
  const names = (params: AstNode[]) =>
    params.map((param) => {
      const plain = param?.type === 'AssignmentPattern' ? param.left : param;
      return plain?.type === 'Identifier' ? plain.name : null;
    });
  walkAst(ast, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id?.name) fns.set(n.id.name, names(n.params));
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') {
      const init = bare(n.init);
      if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') {
        fns.set(n.id.name, names(init.params));
      }
    }
  });
  return fns;
}

/**
 * Names bound from a `deployMode` read, followed to a fixed point:
 * `const mode = cfg.deployMode || 'x'`, then `const m = mode`; `m =
 * cfg.deployMode`; `{ deployMode: mode } = cfg`; `(mode = cfg.deployMode) =>`;
 * and the parameter of a function this file names that a call hands one to
 * (`const isHa = (m) => ...; isHa(cfg.deployMode)` binds `m`).
 */
function aliasesOf(ast: AstNode, field: string): Set<string> {
  const names = new Set<string>();
  const fns = paramsByName(ast);
  let size = -1;
  while (names.size !== size) {
    size = names.size;
    walkAst(ast, (n, ancestors) => {
      if (n.type === 'CallExpression' && bare(n.callee)?.type === 'Identifier') {
        const params = fns.get(bare(n.callee).name);
        n.arguments.forEach((arg: AstNode, i: number) => {
          const param = params?.[i];
          if (param && reads(arg, field, names)) names.add(param);
        });
      }
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init) {
        if (reads(n.init, field, names)) names.add(n.id.name);
      }
      if (n.type === 'AssignmentExpression' && n.left?.type === 'Identifier') {
        if (reads(n.right, field, names)) names.add(n.left.name);
      }
      if (n.type === 'AssignmentPattern' && n.left?.type === 'Identifier') {
        if (reads(n.right, field, names)) names.add(n.left.name);
      }
      // A destructure only: `{ deployMode: tier }` in an object literal writes
      // the field, it does not read it.
      const parent = ancestors[ancestors.length - 1];
      if (n.type === 'Property' && parent?.type === 'ObjectPattern') {
        const key = n.key?.type === 'Identifier' ? n.key.name : n.key?.value;
        const value = n.value?.type === 'AssignmentPattern' ? n.value.left : n.value;
        if (key === field && value?.type === 'Identifier' && value.name !== field) {
          names.add(value.name);
        }
      }
    });
  }
  return names;
}

/** `undefined` or `null`: the one thing a deployMode may be compared with (is there one). */
function isNothing(n: AstNode): boolean {
  const node = bare(n);
  return (
    (node?.type === 'Identifier' && node.name === 'undefined') ||
    (node?.type === 'Literal' && node.value === null && !node.regex) ||
    (node?.type === 'UnaryExpression' && node.operator === 'void')
  );
}

/** What `n` is, for a hit: a string as itself, anything else as its source. */
function shown(text: string, n: AstNode): string {
  const value = stringOf(n);
  if (value !== null) return value;
  return `<${text.slice(n.start, n.end).replace(/\s+/g, ' ')}>`;
}

const LOOKUPS = new Set([
  'includes',
  'has',
  'indexOf',
  'lastIndexOf',
  'test',
  'get',
  'hasOwn',
  'hasOwnProperty',
]);

/**
 * Rule 1's reading: each comparison of a `field` read with anything but
 * nothing, and each lookup keyed by one, as `line: 'value'` (`<source>` for
 * what is not a string).
 */
function modeDecisions(path: string, text: string, field: string): string[] {
  // Every rule reads the field by name: a file without it holds no hit, so is not parsed.
  if (!text.includes(field)) return [];
  const ast = parse(path, text);
  const aliases = aliasesOf(ast, field);
  const lineOf = (pos: number) => text.slice(0, pos).split('\n').length;
  const hits: string[] = [];
  const hit = (node: AstNode, value: string) => hits.push(`${lineOf(node.start)}: '${value}'`);
  walkAst(ast, (n) => {
    if (n.type === 'BinaryExpression' && COMPARE.has(n.operator)) {
      for (const [a, b] of [
        [n.left, n.right],
        [n.right, n.left],
      ] as Array<[AstNode, AstNode]>) {
        if (reads(a, field, aliases) && !isNothing(b)) hit(n, shown(text, b));
      }
    }
    // `cfg.deployMode in MAP`: a lookup keyed by it.
    if (n.type === 'BinaryExpression' && n.operator === 'in' && reads(n.left, field, aliases)) {
      hit(n, '<in>');
    }
    if (n.type === 'SwitchStatement' && reads(n.discriminant, field, aliases)) {
      for (const c of n.cases) if (c.test && !isNothing(c.test)) hit(c, shown(text, c.test));
    }
    if (n.type === 'CallExpression') {
      const callee = bare(n.callee);
      const method = memberName(callee);
      if (
        method &&
        LOOKUPS.has(method) &&
        n.arguments.some((a: AstNode) => reads(a, field, aliases))
      ) {
        hit(n, `<${method}>`);
      }
      if (method && STRING_TESTS.has(method) && reads(callee.object, field, aliases)) {
        hit(n, stringOf(n.arguments[0]) ?? `<${method}>`);
      }
    }
    if (n.type === 'MemberExpression' && n.computed && reads(n.property, field, aliases)) {
      hit(n, '<lookup>');
    }
  });
  return hits;
}

const COMPARE = new Set(['===', '!==', '==', '!=']);
const STRING_TESTS = new Set(['startsWith', 'endsWith', 'includes', 'match', 'localeCompare']);

/** Each string `field` is compared with in `text`, as `line: 'value'`. */
function comparedStrings(path: string, text: string, field: string): string[] {
  if (!text.includes(field)) return [];
  const ast = parse(path, text);
  const aliases = aliasesOf(ast, field);
  const lineOf = (pos: number) => text.slice(0, pos).split('\n').length;
  const hits: string[] = [];
  const hit = (node: AstNode, value: string) => hits.push(`${lineOf(node.start)}: '${value}'`);
  walkAst(ast, (n) => {
    if (n.type === 'BinaryExpression' && COMPARE.has(n.operator)) {
      const pairs: Array<[AstNode, AstNode]> = [
        [n.left, n.right],
        [n.right, n.left],
      ];
      for (const [a, b] of pairs) {
        const value = stringOf(b);
        if (value !== null && reads(a, field, aliases)) hit(n, value);
      }
    }
    if (n.type === 'SwitchStatement' && reads(n.discriminant, field, aliases)) {
      for (const c of n.cases) {
        const value = c.test ? stringOf(c.test) : null;
        if (value !== null) hit(c, value);
      }
    }
    if (n.type === 'CallExpression') {
      const callee = bare(n.callee);
      const method = memberName(callee);
      // ['a', 'b'].includes(deployMode)
      if (
        method === 'includes' &&
        bare(callee.object)?.type === 'ArrayExpression' &&
        n.arguments.some((arg: AstNode) => reads(arg, field, aliases))
      ) {
        for (const el of bare(callee.object).elements) {
          const value = el ? stringOf(el) : null;
          if (value !== null) hit(n, value);
        }
      }
      // deployMode.startsWith('k8s')
      if (method && STRING_TESTS.has(method) && reads(callee.object, field, aliases)) {
        hit(n, stringOf(n.arguments[0]) ?? `<${method}>`);
      }
    }
  });
  return hits;
}

/**
 * Rule 5's reading, which follows no data: each comparison with a string in
 * `modes`, each `case` of one, each string test or lookup called with one,
 * and each list holding one that is searched (`[...].includes(x)`,
 * `new Set([...])`), as `line: 'value'`.
 */
function modeStringUses(path: string, text: string, modes: readonly string[]): string[] {
  if (!modes.some((m) => text.includes(m))) return [];
  const ast = parse(path, text);
  const lineOf = (pos: number) => text.slice(0, pos).split('\n').length;
  const hits: string[] = [];
  const mode = (n: AstNode) => {
    const value = n ? stringOf(n) : null;
    return value !== null && modes.includes(value) ? value : null;
  };
  const hit = (node: AstNode, value: string) => hits.push(`${lineOf(node.start)}: '${value}'`);
  const listed = (list: AstNode, at: AstNode) => {
    if (bare(list)?.type !== 'ArrayExpression') return;
    for (const el of bare(list).elements) {
      const value = mode(el);
      if (value) hit(at, value);
    }
  };
  walkAst(ast, (n) => {
    if (n.type === 'BinaryExpression' && COMPARE.has(n.operator)) {
      for (const side of [n.left, n.right]) {
        const value = mode(side);
        if (value) hit(n, value);
      }
    }
    if (n.type === 'SwitchCase' && n.test) {
      const value = mode(n.test);
      if (value) hit(n, value);
    }
    if (n.type === 'CallExpression') {
      const callee = bare(n.callee);
      const method = memberName(callee);
      if (method && (LOOKUPS.has(method) || STRING_TESTS.has(method))) {
        for (const arg of n.arguments) {
          const value = mode(arg);
          if (value) hit(n, value);
        }
        listed(callee.object, n);
      }
    }
    if (n.type === 'NewExpression' && bare(n.callee)?.name === 'Set') listed(n.arguments[0], n);
  });
  return hits;
}

/** Each `deployMode: '<string>'` written in `text`, as `line: 'value'`. */
function writtenModes(path: string, text: string): string[] {
  if (!text.includes('deployMode')) return [];
  const ast = parse(path, text);
  const lineOf = (pos: number) => text.slice(0, pos).split('\n').length;
  const hits: string[] = [];
  walkAst(ast, (n) => {
    if (n.type !== 'Property') return;
    const key = n.key?.type === 'Identifier' ? n.key.name : n.key?.value;
    if (key !== 'deployMode') return;
    const value = stringOf(n.value);
    if (value !== null) hits.push(`${lineOf(n.start)}: '${value}'`);
  });
  return hits;
}

/**
 * Rule 4: each object a test writes with a `deployMode` that no tier writes
 * in that shape, as `line: why`.
 */
function wrongShapes(path: string, text: string): string[] {
  if (!text.includes('deployMode')) return [];
  const ast = parse(path, text);
  const lineOf = (pos: number) => text.slice(0, pos).split('\n').length;
  const hits: string[] = [];
  const keyOf = (prop: AstNode) =>
    prop.type === 'Property'
      ? prop.key?.type === 'Identifier'
        ? prop.key.name
        : prop.key?.value
      : null;
  walkAst(ast, (n) => {
    if (n.type !== 'ObjectExpression') return;
    const props = new Map<string, AstNode>();
    for (const prop of n.properties) {
      const key = keyOf(prop);
      if (typeof key === 'string') props.set(key, prop.value);
    }
    if (!props.has('deployMode')) return;
    // A spread may bring any field, so a field missing here may be there.
    const spread = n.properties.some((prop: AstNode) => prop.type === 'SpreadElement');
    const mode = stringOf(props.get('deployMode') as AstNode);
    // What `ha` says, where the literal shows it: on (`true`, or an object
    // with `enabled: true`), off (absent, `false`, an object without it), or
    // unknown (a variable: a gathered config's boolean, not a record).
    const ha = props.has('ha') ? bare(props.get('ha') as AstNode) : null;
    const haOn =
      (ha?.type === 'Literal' && ha.value === true) ||
      (ha?.type === 'ObjectExpression' &&
        ha.properties.some(
          (prop: AstNode) => keyOf(prop) === 'enabled' && bare(prop.value)?.value === true,
        ));
    const haOff = !ha || ha.type === 'Literal' || ha.type === 'ObjectExpression' ? !haOn : false;
    const at = lineOf(n.start);
    if (props.has('secondaryRegion') && mode === null) {
      hits.push(`${at}: a standby region with a deployMode named by a variable`);
    }
    if (props.has('secondaryRegion') && mode === 'kubernetes' && haOff) {
      hits.push(`${at}: kubernetes with a standby region and no ha.enabled`);
    }
    if (mode === 'compose' && haOn) hits.push(`${at}: compose with ha.enabled`);
    if (
      mode === 'kubernetes' &&
      haOn &&
      ha?.type === 'ObjectExpression' &&
      !props.has('secondaryRegion') &&
      !spread
    ) {
      hits.push(`${at}: k8s-ha with no standby region`);
    }
    // A k8s-ha record's top-level regions are its sides' (a failover swaps
    // both together, failover.js): the standby's region is secondaryRegion.
    // Not a `status: 'deploying'` one: a redeploy after a failover that passes
    // the ORIGINAL region flags saves a skeleton with those flags beside the
    // promoted sides, and a deploy that stops early leaves it on disk. The
    // final save puts them right (orchestrator.js), so only a finished record
    // is held to this.
    const deploying =
      props.has('status') && stringOf(props.get('status') as AstNode) === 'deploying';
    if (mode === 'kubernetes' && haOn && ha?.type === 'ObjectExpression' && !deploying) {
      const side = (name: string) => {
        const prop = ha.properties.find((p: AstNode) => keyOf(p) === name);
        const value = prop ? bare(prop.value) : null;
        if (value?.type !== 'ObjectExpression') return null;
        const region = value.properties.find((p: AstNode) => keyOf(p) === 'region');
        return region ? stringOf(region.value) : null;
      };
      const top = (name: string) => (props.has(name) ? stringOf(props.get(name) as AstNode) : null);
      for (const [field, name] of [
        ['secondaryRegion', 'standby'],
        ['region', 'primary'],
      ] as const) {
        const [mine, theirs] = [top(field), side(name)];
        if (mine && theirs && mine !== theirs) {
          hits.push(`${at}: k8s-ha whose ${field} is not ha.${name}'s region`);
        }
      }
    }
    if (
      ha?.type === 'Literal' &&
      typeof ha.value === 'boolean' &&
      RECORD_ONLY.some((key) => props.has(key))
    ) {
      hits.push(`${at}: a record with a boolean ha`);
    }
  });
  return hits;
}

/** Fields only an environment's record carries, never a gathered config. */
const RECORD_ONLY = ['status', 'deployedAt', 'servers', 'backup'];

const hitValue = (hit: string) => hit.slice(hit.indexOf("'") + 1, -1);

const codeFiles = (root: string) =>
  sourceFiles(`${REPO_ROOT}/${root}`, {
    exts: ['.js', '.mjs', '.ts'],
    skip: ['node_modules'],
    relativeTo: REPO_ROOT,
  });

const testFiles = () =>
  sourceFiles(`${REPO_ROOT}/tests`, {
    exts: ['.ts', '.js', '.mjs'],
    skip: ['node_modules', 'results'],
    skipDotDirs: true,
    relativeTo: REPO_ROOT,
  }).filter((path) => !path.split('/').pop()?.startsWith('.env'));

describe('the census reads the shapes it is for', () => {
  it('finds a comparison of a deployMode, through an alias, a switch and a list', () => {
    const text = [
      "const isHA = cfg?.deployMode === 'kubernetes-ha' || cfg.deployMode === 'k8s-ha';",
      "const mode = envConfig.deployMode || 'compose';",
      "if (mode === 'kubernetes-ha') go();",
      "const { deployMode: m2 } = cfg; if ('compose' !== m2) go();",
      "switch (deployMode) { case 'kubernetes': break; default: }",
      "if (['compose', 'compose-ha'].includes(cfg.deployMode)) go();",
      "if (deployMode.startsWith('k8s')) go();",
      "if (cfg['deployMode'] == `compose`) go();",
    ].join('\n');
    expect(comparedStrings('x.js', text, 'deployMode')).toEqual([
      "1: 'kubernetes-ha'",
      "1: 'k8s-ha'",
      "3: 'kubernetes-ha'",
      "4: 'compose'",
      "5: 'kubernetes'",
      "6: 'compose'",
      "6: 'compose-ha'",
      "7: 'k8s'",
      "8: 'compose'",
    ]);
  });

  it('rule 1 finds what a literal-only reading missed: a constant, a set, a lookup, a regex, aliases, a call', () => {
    const text = [
      "const K8S_HA = 'kubernetes-ha'; if (cfg.deployMode === K8S_HA) go();",
      "if (new Set(['compose']).has(cfg.deployMode)) go();",
      'const side = SIDES[cfg.deployMode];',
      'if (/-ha$/.test(cfg.deployMode)) go();',
      "const a = cfg.deployMode; const b = a; if (b === 'compose') go();",
      "let m; m = cfg.deployMode; if (m === 'compose') go();",
      "if (cfg.deployMode?.toLowerCase() === 'compose') go();",
      "function f(mode = cfg.deployMode) { return mode === 'compose'; }",
      'if (MODES.indexOf(cfg.deployMode) > 0) go();',
    ].join('\n');
    expect(modeDecisions('x.js', text, 'deployMode')).toEqual([
      "1: '<K8S_HA>'",
      "2: '<has>'",
      "3: '<lookup>'",
      "4: '<test>'",
      "5: 'compose'",
      "6: 'compose'",
      "7: 'compose'",
      "8: 'compose'",
      "9: '<indexOf>'",
    ]);
  });

  it('rule 1 follows a deployMode into the parameter of a function this file names', () => {
    const text = [
      "const isHa = (m) => m === 'k8s-ha'; if (isHa(cfg.deployMode)) go();",
      "const HA = 'kubernetes-ha'; function same(x, m) { return m === HA; } same(1, cfg.deployMode);",
      'const of = function (m) { return MAP[m]; }; of(cfg.deployMode);',
      // A parameter no call hands a deployMode to is not one (names are
      // read file-wide, as every alias is, so this one is named apart).
      "const other = (r) => r === 'x'; other(cfg.region);",
    ].join('\n');
    expect(modeDecisions('x.js', text, 'deployMode')).toEqual([
      "1: 'k8s-ha'",
      "2: '<HA>'",
      "3: '<lookup>'",
    ]);
  });

  it('rule 1 finds a lookup keyed by a deployMode with in or hasOwn', () => {
    const text = [
      'if (cfg.deployMode in MAP) go();',
      'if (Object.hasOwn(MAP, cfg.deployMode)) go();',
      'if (MAP.hasOwnProperty(cfg.deployMode)) go();',
    ].join('\n');
    expect(modeDecisions('x.js', text, 'deployMode')).toEqual([
      "1: '<in>'",
      "2: '<hasOwn>'",
      "3: '<hasOwnProperty>'",
    ]);
  });

  it('rule 5 finds a mode string however the mode reached it, and passes a tier id', () => {
    const text = [
      "const isHa = (m) => m === 'kubernetes-ha'; if (isHa(cfg.deployMode)) go();",
      "if (String(cfg.deployMode) === 'kubernetes') go();",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: sample source fed to the census
      "if (`${cfg.deployMode}` === 'kubernetes') go();",
      "const [m] = [cfg.deployMode]; if (m === 'kubernetes') go();",
      "if ({ m: cfg.deployMode }.m === 'kubernetes-ha') go();",
      "switch (x) { case 'kubernetes': break; default: }",
      "if (['compose', 'kubernetes'].includes(x)) go();",
      "if (new Set(['kubernetes-ha']).has(x)) go();",
      "if (x.startsWith('kubernetes')) go();",
      // A tier id, a record written, a string and a comment are not decisions.
      "if (tier === 'compose-ha' || tier === 'k8s-ha') go();",
      "const rec = { deployMode: 'kubernetes' }; // m === 'kubernetes'",
      'const help = "x === \'kubernetes\'";',
    ].join('\n');
    expect(modeStringUses('x.js', text, MODE_STRINGS)).toEqual([
      "1: 'kubernetes-ha'",
      "2: 'kubernetes'",
      "3: 'kubernetes'",
      "4: 'kubernetes'",
      "5: 'kubernetes-ha'",
      "6: 'kubernetes'",
      "7: 'kubernetes'",
      "8: 'kubernetes-ha'",
      "9: 'kubernetes'",
    ]);
  });

  it('rule 1 lets a deployMode be asked whether it is there', () => {
    const text = [
      'if (cfg.deployMode === undefined) skeleton();',
      'if (cfg.deployMode == null || cfg.deployMode !== void 0) go();',
      'if (!cfg.deployMode) go();',
      'const tier = tierOrNull({ deployMode: cfg.deployMode });',
    ].join('\n');
    expect(modeDecisions('x.js', text, 'deployMode')).toEqual([]);
  });

  it('rule 4 finds a record no tier writes', () => {
    const text = [
      "const a = { deployMode: 'kubernetes', secondaryRegion: 'hel1' };",
      "const b = { deployMode: 'kubernetes', secondaryRegion: 'hel1', ha: { enabled: true } };",
      "const c = { deployMode: mode, secondaryRegion: 'hel1' };",
      "const d = { deployMode: 'compose', ha: { enabled: true } };",
      "const e = { deployMode: 'compose-ha', secondaryRegion: 'hel1', ha: { enabled: true } };",
      "const f = { ...recordedEnv('k8s-ha'), secondaryRegion: 'hel1' };",
      // A compose scale's fence is a real compose record; a gathered config's `ha` is a boolean.
      "const g = { deployMode: 'compose', ha: { writeFence: MARKER } };",
      "const h = { deployMode: 'kubernetes', ha, secondaryRegion };",
      "const i = { deployMode: 'kubernetes', ha: false, secondaryRegion: 'hel1' };",
      // A k8s-ha record needs its standby region, unless a spread may bring it.
      "const j = { deployMode: 'kubernetes', ha: { enabled: true } };",
      "const k = { ...base, deployMode: 'kubernetes', ha: { enabled: true } };",
      // A boolean ha is a gathered config's, never beside a record's own fields.
      "const l = { deployMode: 'kubernetes', ha: true, secondaryRegion: 'hel1' };",
      "const m = { deployMode: 'kubernetes', ha: true, status: 'deployed', secondaryRegion: 'x' };",
      // Each side's region is the top-level one for it.
      "const n = { deployMode: 'kubernetes', secondaryRegion: 'hel1', ha: { enabled: true, standby: { region: 'fsn1' } } };",
      "const o = { deployMode: 'kubernetes', region: 'hel1', secondaryRegion: 'nbg1', ha: { enabled: true, primary: { region: 'nbg1' }, standby: { region: 'nbg1' } } };",
      "const p = { deployMode: 'kubernetes', region: 'nbg1', secondaryRegion: 'fsn1', ha: { enabled: true, primary: { region: 'nbg1' }, standby: { region: 'fsn1' } } };",
      // A skeleton a redeploy saves after a failover, with the original flags: not held to it.
      "const q = { deployMode: 'kubernetes', status: 'deploying', region: 'hel1', secondaryRegion: 'nbg1', ha: { enabled: true, primary: { region: 'nbg1' }, standby: { region: 'hel1' } } };",
      // The same record once it says it is deployed is.
      "const r = { deployMode: 'kubernetes', status: 'deployed', region: 'hel1', secondaryRegion: 'nbg1', ha: { enabled: true, primary: { region: 'nbg1' }, standby: { region: 'hel1' } } };",
    ].join('\n');
    expect(wrongShapes('x.ts', text)).toEqual([
      '1: kubernetes with a standby region and no ha.enabled',
      '3: a standby region with a deployMode named by a variable',
      '4: compose with ha.enabled',
      '9: kubernetes with a standby region and no ha.enabled',
      '10: k8s-ha with no standby region',
      '13: a record with a boolean ha',
      "14: k8s-ha whose secondaryRegion is not ha.standby's region",
      "15: k8s-ha whose region is not ha.primary's region",
      "18: k8s-ha whose secondaryRegion is not ha.standby's region",
      "18: k8s-ha whose region is not ha.primary's region",
    ]);
  });

  it('passes over a comment, a string, a read of the tier and a record it writes', () => {
    const text = [
      "// deployMode === 'k8s-ha' was the bug",
      'const help = "deployMode === \'kubernetes\'";',
      "if (tierOrNull(envConfig) === 'k8s-ha') go();",
      'if (isK8sTier(tierOrNull({ deployMode }))) go();',
      "const rec = { deployMode: tier }; if (tier === 'k8s-ha') go();",
    ].join('\n');
    expect(comparedStrings('x.js', text, 'deployMode')).toEqual([]);
  });

  it('finds a fixture that writes a deployMode, in any quoting', () => {
    const text = [
      "const a = { deployMode: 'k8s-ha' };",
      'const b = { \'deployMode\': "kubernetes" };',
      'const c = { deployMode: `compose` };',
      'const d = { deployMode: mode };',
    ].join('\n');
    expect(writtenModes('x.ts', text)).toEqual(["1: 'k8s-ha'", "2: 'kubernetes'", "3: 'compose'"]);
  });
});

describe('deployMode is read through the tier registry', () => {
  const files = [...codeFiles('src'), ...codeFiles('scripts')];

  it('scans the code that reads an environment record', () => {
    expect(files).toContain(REGISTRY);
    expect(files).toContain('src/lib/deploy/k8s/gitops-deploy.js');
    expect(files.length).toBeGreaterThan(200);
  });

  it('no file but the registry compares a deployMode with anything but nothing, or keys a lookup by it', () => {
    const found = files
      .filter((path) => path !== REGISTRY)
      .flatMap((path) =>
        modeDecisions(path, readRepoFile(path), 'deployMode').map((hit) => `${path}:${hit}`),
      );
    expect(found).toEqual([]);
  });

  it('no file but the registry compares anything with a mode string that is not a tier id', () => {
    const allowed = (path: string, value: string) =>
      MODE_STRING_ALLOWED.some((a) => a.file === path && a.value === value);
    const found = files
      .filter((path) => path !== REGISTRY)
      .flatMap((path) =>
        modeStringUses(path, readRepoFile(path), MODE_STRINGS)
          .filter((hit) => !allowed(path, hitValue(hit)))
          .map((hit) => `${path}:${hit}`),
      );
    expect(found).toEqual([]);
  });

  it('every rule 5 exception is still used, and names a mode string', () => {
    for (const { file, value } of MODE_STRING_ALLOWED) {
      expect(MODE_STRINGS, `${file}: '${value}'`).toContain(value);
      expect(
        modeStringUses(file, readRepoFile(file), MODE_STRINGS).map(hitValue),
        `${file} no longer compares '${value}': drop its exception`,
      ).toContain(value);
    }
  });

  it('a tier is never compared with a mode string', () => {
    const found = files.flatMap((path) =>
      comparedStrings(path, readRepoFile(path), 'tier')
        .filter((hit) => MODE_STRINGS.includes(hitValue(hit)))
        .map((hit) => `${path}:${hit}`),
    );
    expect(found).toEqual([]);
  });
});

describe('a test builds only the records the CLI writes', () => {
  const files = testFiles();
  const recorded = (value: string) => (RECORDED_DEPLOY_MODES as readonly string[]).includes(value);
  const allowed = (path: string, value: string) =>
    UNRECORDED_ALLOWED.some((a) => a.file === path && a.value === value);

  it('scans the tests', () => {
    expect(files).toContain('tests/unit/deploy/gitops-handover.test.ts');
    expect(files).toContain('tests/_shared/recorded-env.ts');
    expect(files.some((path) => path.startsWith('tests/integration/'))).toBe(true);
  });

  it('every deployMode a test writes or compares with is one the CLI records', () => {
    const found = files.flatMap((path) => {
      const text = readRepoFile(path);
      return [...writtenModes(path, text), ...comparedStrings(path, text, 'deployMode')]
        .filter((hit) => !recorded(hitValue(hit)) && !allowed(path, hitValue(hit)))
        .map((hit) => `${path}:${hit}`);
    });
    expect(found).toEqual([]);
  });

  it('every record a test writes with a deployMode has the shape its tier writes', () => {
    const shapeOf = (hit: string) => hit.slice(hit.indexOf(': ') + 2);
    const found = files.flatMap((path) =>
      wrongShapes(path, readRepoFile(path))
        .filter((hit) => !SHAPE_ALLOWED.some((a) => a.file === path && a.shape === shapeOf(hit)))
        .map((hit) => `${path}:${hit}`),
    );
    expect(found).toEqual([]);
    for (const { file, shape } of SHAPE_ALLOWED) {
      expect(
        wrongShapes(file, readRepoFile(file)).map(shapeOf),
        `${file} no longer writes ${shape}: drop its exception`,
      ).toContain(shape);
    }
  });

  it('every exception is still used, and none names a value the CLI records', () => {
    for (const { file, value } of UNRECORDED_ALLOWED) {
      expect(recorded(value), `${file}: '${value}'`).toBe(false);
      const text = readRepoFile(file);
      expect(
        writtenModes(file, text).map(hitValue),
        `${file} no longer writes deployMode '${value}': drop its exception`,
      ).toContain(value);
    }
  });
});
