/**
 * Census: a catch that rewraps a server command's failure does not lose the
 * CLI's own error code.
 *
 * When the operator's public IP changes mid-command, the ssh and kubectl
 * runners throw one error that says so and what to do, with the code
 * OPERATOR_IP_CHANGED (src/lib/operator-ip-guard.js). A catch that builds a
 * new error from it loses the code, and often the message too:
 * runKubectlWithRetry rebuilt it as "<what> failed with exit ?:" with nothing
 * after the colon, on every kubectl call of a deploy.
 *
 * The rule, as readOldServerEnv (src/scale.js) wrote it first: the handler
 * opens with
 *
 *   if (err?.code === 'OPERATOR_IP_CHANGED') throw err;
 *
 * The class is every `catch` in src/ whose `try` calls an ssh or kubectl
 * runner and whose handler throws something other than the error it caught.
 * Each one either passes the coded error through before its own throw, or
 * hands the caught error to every error it builds as `cause`, or is listed in
 * KEPT with the reason its own message must stand.
 *
 * Read with vite's parseAst, so a comment never counts.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  calleeName,
  isFunctionNode,
  type AstNode as Node,
  walkAst,
} from '../../_shared/ast-walk.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const SRC = join(REPO_ROOT, 'src');
const CODE = 'OPERATOR_IP_CHANGED';

/** The runners that ask the operator-IP guard when a connection fails. */
const RUNNERS = new Set([
  'sshRun',
  'sshRunAsync',
  'sshRunScript',
  'sshKubectl',
  'scpWithRetry',
  'scpUpload',
  'runKubectlWithRetry',
  'runWithTransportRetry',
]);
/** The names a function takes one of them under, as a parameter or a seam. */
const INJECTED = new Set(['run', 'ssh', 'kubectl', 'runKubectl']);

/**
 * Handlers whose own error must stand, by `file:function`, with how many
 * such handlers the function holds. Each still quotes the caught message, so
 * the operator reads the changed-IP line inside it.
 */
const KEPT: Record<string, { handlers: number; why: string }> = {
  'lib/deploy/compose/index.js:restoreCompose': {
    handlers: 3,
    why: 'each message says what the restore left on the server (the app stopped, a swap half done, the db down) and the command that finishes it',
  },
  'lib/deploy/k8s/k3s.js:finishDeployRestore': {
    handlers: 1,
    why: 'its message lists the three commands that finish a restore whose marker was not cleared',
  },
  'restore.js:runK8sRestore': {
    handlers: 1,
    why: 'its message says the restore marker stays set, so the pod restores again on its next start',
  },
  'lib/deploy/k8s/flux-bootstrap.js:replaceWholeSecret': {
    handlers: 1,
    why: "it replaces only the API server's conflict answer with SecretChangedError and rethrows anything else as caught",
  },
  'lib/deploy/replication.js:reseedStandbyInPlace': {
    handlers: 3,
    why: 'one replaces only its own stage timeout and rethrows the rest; the other two say whether the swap ran or the staged tree was disarmed, and keep the caught error as the cause (swappedError)',
  },
  'lib/deploy/replication.js:restartDbContainerInPlace': {
    handlers: 1,
    why: "it replaces only the stop script's own refusal; any other failure is logged and the container state decides",
  },
  'lib/status/cluster-snapshot.js:read': {
    handlers: 1,
    why: 'status reads with transportRetry: false, which never asks the guard, and prints one short reason per cluster',
  },
};

type Shape = 'passes' | 'cause' | 'open';
type Site = { key: string; line: number; shape: Shape };

/** The name of a function node, from its declaration or the binding it is assigned to. */
function nameOfFn(fn: Node, parent: Node): string | null {
  if (fn.id?.name) return fn.id.name;
  if (parent?.type === 'VariableDeclarator' && parent.id?.name) return parent.id.name;
  if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition') && parent.key?.name) {
    return parent.key.name;
  }
  return null;
}

/** The nearest named function around a node, as `file:name`. */
function enclosingKey(path: string, ancestors: Node[]): string {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    if (!isFunctionNode(ancestors[i])) continue;
    const name = nameOfFn(ancestors[i], ancestors[i - 1]);
    if (name) return `${path}:${name}`;
  }
  return `${path}:<module>`;
}

