/**
 * Every test under carbon/ ships into each generated project, and runs there
 * from the project's root: in its pre-push hook (`npm run test:prepush`) and
 * in the build workflow's test job, which gates the app image. Inside this
 * checkout the same test runs from carbon/, one level below the CLI repo, so
 * a test that climbs above its project root finds the CLI repo there and
 * passes, and in every customer's project it finds their parent directory and
 * fails.
 *
 * That is how carbon/tests/structural/traefik-accesslog.test.ts (#234) broke
 * every project made for five weeks: it ran `git grep -- carbon src` from
 * `join(__dirname, '..', '..', '..')`, which is the CLI repo here and "not a
 * git repository" in a project. The project's pre-push hook then refused
 * `vibecarbon configure cicd`'s own push, and its build workflow never built
 * the image (docs/history.md, 2026-11-30). test.yml's template job now runs
 * these tests in a project `vibecarbon create` makes; this census is the
 * same rule, read from the source, so it fails in the unit tier before a
 * push.
 *
 * A test reaches above the project root when it:
 * - imports or mocks a relative module outside carbon/;
 * - builds a path from its own directory, `import.meta.url` or the working
 *   directory (the project root when a project runs its tests) that climbs
 *   out of carbon/;
 * - hands a file call or a `cwd:` a relative path that starts with `..`;
 * - runs git, whose top level is the CLI repo here and the project there, so
 *   the same command reads a different tree in each;
 * - names a `carbon/` path, which only this repo has: a project's files sit
 *   at its root.
 *
 * TEMPLATE_ONLY_TESTS (src/create.js) never reach a project, so they may
 * read this repo; create leaves them out by name.
 */
import { readFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_ONLY_TESTS } from '../../../src/create.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const CARBON = join(REPO_ROOT, 'carbon');

/** What a project runs as its tests: carbon/tests and the vitest config that loads them. */
const SCANNED = [
  ...sourceFiles(join(CARBON, 'tests'), {
    exts: ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts'],
    skip: ['node_modules'],
    relativeTo: CARBON,
  }),
  'vitest.config.ts',
].map((rel) => rel.split('\\').join('/'));

/** Where a path, relative to carbon/, ends up: outside when it climbs past carbon/ or is absolute. */
const escapes = (path: string) => path === '..' || path.startsWith('../') || path.startsWith('/');

/** A string literal with no interpolation, as written in source, or null. */
function literal(arg: string): string | null {
  const m = /^(['"`])([^'"`$\\]*)\1$/.exec(arg.trim());
  return m ? m[2] : null;
}

/** The text between `open` (an index just past a `(`) and its matching `)`, split at top-level commas. */
function callArgs(text: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote = '';
  let start = open;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) {
        args.push(text.slice(start, i));
        return args.map((a) => a.trim()).filter(Boolean);
      }
      depth--;
    } else if (ch === ',' && depth === 0) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return [];
}

/**
 * Each way the file at `file` (relative to carbon/) reaches above the project
 * root, as one line per finding. Empty when it stays inside.
 */
