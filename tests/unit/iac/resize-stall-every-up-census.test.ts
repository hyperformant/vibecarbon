/**
 * Census: every place vibecarbon can change a server's plan goes through the
 * one watched path, so a resize the provider stalls stops the command that
 * asked for it, whatever command that is (lib/iac/resize-stall.js).
 *
 * Why: #631 (2026-11-28) watched the scale's up only, by a rerun command
 * only the scale passed. A deploy, a `deploy -restore` and a failover's
 * converge resize servers in place through the same Pulumi update, and
 * waited out the provider's hour when it stalled. Since 2026-11-30 the
 * watch arms in runUp on the provider alone (up-stack-resize-stall-armed
 * .test.ts), and the caller's `resizeStall` only words the stop.
 *
 * Read with vite's parseAst, so a comment never counts. Over every src/
 * file:
 *   1. the engine's update (`<stack>.up(...)`) is called in one place,
 *      runUp in lib/iac/index.js, which hands it the watch's signal and
 *      events, and runUp is reached only through upStack;
 *   2. every call of upStack outside lib/iac/index.js names its command for
 *      the stop (a `resizeStall` in its options), and upStack is never
 *      handed on by reference, where a call could escape this census;
 *   3. no Pulumi CLI `up` is spawned, and no REST request changes a server's
 *      plan in place: none of the five providers' resize endpoints is named,
 *      and no PATCH or PUT body carries a plan field.
 */
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { type AstNode, calleeName, isFunctionNode, walkAst } from '../../_shared/ast-walk.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

const IAC_INDEX = 'src/lib/iac/index.js';

/** Every .js file under src/, from the repository root. */
const FILES = sourceFiles(`${REPO_ROOT}/src`, { exts: ['.js'], relativeTo: REPO_ROOT });

/** The callers of upStack today, by file and the command each one names. */
const CALLERS: Record<string, number> = {
  'src/lib/iac/converge-cluster.js': 1, // scale and failover
  'src/lib/deploy/k8s/k3s.js': 1, // deploy and deploy -restore, k8s and both k8s-ha clusters
  'src/lib/deploy/effects/index.js': 1, // deploy, compose
  'src/lib/deploy/effects/compose-ha.js': 2, // deploy, compose-ha's two regions
};

/** The name of the function a node sits in, outermost first, innermost last. */
function enclosingFunctionNames(ancestors: AstNode[]): string[] {
  return ancestors
    .map((a, i) => {
      if (a.type === 'FunctionDeclaration') return a.id?.name ?? null;
      if (isFunctionNode(a) && ancestors[i - 1]?.type === 'VariableDeclarator') {
        return ancestors[i - 1].id?.name ?? null;
      }
      return null;
    })
    .filter((n): n is string => n !== null);
}

const keyName = (p: AstNode): string | null =>
  p?.type === 'Property' && !p.computed
    ? p.key?.type === 'Identifier'
      ? p.key.name
      : typeof p.key?.value === 'string'
        ? p.key.value
        : null
    : null;

/** A property of an object literal by name, or null. */
const propertyOf = (obj: AstNode, name: string): AstNode | null =>
  obj?.type === 'ObjectExpression'
    ? (obj.properties.find((p: AstNode) => keyName(p) === name) ?? null)
    : null;

const isNullish = (n: AstNode) =>
  (n?.type === 'Literal' && n.value === null) ||
  (n?.type === 'Identifier' && n.name === 'undefined');

/** What breaks rule 2 in one file's source: each call or reference, worded. */
function upStackOffenders(source: string, file: string): string[] {
  const out: string[] = [];
  const line = (n: AstNode) => source.slice(0, n.start).split('\n').length;
  walkAst(parseAst(source), (n, ancestors) => {
    if (n.type === 'CallExpression' && calleeName(n) === 'upStack') {
      const options = n.arguments[2];
      const stall = propertyOf(options, 'resizeStall');
      if (options?.type !== 'ObjectExpression') {
        out.push(`${file}:${line(n)} calls upStack with no options literal to name its command in`);
      } else if (!stall) {
        out.push(`${file}:${line(n)} calls upStack without a resizeStall`);
      } else if (isNullish(stall.value)) {
        out.push(`${file}:${line(n)} calls upStack with an empty resizeStall`);
      }
      return;
    }
    // Any other mention of upStack: only an import or a destructuring binding.
    const named =
      (n.type === 'Identifier' && n.name === 'upStack') ||
      (n.type === 'MemberExpression' &&
        !n.computed &&
        n.property?.type === 'Identifier' &&
        n.property.name === 'upStack');
    if (!named) return;
    const parent = ancestors.at(-1);
    const grandparent = ancestors.at(-2);
    if (parent?.type === 'CallExpression' && parent.callee === n) return;
    if (parent?.type === 'MemberExpression' && parent.property === n) return;
    if (parent?.type === 'ImportSpecifier' || parent?.type === 'ExportSpecifier') return;
    if (parent?.type === 'Property' && grandparent?.type === 'ObjectPattern') return;
    out.push(`${file}:${line(n)} hands upStack on by reference`);
  });
  return out;
}

