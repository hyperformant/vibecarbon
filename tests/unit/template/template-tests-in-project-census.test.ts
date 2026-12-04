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
 * the image (docs/decisions/2026-11-30-a-project-made-the-default-way-commits-and-pushes-through.md). test.yml's template job now runs
 * these tests in a project `vibecarbon create` makes; this census is the
 * same rule, read from the source, so it fails in the unit tier before a
 * push.
 *
 * A test reaches above the project root when it:
 * - imports or mocks a relative module outside carbon/;
 * - builds a path that climbs out of carbon/ from its own directory or file,
 *   `import.meta.url`, the working directory (the project root when a project
 *   runs its tests) or a literal first argument (read from the working
 *   directory): with join/resolve, dirname(), a template string or `+`,
 *   directly or through a variable that holds one;
 * - hands a file call, a glob, a `cwd:` or a command's arguments a relative
 *   path that starts with `..`, or a file call an absolute path;
 * - runs git, directly or in a shell command line: its top level is the CLI
 *   repo here and the project there, so the same command reads a different
 *   tree in each;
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

  // 2. Paths built from an anchor: the file's own directory or path, the
  // working directory, a literal first argument (join/resolve read it from
  // the working directory), dirname() of any of those, or a variable that
  // holds one, assigned earlier in the file.
  const known = new Map<string, string>();
  /** Where an expression points, relative to carbon/, or null when it is no path we can follow. */
  const value = (expr: string): string | null => {
    const a = expr.trim().replace(/\s+/g, '');
    if (a === '__dirname' || a === 'import.meta.dirname') return fileDir;
    if (a === '__filename' || a === 'import.meta.filename') return file;
    if (/^(?:\w+\.)?fileURLToPath\(import\.meta\.url\)$/.test(a)) return file;
    if (a === 'process.cwd()') return '.';
    const dir = /^(?:path\.|posix\.)?dirname\((.*)\)$/.exec(a);
    if (dir) {
      const inner = value(dir[1]);
      return inner === null ? null : posix.normalize(posix.join(inner, '..'));
    }
    const built = /^(?:path\.|posix\.)?(?:join|resolve)\(/.exec(a);
    if (built) return evaluate(callArgs(a, built[0].length));
    return known.get(a) ?? null;
  };
  /**
   * The path a join/resolve call's known prefix reaches, or null when its
   * first argument is no anchor. A literal first argument is read from the
   * working directory, as join's relative result and resolve both are.
   */
  const evaluate = (args: string[]): string | null => {
    if (args.length === 0) return null;
    let path = value(args[0]);
    let rest = args.slice(1);
    if (path === null) {
      if (literal(args[0]) === null) return null;
      path = '.';
      rest = args;
    }
    for (const arg of rest) {
      const seg = literal(arg) ?? value(arg);
      if (seg === null) break;
      path = seg.startsWith('/') ? seg : posix.join(path, seg);
    }
    return posix.normalize(path);
  };
  /** True when the path climbs out of carbon/; an absolute literal is an fs path only in a file call (3). */
  const climbs = (path: string) => path === '..' || path.startsWith('../');

  // Declarations in source order, so a later one can build on an earlier one.
  for (const m of text.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+(?:\([^;]*\))?)/g,
  )) {
    const path = value(m[2].replace(/;$/, ''));
    if (path !== null) known.set(m[1], path);
  }
  for (const m of text.matchAll(/\b(?:path\.|posix\.)?(?:join|resolve)\s*\(/g)) {
    const args = callArgs(text, (m.index ?? 0) + m[0].length);
    const path = evaluate(args);
    if (path !== null && (climbs(path) || (path.startsWith('/') && value(args[0]) !== null))) {
      found.push(`builds ${path} from ${args.join(', ')}`);
    }
  }
  for (const m of text.matchAll(/\b(?:path\.|posix\.)?dirname\s*\(/g)) {
    const args = callArgs(text, (m.index ?? 0) + m[0].length);
    const path = args.length === 1 ? value(`dirname(${args[0]})`) : null;
    if (path !== null && climbs(path)) found.push(`takes ${path} as dirname(${args[0]})`);
  }
  for (const m of text.matchAll(
    /\bnew\s+URL\s*\(\s*(['"`])([^'"`]*)\1\s*,\s*import\.meta\.url\s*\)/g,
  )) {
    if (escapes(posix.normalize(posix.join(fileDir, m[2])))) {
      found.push(`builds ${m[2]} from import.meta.url`);
    }
  }
  // A string built from an anchor: `${process.cwd()}/../x`, ROOT + '/../x'.
  for (const m of text.matchAll(/`\$\{\s*([^}]+?)\s*\}([^`$]*)`/g)) {
    const base = value(m[1]);
    if (base !== null && climbs(posix.normalize(posix.join(base, m[2])))) {
      found.push(`builds ${posix.normalize(posix.join(base, m[2]))} from \${${m[1]}}${m[2]}`);
    }
  }
  for (const m of text.matchAll(/([\w$.]+(?:\(\))?)\s*\+\s*(['"`])(\/[^'"`]*)\2/g)) {
    const base = value(m[1]);
    if (base !== null && climbs(posix.normalize(posix.join(base, m[3])))) {
      found.push(`builds ${posix.normalize(posix.join(base, m[3]))} from ${m[1]} + '${m[3]}'`);
    }
  }

  // 3. A relative path that climbs, read from the working directory, or an
  // absolute one: a file call, a glob, a cwd, or an argument to a command.
  const fileCall =
    /\b(?:readFileSync|readFile|readdirSync|readdir|existsSync|statSync|lstatSync|createReadStream|openSync|opendirSync|accessSync|writeFileSync|globSync|glob)\s*\(\s*(['"`])((?:\.\.|\/)[^'"`]*)\1/g;
  for (const m of text.matchAll(fileCall)) {
    if (climbs(m[2])) found.push(`reads ${m[2]} from the working directory`);
    else if (m[2].startsWith('/') && m[2] !== '/dev/null') {
      found.push(`reads ${m[2]}, outside the project`);
    }
  }
  for (const m of text.matchAll(/\bcwd\s*:\s*(['"`])(\.\.(?:\/[^'"`]*)?)\1/g)) {
    found.push(`runs in ${m[2]}`);
  }
  for (const m of text.matchAll(/\bcwd\s*:\s*([^,}\n]+)/g)) {
    const path = literal(m[1]) === null ? value(m[1]) : null;
    if (path !== null && climbs(path)) found.push(`runs in ${path} (${m[1].trim()})`);
  }
  const spawners = 'execFileSync|execFile|spawnSync|spawn|execSync|exec|execa|execaSync|fork';
  for (const m of text.matchAll(new RegExp(`\\b(?:${spawners})\\s*\\(`, 'g'))) {
    const args = callArgs(text, (m.index ?? 0) + m[0].length).join(' ');
    for (const lit of args.matchAll(/(?<!\bcwd\s*:\s*)(['"`])(\.\.(?:\/[^'"`]*)?)\1/g)) {
      found.push(`hands ${lit[2]} to a command`);
    }
  }

  // 4. git, whose top level differs between this checkout and a project:
  // run directly, through execa, or in a shell command line a spawn runs.
  if (new RegExp(`\\b(?:${spawners})\\s*\\(\\s*(['"\`])git\\b`).test(text)) {
    found.push('runs git');
  } else if (
    [...text.matchAll(new RegExp(`\\b(?:${spawners})\\s*\\(`, 'g'))].some((m) =>
      /(['"`])(?:[^'"`]*(?:&&|;|\|)\s*)?git\s/.test(
        callArgs(text, (m.index ?? 0) + m[0].length).join(' '),
      ),
    )
  ) {
    found.push('runs git in a command line');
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
      'runs in .. (REPO)',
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

  // The forms the PR #632 review found the first census missed, each the
  // same climb spelled another way.
  it('a path read from the working directory with a literal first argument', () => {
    expect(at('tests/db/x.test.ts', "readFileSync(resolve('../services/n8n/db/init.sh'))")).toEqual(
      ["builds ../services/n8n/db/init.sh from '../services/n8n/db/init.sh'"],
    );
    expect(at('tests/db/x.test.ts', "const p = path.resolve('..', 'src');")).toEqual([
      "builds ../src from '..', 'src'",
    ]);
    expect(at('tests/unit/x.test.ts', "readFileSync(join('..', 'package.json'))")).toEqual([
      "builds ../package.json from '..', 'package.json'",
    ]);
  });

  it('the parent of the working directory', () => {
    expect(
      at('tests/db/x.test.ts', "execFileSync('npm', ['ls'], { cwd: dirname(process.cwd()) })"),
    ).toEqual(['takes .. as dirname(process.cwd())', 'runs in .. (dirname(process.cwd()))']);
  });

  it("the working directory or the file's own directory held in a variable first", () => {
    expect(
      at('tests/db/x.test.ts', "const ROOT = process.cwd();\nreadFileSync(join(ROOT, '..', 'x'));"),
    ).toEqual(["builds ../x from ROOT, '..', 'x'"]);
    expect(
      at(
        'tests/structural/x.test.ts',
        "const HERE = dirname(fileURLToPath(import.meta.url));\nconst REPO = join(HERE, '../../..');",
      ),
    ).toEqual(["builds .. from HERE, '../../..'"]);
    expect(
      at(
        'tests/structural/x.test.ts',
        "const HERE = path.dirname(url.fileURLToPath(import.meta.url));\njoin(HERE, '..', '..', '..');",
      ),
    ).toEqual(["builds .. from HERE, '..', '..', '..'"]);
  });

  it('a path spelled as a string, a glob, a command argument, or git in a command line', () => {
    // A template literal in the scanned source, spelled here without one.
    const cwdInterp = ['$', '{process.cwd()}'].join('');
    expect(at('tests/db/x.test.ts', `readFileSync(\`${cwdInterp}/../x\`)`)).toEqual([
      `builds ../x from ${cwdInterp}/../x`,
    ]);
    expect(at('tests/db/x.test.ts', "readFileSync(process.cwd() + '/../x')")).toEqual([
      "builds ../x from process.cwd() + '/../x'",
    ]);
    expect(at('tests/unit/x.test.ts', "globSync('../src/**')")).toEqual([
      'reads ../src/** from the working directory',
    ]);
    expect(at('tests/unit/x.test.ts', "readFileSync('/etc/hosts')")).toEqual([
      'reads /etc/hosts, outside the project',
    ]);
    expect(at('tests/unit/x.test.ts', "execFileSync('node', ['../src/cli.js'])")).toEqual([
      'hands ../src/cli.js to a command',
    ]);
    expect(at('tests/unit/x.test.ts', "await execa('git', ['status'])")).toEqual(['runs git']);
    expect(at('tests/unit/x.test.ts', "spawnSync('sh', ['-c', 'git grep foo'])")).toEqual([
      'runs git in a command line',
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
      'const cwd = process.cwd();',
      "readFileSync(join(cwd, 'package.json'));",
      'const HERE = dirname(fileURLToPath(import.meta.url));',
      "readFileSync(join(HERE, '..', 'fixtures', 'a.json'));",
      "readFileSync(resolve('src/client/App.tsx'));",
      "execFileSync('npx', ['vitest', 'run'], { cwd: process.cwd() });",
      "it('commits with git', () => {});",
      "writeFileSync('/dev/null', 'x');",
    ].join('\n');
    expect(at('tests/integration/server/x.test.ts', inside)).toEqual([]);
    expect(
      at('tests/unit/client/x.test.ts', "join(__dirname, '../../../content/docs/legal')"),
    ).toEqual([]);
  });
});
