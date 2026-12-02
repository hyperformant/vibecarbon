/**
 * Census: every Secret the CLI renders reaches the cluster without a
 * last-applied annotation, and as `data`, so a key the CLI stops sending
 * leaves it.
 *
 * Why. A client-side `kubectl apply` stores everything it applied, values
 * included, in plain text in the object's
 * `kubectl.kubernetes.io/last-applied-configuration` annotation. On a
 * Secret that is a second, unencoded copy of every value, in metadata any
 * reader of the object sees, that outlives a rotated value. The app Secret
 * carried one until every Secret write moved to a server-side apply
 * (SECRET_APPLY_ARGV, src/lib/deploy/k8s/secret-apply.js) or a create or
 * replace, which store no such record.
 *
 * Rules, over every `.js` file under src/, read with vite's parseAst so a
 * comment never counts:
 *   1. A Secret manifest (`kind: Secret` in a string or template, or
 *      `kind: 'Secret'` in an object literal) is built only inside the two
 *      builders: secretManifest (secret-apply.js), the one renderer of every
 *      Secret the CLI makes up, and buildRestoredTlsSecret (tls-snapshot.js),
 *      which passes on a Secret a cluster already held.
 *   2. Every builder call's value, through `.map`, `.join`, JSON.stringify, a
 *      local constant, or a function that returns it (a wrapper, whose calls
 *      are then held to the same rule), ends in one of: applySecrets or
 *      replaceWholeSecret; a kubectl argv spreading SECRET_APPLY_ARGV
 *      (directly or inside kubectlArgv); or a kubectl argv whose verb is
 *      `create` or `replace`.
 *   3. SECRET_APPLY_ARGV applies server-side under the CLI's field manager;
 *      applySecrets and replaceWholeSecret write that way and no other.
 *   4. No `--save-config` anywhere in src/ (it writes the annotation on a
 *      create), and no Secret in the template's own manifests (carbon/k8s is
 *      applied client-side, as a kustomization).
 *   5. No manifest line `stringData:` anywhere in src/. A server-side apply
 *      removes a `data` key its manager leaves out and never a `stringData`
 *      one (secret-apply.js says why; proven on k3s in
 *      tests/integration/docker/k8s-secret-last-applied.test.ts), so a
 *      Secret written that way would keep every key it ever had. A `kubectl
 *      patch` body's `stringData` property is another writer's own key and
 *      is not a manifest line.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { SECRET_APPLY_ARGV, secretManifest } from '../../../src/lib/deploy/k8s/secret-apply.js';
import {
  calleeName,
  isFunctionNode,
  type AstNode as Node,
  walkAst,
} from '../../_shared/ast-walk.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

type Src = { path: string; text: string };

/** Where each primitive builder lives: the only functions that spell out a Secret. */
const PRIMITIVES: Record<string, string> = {
  secretManifest: 'src/lib/deploy/k8s/secret-apply.js',
  buildRestoredTlsSecret: 'src/lib/deploy/tls-snapshot.js',
};

/** Calls that pass a value through: the census looks past them to where it goes. */
const PASS_THROUGH = new Set(['map', 'flatMap', 'filter', 'join', 'concat', 'stringify', 'trim']);

/** Sinks that write a Secret the way rule 2 allows. */
const SINKS = new Set(['applySecrets', 'replaceWholeSecret']);

type Visit = { n: Node; anc: Node[] };
type Parsed = Src & { visits: Visit[] };

function parse(src: Src): Parsed {
  const visits: Visit[] = [];
  walkAst(parseAst(src.text), (n, anc) => {
    visits.push({ n, anc });
  });
  return { ...src, visits };
}

const lineOf = (s: Src, n: Node) => s.text.slice(0, n.start).split('\n').length;

/** The name a function is known by: its own, or the binding or key it is assigned to. */
function functionName(fn: Node, anc: Node[]): string | null {
  if (fn.id?.name) return fn.id.name;
  const parent = anc.at(-1);
  if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') {
    return parent.id.name;
  }
  if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition') && !parent.computed) {
    return parent.key?.name ?? null;
  }
  return null;
}