const RESIZE_ENDPOINT = [
  /\/actions\/change_type\b/, // Hetzner: POST /servers/{id}/actions/change_type
  /\/resize(?:$|[/?])/, // Linode: POST /linode/instances/{id}/resize
  /^resize$/, // DigitalOcean: POST /droplets/{id}/actions { type: 'resize' }
  /\/upgrades\b/, // Vultr: GET/POST /instances/{id}/upgrades
];
/** Body fields that name a server's plan: Vultr, Hetzner, Scaleway, DigitalOcean and Linode's. */
const PLAN_FIELDS = new Set(['plan', 'server_type', 'commercial_type', 'size', 'type']);

/** What breaks rule 3 in one file's source. */
function planWriteOffenders(source: string, file: string): string[] {
  const out: string[] = [];
  const line = (n: AstNode) => source.slice(0, n.start).split('\n').length;
  walkAst(parseAst(source), (n) => {
    const texts =
      n.type === 'Literal' && typeof n.value === 'string'
        ? [n.value]
        : n.type === 'TemplateLiteral'
          ? n.quasis.map((q: AstNode) => q.value.cooked ?? '')
          : [];
    for (const text of texts) {
      for (const pattern of RESIZE_ENDPOINT) {
        if (pattern.test(text)) out.push(`${file}:${line(n)} names a resize endpoint (${text})`);
      }
      if (/^pulumi up\b/.test(text)) out.push(`${file}:${line(n)} runs the Pulumi CLI's up`);
    }
    if (n.type === 'ArrayExpression') {
      const words = n.elements.map((e: AstNode) => (e?.type === 'Literal' ? e.value : null));
      if (words[0] === 'pulumi' && words.includes('up')) {
        out.push(`${file}:${line(n)} runs the Pulumi CLI's up`);
      }
    }
    // A PATCH or PUT whose JSON body names a plan field.
    if (n.type === 'ObjectExpression') {
      const method = propertyOf(n, 'method')?.value;
      if (method?.type !== 'Literal' || !['PATCH', 'PUT'].includes(method.value)) return;
      const body = propertyOf(n, 'body')?.value;
      if (body?.type !== 'CallExpression' || calleeName(body) !== 'stringify') return;
      const sent = body.arguments[0];
      if (sent?.type !== 'ObjectExpression') return;
      for (const p of sent.properties) {
        const name = keyName(p);
        if (name && PLAN_FIELDS.has(name)) {
          out.push(`${file}:${line(n)} sends a ${method.value} that sets ${name}`);
        }
      }
    }
  });
  return out;
}