const isName = (n: Node, name: string) => n?.type === 'Identifier' && n.name === name;

/** `<caught>?.code === 'OPERATOR_IP_CHANGED'`, with or without the `?`. */
function testsTheCode(test: Node, caught: string): boolean {
  if (test?.type !== 'BinaryExpression' || test.operator !== '===') return false;
  const left = test.left?.type === 'ChainExpression' ? test.left.expression : test.left;
  return (
    left?.type === 'MemberExpression' &&
    !left.computed &&
    isName(left.object, caught) &&
    left.property?.name === 'code' &&
    test.right?.type === 'Literal' &&
    test.right.value === CODE
  );
}

/** `if (<caught>?.code === CODE) throw <caught>;` as a statement of the handler. */
function passesTheCode(statement: Node, caught: string): boolean {
  if (statement.type !== 'IfStatement' || !testsTheCode(statement.test, caught)) return false;
  const then =
    statement.consequent.type === 'BlockStatement'
      ? statement.consequent.body[0]
      : statement.consequent;
  return then?.type === 'ThrowStatement' && isName(then.argument, caught);
}

/** Whether a thrown expression is built with `{ cause: <caught> }` among its arguments. */
function keepsTheCause(thrown: Node, caught: string): boolean {
  const built = thrown?.type === 'AwaitExpression' ? thrown.argument : thrown;
  if (built?.type !== 'NewExpression' && built?.type !== 'CallExpression') return false;
  return built.arguments.some(
    (a: Node) =>
      a.type === 'ObjectExpression' &&
      a.properties.some(
        (p: Node) =>
          p.type === 'Property' &&
          !p.computed &&
          (p.key?.name ?? p.key?.value) === 'cause' &&
          isName(p.value, caught),
      ),
  );
}

/** Every rewrapping catch around a runner call in one source text. */
function sitesOf(path: string, text: string): Site[] {
  const out: Site[] = [];
  walkAst(parseAst(text), (n, ancestors) => {
    if (n.type !== 'TryStatement' || !n.handler) return;
    let runs = false;
    walkAst(n.block, (m) => {
      if (m.type !== 'CallExpression') return;
      const name = calleeName(m) ?? '';
      if (RUNNERS.has(name) || INJECTED.has(name)) runs = true;
    });
    if (!runs) return;
    const caught: string = n.handler.param?.type === 'Identifier' ? n.handler.param.name : '';
    // The handler's own throws of something new: one inside a function it
    // declares belongs to that function's caller.
    const built: Node[] = [];
    walkAst(n.handler.body, (m, above) => {
      if (m.type !== 'ThrowStatement' || above.some(isFunctionNode)) return;
      if (!isName(m.argument, caught)) built.push(m);
    });
    if (built.length === 0) return;
    const first = Math.min(...built.map((t) => t.start));
    const passes = n.handler.body.body.some(
      (s: Node) => s.start < first && passesTheCode(s, caught),
    );
    const shape: Shape = passes
      ? 'passes'
      : built.every((t) => keepsTheCause(t.argument, caught))
        ? 'cause'
        : 'open';
    out.push({
      key: enclosingKey(path, ancestors),
      line: text.slice(0, n.handler.start).split('\n').length,
      shape,
    });
  });
  return out;
}

const TEXTS = sourceFiles(SRC, { exts: ['.js'] }).map((abs) => ({
  path: relative(SRC, abs),
  text: readFileSync(abs, 'utf-8'),
}));
const SITES = TEXTS.flatMap(({ path, text }) => sitesOf(path, text));