/** The innermost function around the node at the end of `anc`, with its own ancestors. */
function enclosingFunction(anc: Node[]): { fn: Node; anc: Node[] } | null {
  for (let i = anc.length - 1; i >= 0; i--) {
    if (isFunctionNode(anc[i])) return { fn: anc[i], anc: anc.slice(0, i) };
  }
  return null;
}

/** True for `[...SECRET_APPLY_ARGV]`, alone or among other words. */
const spreadsApplyArgv = (n: Node) =>
  n?.type === 'ArrayExpression' &&
  n.elements.some(
    (e: Node) => e?.type === 'SpreadElement' && e.argument?.name === 'SECRET_APPLY_ARGV',
  );

const CREATE_OR_REPLACE = new Set(['create', 'replace']);
const isCreateOrReplace = (n: Node): boolean =>
  (n?.type === 'Literal' && CREATE_OR_REPLACE.has(n.value)) ||
  (n?.type === 'ConditionalExpression' &&
    isCreateOrReplace(n.consequent) &&
    isCreateOrReplace(n.alternate));

/** Null when the call writes a Secret the way rule 2 allows, else why not. */
function judgeCall(call: Node): string | null {
  const name = calleeName(call);
  if (name && SINKS.has(name)) return null;
  const argv = call.arguments[0];
  if (spreadsApplyArgv(argv)) return null;
  if (argv?.type === 'ArrayExpression' && isCreateOrReplace(argv.elements[0])) return null;
  if (argv?.type === 'CallExpression' && argv.arguments.some(spreadsApplyArgv)) return null;
  return `goes to ${name ?? 'a call'}(), which is not a server-side apply, a create or a replace`;
}

type Sink =
  | { kind: 'ok' }
  | { kind: 'bad'; why: string }
  | { kind: 'wrapper'; name: string }
  | { kind: 'local'; name: string; fn: Node };

/** Where the value made at `start` goes, walking out through `anc`. */
function sinkOf(start: Node, anc: Node[]): Sink {
  let child = start;
  for (let i = anc.length - 1; i >= 0; i--) {
    const a = anc[i];
    if (a.type === 'CallExpression') {
      const name = calleeName(a);
      if (name && PASS_THROUGH.has(name)) {
        child = a;
        continue;
      }
      if (a.callee === child) return { kind: 'bad', why: 'is called, not written' };
      const why = judgeCall(a);
      return why ? { kind: 'bad', why } : { kind: 'ok' };
    }
    if (isFunctionNode(a)) {
      const parent = anc[i - 1];
      const passed =
        parent?.type === 'CallExpression' &&
        PASS_THROUGH.has(calleeName(parent) ?? '') &&
        parent.arguments.includes(a);
      if (passed) {
        child = a;
        continue;
      }
      if (a.type === 'ArrowFunctionExpression' && a.body === child) {
        const name = functionName(a, anc.slice(0, i));
        return name
          ? { kind: 'wrapper', name }
          : { kind: 'bad', why: 'returned by a nameless function' };
      }
      return { kind: 'bad', why: 'leaves its function some other way' };
    }
    if (a.type === 'ReturnStatement') {
      const outer = enclosingFunction(anc.slice(0, i));
      const name = outer && functionName(outer.fn, outer.anc);
      return name
        ? { kind: 'wrapper', name }
        : { kind: 'bad', why: 'returned by a nameless function' };
    }
    if (a.type === 'VariableDeclarator' && a.init === child && a.id?.type === 'Identifier') {
      const outer = enclosingFunction(anc.slice(0, i));
      if (!outer) return { kind: 'bad', why: 'is held in a module constant' };
      return { kind: 'local', name: a.id.name, fn: outer.fn };
    }
    if (a.type === 'ExpressionStatement') return { kind: 'bad', why: 'is dropped' };
    child = a;
  }
  return { kind: 'bad', why: 'goes nowhere the census can follow' };
}

/** Every place a local holding a Secret is read whole (not `x.metadata`). */
function readsOf(file: Parsed, name: string, fn: Node): Visit[] {
  const seen = new Set<number>();
  return file.visits.filter(({ n, anc }) => {
    if (n.type !== 'Identifier' || n.name !== name || !anc.includes(fn)) return false;
    const parent = anc.at(-1);
    if (parent?.type === 'VariableDeclarator' && parent.id === n) return false;
    if (parent?.type === 'MemberExpression' && (parent.object === n || parent.property === n)) {
      return false;
    }
    if (parent?.type === 'Property' && parent.key === n && !parent.shorthand) return false;
    if (seen.has(n.start)) return false;
    seen.add(n.start);
    return true;
  });
}