describe('every plan change goes through the watched up (census)', () => {
  it('scans the source tree', () => {
    expect(FILES.length).toBeGreaterThan(100);
    expect(FILES).toContain(IAC_INDEX);
  });

  it('the engine update is called in runUp alone, with the watch on it, and runUp only through upStack', () => {
    const ups: string[] = [];
    for (const file of FILES) {
      const source = readRepoFile(file);
      walkAst(parseAst(source), (n, ancestors) => {
        if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression') return;
        if (calleeName(n) !== 'up' || n.arguments[0]?.type !== 'ObjectExpression') return;
        const fns = enclosingFunctionNames(ancestors);
        ups.push(`${file} ${fns.at(-1) ?? '(top level)'}`);
        // The watch's signal (a spread: only when the provider watches) and events.
        const text = source.slice(n.arguments[0].start, n.arguments[0].end);
        expect(text, file).toMatch(/\.\.\.\(stallWatch && \{ signal: stallWatch\.signal \}\)/);
        expect(text, file).toMatch(/stallWatch\?\.onEvent\(event\)/);
      });
    }
    expect(ups).toEqual([`${IAC_INDEX} runUp`]);

    // runUp's watch is armed on the options alone, and runUp is reached from
    // upStackImpl, which upStack alone calls.
    const index = readRepoFile(IAC_INDEX);
    const calls: Record<string, string[]> = { runUp: [], upStackImpl: [] };
    walkAst(parseAst(index), (n, ancestors) => {
      if (n.type !== 'CallExpression') return;
      const name = calleeName(n);
      if (name === 'runUp' || name === 'upStackImpl') {
        calls[name].push(enclosingFunctionNames(ancestors).at(-1) ?? '(top level)');
      }
    });
    expect(calls).toEqual({ runUp: ['upStackImpl'], upStackImpl: ['upStack'] });
    expect(index).toContain('const stallWatch = resizeStallWatchFor(options);');
  });

  it('every caller of upStack names its command for the stop', () => {
    const offenders: string[] = [];
    const callers: Record<string, number> = {};
    for (const file of FILES.filter((f) => f !== IAC_INDEX)) {
      const source = readRepoFile(file);
      if (!source.includes('upStack')) continue;
      offenders.push(...upStackOffenders(source, file));
      let count = 0;
      walkAst(parseAst(source), (n) => {
        if (n.type === 'CallExpression' && calleeName(n) === 'upStack') count += 1;
      });
      if (count > 0) callers[file] = count;
    }
    expect(offenders).toEqual([]);
    // A new caller is fine once it names its command; listing it here makes
    // its author check the stop's words fit it (RESIZE_STALL_COMMANDS).
    expect(callers).toEqual(CALLERS);
  });

  it('no Pulumi CLI up, and no REST request that resizes a server', () => {
    const offenders = FILES.flatMap((file) => planWriteOffenders(readRepoFile(file), file));
    expect(offenders).toEqual([]);
  });

  it('a caller that leaves the watch out fails, as one that hands upStack on does', () => {
    expect(
      upStackOffenders(
        "import { upStack } from './iac/index.js';\nawait upStack('prod', program, { provider: 'vultr' });\n",
        'new.js',
      ),
    ).toEqual(['new.js:2 calls upStack without a resizeStall']);
    expect(upStackOffenders("await upStack('prod', program, opts);\n", 'new.js')).toEqual([
      'new.js:1 calls upStack with no options literal to name its command in',
    ]);
    expect(
      upStackOffenders("await iac.upStack('prod', program, { resizeStall: null });\n", 'new.js'),
    ).toEqual(['new.js:1 calls upStack with an empty resizeStall']);
    expect(
      upStackOffenders(
        "const { upStack } = await import('./iac/index.js');\nconst up = upStack;\n",
        'new.js',
      ),
    ).toEqual(['new.js:2 hands upStack on by reference']);
    expect(
      upStackOffenders(
        "await upStack('prod', program, { resizeStall: { command: 'deploy' } });\n",
        'new.js',
      ),
    ).toEqual([]);
  });

  it('a resize by REST fails, on any of the five providers', () => {
    // Source as text, its template placeholders spelled #{...} here.
    const code = (text: string) => text.replaceAll('#{', '${');
    const resizes = [
      "await api(`/servers/#{id}/actions/change_type`, { method: 'POST' });",
      "await api(`/linode/instances/#{id}/resize`, { method: 'POST' });",
      "await api(`/droplets/#{id}/actions`, { method: 'POST', body: JSON.stringify({ type: 'resize', size }) });",
      "await api(`/instances/#{id}`, { method: 'PATCH', body: JSON.stringify({ plan }) });",
      "await api(`/servers/#{id}`, { method: 'PATCH', body: JSON.stringify({ commercial_type: t }) });",
      "run(['pulumi', 'up', '--yes']);",
    ];
    for (const source of resizes.map(code)) {
      expect(planWriteOffenders(source, 'new.js'), source).not.toEqual([]);
    }
    // A rename is not a resize.
    expect(
      planWriteOffenders(
        code(
          "await api(`/instances/#{id}`, { method: 'PATCH', body: JSON.stringify({ label: name }) });",
        ),
        'new.js',
      ),
    ).toEqual([]);
  });
});