describe('a catch that rewraps a server command keeps the CLI own error code', () => {
  it('finds the handlers it guards', () => {
    const passing = SITES.filter((s) => s.shape === 'passes').map((s) => s.key);
    // The ones known when this census was written; a new one only adds.
    for (const key of [
      'lib/deploy/k8s/k3s.js:runKubectlWithRetry',
      'lib/deploy/k8s/flux-bootstrap.js:awaitFluxReconcile',
      'lib/deploy/compose/db-ledger-preflight.js:assertDbMadeByThisStack',
      'lib/deploy/compose/tls-restore.js:snapshotComposeTlsNow',
      'lib/deploy/retired-fence.js:clearRetiredFence',
      'lib/deploy/utils.js:mergeRemoteDotenv',
      'lib/deploy/walg-role.js:writeComposeWalgRole',
      'scale.js:readOldAppEnv',
      'scale.js:readOldServerEnv',
    ]) {
      expect(passing, key).toContain(key);
    }
    // And the ones that already hand the caught error on as the cause.
    const causes = SITES.filter((s) => s.shape === 'cause').map((s) => s.key);
    expect(causes).toContain('failover.js:_provisionStandbyCapacityImpl');
  });

  it('every runner it names is still a function in src', () => {
    const declared = new Set<string>();
    for (const { text } of TEXTS) {
      walkAst(parseAst(text), (n) => {
        if (n.type === 'FunctionDeclaration' && n.id) declared.add(n.id.name);
      });
    }
    expect([...RUNNERS].filter((name) => !declared.has(name))).toEqual([]);
  });

  it('each one passes the code through, keeps the caught error as the cause, or is listed with its reason', () => {
    const open = new Map<string, number[]>();
    for (const s of SITES.filter((x) => x.shape === 'open')) {
      open.set(s.key, [...(open.get(s.key) ?? []), s.line]);
    }
    const unlisted = [...open]
      .filter(([key, lines]) => lines.length !== (KEPT[key]?.handlers ?? 0))
      .map(([key, lines]) => `${key} (line ${lines.join(', ')})`);
    expect(
      unlisted,
      `a handler here throws a new error over a server command's failure: open it with \`if (err?.code === '${CODE}') throw err;\``,
    ).toEqual([]);
    const stale = Object.keys(KEPT).filter((key) => !open.has(key));
    expect(stale, 'listed in KEPT, but no such handler is left').toEqual([]);
  });

  it('reads the shapes it tells apart', () => {
    const shapes = (handler: string) =>
      sitesOf(
        'x.js',
        `async function f() { try { await sshRun(ip, key, ['true']); } catch (err) { ${handler} } }`,
      ).map((s) => s.shape);
    // A new error and nothing else: the code is lost.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text for the census, not a template
    expect(shapes('throw new Error(`failed: ${err.message}`);')).toEqual(['open']);
    expect(shapes('throw Object.assign(new Error("x"), { status: err.status });')).toEqual([
      'open',
    ]);
    // The rule, with or without the optional chain or braces.
    expect(shapes(`if (err?.code === '${CODE}') throw err; throw new Error('x');`)).toEqual([
      'passes',
    ]);
    expect(shapes(`if (err.code === '${CODE}') { throw err; } throw new Error('x');`)).toEqual([
      'passes',
    ]);
    // After the new throw it never runs; another code, or another error, is not the rule.
    expect(
      shapes(`if (bad) throw new Error('x'); if (err?.code === '${CODE}') throw err; throw err;`),
    ).toEqual(['open']);
    expect(shapes(`if (err?.code === 'ENOENT') throw err; throw new Error('x');`)).toEqual([
      'open',
    ]);
    expect(shapes(`if (err?.code === '${CODE}') throw other; throw new Error('x');`)).toEqual([
      'open',
    ]);
    // The caught error as the cause of every new one.
    expect(shapes('throw new Error("x", { cause: err });')).toEqual(['cause']);
    expect(shapes('if (a) throw new Error("x", { cause: err }); throw new Error("y");')).toEqual([
      'open',
    ]);
    // Not a rewrap: the caught error itself, or no throw at all.
    expect(shapes('throw err;')).toEqual([]);
    expect(shapes('return null;')).toEqual([]);
    // A runner under an injected name, and one inside a callback, are held too.
    expect(
      sitesOf(
        'x.js',
        'async function f({ kubectl }) { try { await retry(() => kubectl(["get"])); } catch (e) { throw new Error("x"); } }',
      ).map((s) => `${s.key} ${s.shape}`),
    ).toEqual(['x.js:f open']);
    // A local command is not a server runner.
    expect(
      sitesOf(
        'x.js',
        'async function f() { try { await runCommandAsync(["git"]); } catch (e) { throw new Error("x"); } }',
      ),
    ).toEqual([]);
  });
});