/** `path:line why` for each builder call whose Secret could reach a client-side apply. */
function unsafeSecretWrites(files: Parsed[]): string[] {
  const builders = new Set(Object.keys(PRIMITIVES));
  const out = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const file of files) {
      for (const { n, anc } of file.visits) {
        if (n.type !== 'CallExpression' || !builders.has(calleeName(n) ?? '')) continue;
        const pending: Visit[] = [{ n, anc }];
        while (pending.length) {
          const at = pending.pop() as Visit;
          const sink = sinkOf(at.n, at.anc);
          if (sink.kind === 'bad') {
            out.add(
              `${file.path}:${lineOf(file, at.n)} ${calleeName(n)}(): its Secret ${sink.why}`,
            );
          } else if (sink.kind === 'wrapper' && !builders.has(sink.name)) {
            builders.add(sink.name);
            grew = true;
          } else if (sink.kind === 'local') {
            const reads = readsOf(file, sink.name, sink.fn);
            if (reads.length === 0) {
              out.add(
                `${file.path}:${lineOf(file, at.n)} ${calleeName(n)}(): its Secret is never sent`,
              );
            }
            pending.push(...reads);
          }
        }
      }
    }
  }
  return [...out].sort();
}

const KIND_SECRET_LINE = /(^|\n)\s*kind:\s*['"]?Secret['"]?\s*($|\n)/;

/** `path:line` of each Secret spelled out outside the primitive builders. */
function secretsOutsideBuilders(files: Parsed[]): string[] {
  const out: string[] = [];
  for (const file of files) {
    for (const { n, anc } of file.visits) {
      const spelled =
        (n.type === 'Literal' && typeof n.value === 'string' && KIND_SECRET_LINE.test(n.value)) ||
        (n.type === 'TemplateElement' && KIND_SECRET_LINE.test(n.value.cooked ?? '')) ||
        (n.type === 'Property' &&
          !n.computed &&
          (n.key?.name === 'kind' || n.key?.value === 'kind') &&
          n.value?.type === 'Literal' &&
          n.value.value === 'Secret');
      if (!spelled) continue;
      const outer = enclosingFunction(anc);
      const name = outer && functionName(outer.fn, outer.anc);
      if (name && PRIMITIVES[name] === file.path) continue;
      out.push(`${file.path}:${lineOf(file, n)}`);
    }
  }
  return out;
}

const STRING_DATA_LINE = /(^|\n)\s*stringData:/;
// `kubectl create secret generic --from-literal=KEY=value`: the value on argv,
// where `ps` and the shell history show it, and a writer no other rule sees.
const FROM_LITERAL = /--from-literal\b/;

/** `path:line` of each string or template chunk in the files that matches. */
function stringLines(files: Parsed[], pattern: RegExp): string[] {
  const out: string[] = [];
  for (const file of files) {
    for (const { n } of file.visits) {
      const text =
        n.type === 'Literal' && typeof n.value === 'string'
          ? n.value
          : n.type === 'TemplateElement'
            ? (n.value.cooked ?? '')
            : '';
      if (pattern.test(text)) out.push(`${file.path}:${lineOf(file, n)}`);
    }
  }
  return out;
}

/** `path:line` of each manifest line `stringData:` in a string or a template. */
const stringDataLines = (files: Parsed[]) => stringLines(files, STRING_DATA_LINE);

/** The source of the named top-level function in a file. */
function functionSource(file: Parsed, name: string): string {
  const hit = file.visits.find(({ n }) => n.type === 'FunctionDeclaration' && n.id?.name === name);
  expect(hit, `${name} not found in ${file.path}`).toBeDefined();
  return file.text.slice(hit?.n.start, hit?.n.end);
}

const SRC = sourceFiles(join(REPO_ROOT, 'src'), { exts: ['.js'] }).map((full) =>
  parse({ path: relative(REPO_ROOT, full), text: readFileSync(full, 'utf8') }),
);
const byPath = (path: string) => SRC.find((f) => f.path === path) as Parsed;

describe('the census matchers', () => {
  const fixture = (text: string, path = 'src/x.js') => [parse({ path, text })];

  it('pass the allowed writes', () => {
    const ok = `
      async function a(env) {
        await applySecrets({ env, secrets: [{ manifest: secretManifest('s', {}) }] });
        await runKubectlWithRetry([...SECRET_APPLY_ARGV], {
          input: list.map((x) => secretManifest(x.name, x.data)).join('\\n---\\n'),
        });
        const yaml = secretManifest('ca', { token: 't' }, 'kube-system');
        runCommand(kubectlArgv(path, [...SECRET_APPLY_ARGV]), { input: yaml });
        const manifest = buildRestoredTlsSecret(text, {});
        manifest.metadata.resourceVersion = live;
        await runKubectl([live ? 'replace' : 'create', '-f', '-'], { input: JSON.stringify(manifest) });
      }
      export function wrapped(t) { return secretManifest('w', { t }); }
      async function b(env) { await replaceWholeSecret({ env, manifest: wrapped('t') }); }
    `;
    expect(unsafeSecretWrites(fixture(ok))).toEqual([]);
  });

  it('bite: a client-side apply is caught, directly, through a local or through a wrapper', () => {
    const direct = `async function a() {
      await runKubectlWithRetry(['apply', '-f', '-'], { input: secretManifest('s', {}) });
    }`;
    expect(unsafeSecretWrites(fixture(direct))).toEqual([
      expect.stringMatching(
        /^src\/x\.js:2 secretManifest\(\): its Secret goes to runKubectlWithRetry\(\)/,
      ),
    ]);
    const local = `function a() {
      const yaml = secretManifest('ca', {});
      runCommand(kubectlArgv(path, ['apply', '-f', '-']), { input: yaml });
    }`;
    expect(unsafeSecretWrites(fixture(local))).toHaveLength(1);
    // A wrapper in one file, its client-side apply in another (the
    // autoscaler's Secret: built in autoscaler-secret.js, written by k3s.js
    // and scale.js).
    const across = [
      parse({
        path: 'src/a.js',
        text: `export function caYaml(v) { return secretManifest('ca', v, 'kube-system'); }`,
      }),
      parse({
        path: 'src/b.js',
        text: `function b() { runCommand(kubectlArgv(p, ['apply', '-f', '-']), { input: caYaml({}) }); }`,
      }),
    ];
    expect(unsafeSecretWrites(across)).toEqual([
      expect.stringMatching(/^src\/b\.js:1 caYaml\(\): its Secret goes to runCommand\(\)/),
    ]);
    const wrapper = `export const w = (t) => secretManifest('w', { t });
      async function b() { await runKubectl(['apply', '-f', '-'], { input: w('x') }); }`;
    expect(unsafeSecretWrites(fixture(wrapper))).toEqual([
      expect.stringMatching(/^src\/x\.js:2 w\(\): its Secret goes to runKubectl\(\)/),
    ]);
    const dropped = `function a() { secretManifest('s', {}); }`;
    expect(unsafeSecretWrites(fixture(dropped))).toEqual([
      expect.stringMatching(/its Secret is dropped/),
    ]);
  });

  it('bite: a Secret spelled out outside the builders is caught', () => {
    const yaml = `function f() { return ['apiVersion: v1', 'kind: Secret', 'metadata:'].join('\\n'); }`;
    expect(secretsOutsideBuilders(fixture(yaml))).toEqual(['src/x.js:1']);
    const obj = `function f() { return { apiVersion: 'v1', kind: 'Secret' }; }`;
    expect(secretsOutsideBuilders(fixture(obj))).toEqual(['src/x.js:1']);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text of a template literal.
    const tpl = 'function f(n) { return `kind: Secret\\nmetadata:\\n  name: ${n}`; }';
    expect(secretsOutsideBuilders(fixture(tpl))).toEqual(['src/x.js:1']);
    const builder = `export function secretManifest() { return ['kind: Secret'].join('\\n'); }`;
    expect(secretsOutsideBuilders(fixture(builder, 'src/lib/deploy/k8s/secret-apply.js'))).toEqual(
      [],
    );
    expect(secretsOutsideBuilders(fixture(builder, 'src/other.js'))).toEqual(['src/other.js:1']);
    const notSecret = `const a = 'kind: SecretStore'; const b = { kind: 'ConfigMap' };`;
    expect(secretsOutsideBuilders(fixture(notSecret))).toEqual([]);
  });

  it('bite: a stringData manifest line is caught, a patch body is not', () => {
    const line = `function f() { return ['kind: Thing', 'stringData:', '  A: "a"'].join('\\n'); }`;
    expect(stringDataLines(fixture(line))).toEqual(['src/x.js:1']);
    const tpl = 'function f() { return `type: Opaque\\nstringData:\\n  A: "a"`; }';
    expect(stringDataLines(fixture(tpl))).toEqual(['src/x.js:1']);
    const patch = `const body = JSON.stringify({ stringData: { RESTORE_BACKUP: '' } });`;
    expect(stringDataLines(fixture(patch))).toEqual([]);
  });
});

describe('Secret writer census', () => {
  it('finds the files and the builders it reads', () => {
    expect(SRC.length).toBeGreaterThan(100);
    for (const [name, path] of Object.entries(PRIMITIVES)) {
      expect(functionSource(byPath(path), name)).toContain('Secret');
    }
  });

  it('rule 1: a Secret is spelled out only in the two builders', () => {
    expect(secretsOutsideBuilders(SRC)).toEqual([]);
  });

  it('rule 2: every built Secret is applied server-side, created or replaced', () => {
    expect(unsafeSecretWrites(SRC)).toEqual([]);
  });

  it('rule 3: the server-side apply and the two sinks write the way they say', () => {
    expect(SECRET_APPLY_ARGV).toEqual([
      'apply',
      '--server-side',
      '--force-conflicts',
      '--field-manager=vibecarbon-cli',
      '-f',
      '-',
    ]);
    const apply = functionSource(byPath('src/lib/deploy/k8s/k3s.js'), 'applySecrets');
    expect(apply).toContain('runKubectlWithRetry([...SECRET_APPLY_ARGV]');
    expect(apply).not.toMatch(/'apply'/);
    const replace = functionSource(
      byPath('src/lib/deploy/k8s/flux-bootstrap.js'),
      'replaceWholeSecret',
    );
    expect(replace).toMatch(/'replace' : 'create'/);
    expect(replace).not.toMatch(/'apply'/);
  });

  it('rule 4: nothing saves a client-side record, and the template ships no Secret', () => {
    const saves = SRC.filter((f) => f.text.includes('--save-config')).map((f) => f.path);
    expect(saves).toEqual([]);
    const manifests = sourceFiles(join(REPO_ROOT, 'carbon', 'k8s'), {
      exts: ['.yaml', '.yml'],
    }).filter((full) =>
      /(^|\n)\s*(kind:\s*Secret\s*$|secretGenerator:)/m.test(readFileSync(full, 'utf8')),
    );
    expect(manifests.map((full) => relative(REPO_ROOT, full))).toEqual([]);
  });

  it('rule 5: no Secret is written as stringData, which no apply removes a key from', () => {
    expect(stringDataLines(SRC)).toEqual([]);
    const manifest = secretManifest('s', { KEY: 'value' });
    expect(manifest).toContain('\ndata:\n');
    expect(manifest).not.toContain('stringData');
  });

  it('rule 6: no Secret value goes to kubectl on argv (--from-literal)', () => {
    expect(stringLines(SRC, FROM_LITERAL)).toEqual([]);
    const argvWriter = [
      parse({
        path: 'src/x.js',
        text: "run(['create', 'secret', 'generic', 's', '--from-literal=KEY=' + value]);",
      }),
    ];
    expect(stringLines(argvWriter, FROM_LITERAL)).toEqual(['src/x.js:1']);
    const template = [
      parse({
        path: 'src/y.js',
        text: 'run(`kubectl create secret generic s --from-literal=K=v`);',
      }),
    ];
    expect(stringLines(template, FROM_LITERAL)).toEqual(['src/y.js:1']);
  });
});