function reachesAbove(file: string, text: string): string[] {
  const fileDir = posix.dirname(file);
  const found: string[] = [];

  // 1. Relative module specifiers: imports, re-exports, dynamic imports,
  // require and vi's module helpers.
  const specifier =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bvi\.(?:mock|doMock|unmock|importActual|importMock)\s*\(\s*)(['"])(\.{1,2}\/[^'"]*|\.\.)\1/g;
  for (const m of text.matchAll(specifier)) {
    if (escapes(posix.join(fileDir, m[2]))) found.push(`imports ${m[2]}`);
  }

  // 2. Paths built from an anchor: the file's own directory, the working
  // directory, or a const built from one of those earlier in the file.
  const known = new Map<string, string>();
  const anchorOf = (arg: string): string | null => {
    const a = arg.replace(/\s+/g, '');
    if (a === '__dirname' || a === 'import.meta.dirname') return fileDir;
    if (a === 'dirname(fileURLToPath(import.meta.url))') return fileDir;
    if (a === 'process.cwd()') return '.';
    return known.get(a) ?? null;
  };
  /** The path a join/resolve call's known prefix reaches, or null when its first argument is no anchor. */
  const evaluate = (args: string[]): string | null => {
    const base = args.length > 0 ? anchorOf(args[0]) : null;
    if (base === null) return null;
    let path = base;
    for (const arg of args.slice(1)) {
      const seg = literal(arg) ?? anchorOf(arg);
      if (seg === null) break;
      path = seg.startsWith('/') ? seg : posix.join(path, seg);
    }
    return posix.normalize(path);
  };
  const call = /\b(?:path\.)?(?:join|resolve)\s*\(/g;
  const assigned =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:path\.)?(?:join|resolve)\s*\(/g;
  for (const m of text.matchAll(assigned)) {
    const path = evaluate(callArgs(text, (m.index ?? 0) + m[0].length));
    if (path !== null) known.set(m[1], path);
  }
  for (const m of text.matchAll(call)) {
    const args = callArgs(text, (m.index ?? 0) + m[0].length);
    const path = evaluate(args);
    if (path !== null && escapes(path)) found.push(`builds ${path} from ${args.join(', ')}`);
  }
  for (const m of text.matchAll(
    /\bnew\s+URL\s*\(\s*(['"`])([^'"`]*)\1\s*,\s*import\.meta\.url\s*\)/g,
  )) {
    if (escapes(posix.normalize(posix.join(fileDir, m[2])))) {
      found.push(`builds ${m[2]} from import.meta.url`);
    }
  }

  // 3. A relative path that climbs, read from the working directory.
  const fileCall =
    /\b(?:readFileSync|readFile|readdirSync|readdir|existsSync|statSync|lstatSync|createReadStream|openSync|opendirSync|accessSync|writeFileSync)\s*\(\s*(['"`])(\.\.(?:\/[^'"`]*)?)\1/g;
  for (const m of text.matchAll(fileCall)) found.push(`reads ${m[2]} from the working directory`);
  for (const m of text.matchAll(/\bcwd\s*:\s*(['"`])(\.\.(?:\/[^'"`]*)?)\1/g)) {
    found.push(`runs in ${m[2]}`);
  }

  // 4. git, whose top level differs between this checkout and a project.
  if (/\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*(['"`])git\b/.test(text)) {
    found.push('runs git');
  }

  // 5. A path under carbon/, which only this repo has.
  for (const m of text.matchAll(/(['"`])(carbon(?:\/[^'"`]*)?)\1/g)) found.push(`names ${m[2]}`);

  return found;
}

const shipped = SCANNED.filter((file) => !TEMPLATE_ONLY_TESTS.includes(basename(file)));

describe('template tests stay inside their project', () => {
  it('scans the tests a project gets (never vacuously green)', () => {
    expect(shipped.length).toBeGreaterThan(150);
    for (const tier of ['structural', 'unit', 'component', 'integration', 'db', '_helpers']) {
      expect(
        shipped.some((f) => f.startsWith(`tests/${tier}/`)),
        tier,
      ).toBe(true);
    }
    expect(shipped).toContain('vitest.config.ts');
  });

  it('no shipped test reaches above the project root', () => {
    const offenders = shipped.flatMap((file) =>
      reachesAbove(file, readFileSync(join(CARBON, file), 'utf-8')).map((why) => `${file}: ${why}`),
    );
    expect(
      offenders,
      'a test under carbon/ runs from the project root in every generated project; ' +
        "keep it inside that root, or, when it checks this repo's own files, move it to tests/unit",
    ).toEqual([]);
  });

  it('sees the template-only test that does read this repo, which is why it never ships', () => {
    const file = 'tests/db/addon-init-grants.test.ts';
    expect(TEMPLATE_ONLY_TESTS).toContain(basename(file));
    expect(reachesAbove(file, readFileSync(join(CARBON, file), 'utf-8'))).toEqual([
      expect.stringContaining("builds ../services from process.cwd(), '..', 'services'"),
    ]);
  });
});

describe('what the census reads as reaching above', () => {
  const at = (file: string, text: string) => reachesAbove(file, text);

  it('the test that broke every project (#234)', () => {
    const text = [
      "const REPO = join(__dirname, '..', '..', '..');",
      "execFileSync('git', ['grep', '-liE', '-e', 'access-?log', '--', 'carbon', 'src'], { cwd: REPO });",
      "expect(hits).toContain('carbon/k8s/base/traefik/deployment.yaml');",
    ].join('\n');
    expect(at('tests/structural/x.test.ts', text)).toEqual([
      "builds .. from __dirname, '..', '..', '..'",
      'runs git',
      'names carbon',
      'names carbon/k8s/base/traefik/deployment.yaml',
    ]);
  });

  it('an import or a mock outside carbon/', () => {
    expect(at('tests/structural/x.test.ts', "import { x } from '../../../src/lib/thing';")).toEqual(
      ['imports ../../../src/lib/thing'],
    );
    expect(at('tests/unit/server/x.test.ts', "vi.mock('../../../../src/x.js');")).toEqual([
      'imports ../../../../src/x.js',
    ]);
    expect(at('tests/unit/x.test.ts', "const m = await import('../../../package.json');")).toEqual([
      'imports ../../../package.json',
    ]);
  });

  it('a path built in steps, from import.meta.url, or from the working directory', () => {
    const steps = "const ROOT = join(__dirname, '..', '..');\nconst UP = join(ROOT, '..');";
    expect(at('tests/structural/x.test.ts', steps)).toEqual(["builds .. from ROOT, '..'"]);
    expect(at('tests/structural/x.test.ts', "new URL('../../../', import.meta.url)")).toEqual([
      'builds ../../../ from import.meta.url',
    ]);
    expect(at('tests/db/x.test.ts', "resolve(process.cwd(), '../src/cli.js')")).toEqual([
      "builds ../src/cli.js from process.cwd(), '../src/cli.js'",
    ]);
  });

  it('a relative read or cwd that climbs', () => {
    expect(at('tests/unit/x.test.ts', "readFileSync('../package.json', 'utf8')")).toEqual([
      'reads ../package.json from the working directory',
    ]);
    expect(at('tests/unit/x.test.ts', "execFileSync('npm', ['ls'], { cwd: '..' })")).toEqual([
      'runs in ..',
    ]);
  });

  it('leaves alone what stays inside the project', () => {
    const inside = [
      "const ROOT = join(__dirname, '..', '..');",
      "const SERVER = join(ROOT, 'src', 'server');",
      "join(ROOT, 'node_modules', '.bin', 'drizzle-kit');",
      "readFileSync(resolve(process.cwd(), 'src/client/App.tsx'), 'utf8');",
      "import { mountRoute } from '../../_helpers/app';",
      "vi.mock('../../../src/server/db/client');",
      "const raw = { path: '../x' };",
    ].join('\n');
    expect(at('tests/integration/server/x.test.ts', inside)).toEqual([]);
    expect(
      at('tests/unit/client/x.test.ts', "join(__dirname, '../../../content/docs/legal')"),
    ).toEqual([]);
  });
});
