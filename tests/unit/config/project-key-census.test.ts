import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROJECT_KEY_OWNER } from '../../../src/lib/config.js';
import {
  matchClose,
  mutators,
  objectLiteralKeys,
  type Source,
} from '../../_shared/config-mutators.js';
import { escapeRegExp } from '../../_shared/regexp.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

/**
 * Census: every top-level key a mutator in src/ touches is a row of
 * PROJECT_KEY_OWNER (src/lib/config.js), and every row still has a writer.
 *
 * The table decides which of the two project files a key is written to. A key
 * it does not list makes updateProjectConfig throw, so a writer added without
 * a row would fail at its first write on a real project: this walk fails it
 * here first. A row whose last writer was removed fails too, so the table
 * never keeps a key nothing sets.
 *
 * What the walk reads: each `updateProjectConfig(` mutator's body (also under
 * a name bound by `<name> = updateProjectConfig`, an injected default), for
 * `<param>.<key>` (any read or write), `delete <param>.<key>`, and the keys of
 * `Object.assign(<param>, { ... })` or of an object literal the mutator
 * returns.
 *
 * What it does not see inline: a mutator that hands its argument to a
 * function. Each such function is listed in HELPERS, its body is walked the
 * same way, and it names a test that runs it through the real
 * updateProjectConfig, so the write-time throw covers whatever a walk over
 * source text misses. A helper that is not listed fails the census.
 */

const SRC = join(REPO_ROOT, 'src');

const sources: Source[] = sourceFiles(SRC, { exts: ['.js'] }).map((file) => ({
  rel: relative(SRC, file),
  text: readFileSync(file, 'utf-8'),
}));

/** The one key no code writes: an operator sets the state-bucket pin by hand. */
const HAND_SET = ['stateBucket'];

/**
 * Functions a mutator hands its config argument to, by name: where each
 * lives, and the test that runs it against the real updateProjectConfig (no
 * stand-in for lib/config.js), so an unknown key it wrote would throw there.
 */
const HELPERS: Record<string, { file: string; test: string }> = {
  // destroy's project-level fields: the retained bucket, the generation, the fence findings.
  writeProjectLevelFields: {
    file: 'destroy.js',
    test: 'tests/unit/deploy/app-storage-credential.test.ts',
  },
  // Marks on destroyed environments' records. Called by the two below and by destroy.
  recordFenceFindings: {
    file: join('lib', 'deploy', 'app-storage-credential.js'),
    test: 'tests/unit/deploy/app-storage-credential.test.ts',
  },
  // The deploy's final fence record: recordFenceFindings plus the unfenced marks.
  recordFenceOutcome: {
    file: join('lib', 'deploy', 'app-storage-credential.js'),
    test: 'tests/unit/deploy/hetzner-app-key-fence.test.ts',
  },
  markUnfencedBuckets: {
    file: join('lib', 'deploy', 'app-storage-credential.js'),
    test: 'tests/unit/deploy/hetzner-app-key-fence.test.ts',
  },
  // configure cicd's note that Flux ships an environment's code.
  recordFluxShipsCode: {
    file: join('lib', 'deploy', 'flux-ships-code.js'),
    test: 'tests/unit/configure/cicd-operator-ip-gate.test.ts',
  },
  // Read-only: the operator allowlist as recorded.
  loadOperatorCidrs: {
    file: join('lib', 'operator-ip.js'),
    test: 'tests/unit/access/operator-cidrs-fresh.test.ts',
  },
};

type Body = { at: string; param: string; body: string };

/** Every `<param>.<key>` the body names, read or written. */
function touchedKeys({ param, body }: Body): string[] {
  const access = new RegExp(`(?<![\\w$.])${escapeRegExp(param)}\\??\\.([A-Za-z_$][\\w$]*)`, 'g');
  return [...body.matchAll(access)].map((m) => m[1]);
}

/** The object literals whose keys land on the config: Object.assign's, and a returned one. */
function assignedLiterals({ param, body }: Body): { keys: string[]; unreadable: boolean } {
  const keys: string[] = [];
  let unreadable = false;
  const assign = new RegExp(`\\bObject\\.assign\\(\\s*${escapeRegExp(param)}\\s*,\\s*`, 'g');
  for (let m = assign.exec(body); m; m = assign.exec(body)) {
    const open = m.index + m[0].length;
    if (body[open] === '{') keys.push(...objectLiteralKeys(body, open));
    else unreadable = true;
  }
  // `(config) => ({ ...config, key: value })`: the replacement's own keys.
  const returned = /^\(\s*\{/.exec(body);
  if (returned) keys.push(...objectLiteralKeys(body, body.indexOf('{')));
  return { keys, unreadable };
}

/** Top-level keys the body writes: assigned, deleted, or laid on by a literal. */
function writtenKeys(b: Body): string[] {
  const p = escapeRegExp(b.param);
  const assign = new RegExp(
    `(?<![\\w$.])${p}\\.([A-Za-z_$][\\w$]*)\\s*(?:\\?\\?|\\|\\||&&|[-+*/])?=(?![=>])`,
    'g',
  );
  const del = new RegExp(`\\bdelete\\s+${p}\\.([A-Za-z_$][\\w$]*)\\s*[;\\n)]`, 'g');
  return [
    ...[...b.body.matchAll(assign)].map((m) => m[1]),
    ...[...b.body.matchAll(del)].map((m) => m[1]),
    ...assignedLiterals(b).keys,
  ];
}

/** The functions the body passes its bare config argument to. */
function handedTo({ param, body }: Body): string[] {
  const call = new RegExp(
    `([A-Za-z_$][\\w$.]*)\\(\\s*(?:[^()]*,\\s*)?${escapeRegExp(param)}\\s*[,)]`,
    'g',
  );
  return [...body.matchAll(call)].map((m) => m[1]).filter((name) => !name.startsWith('Object.'));
}

/** A listed helper's first parameter and body, read from its file. */
function helperBody(name: string, all: Source[] = sources): Body | null {
  const src = all.find(({ rel }) => rel === HELPERS[name]?.file);
  const decl = src && new RegExp(`\\bfunction\\s+${escapeRegExp(name)}\\(`).exec(src.text);
  if (!src || !decl) return null;
  const open = decl.index + decl[0].length - 1;
  const close = matchClose(src.text, open);
  const param = /^\s*([A-Za-z_$][\w$]*)/.exec(src.text.slice(open + 1, close))?.[1];
  const bodyOpen = src.text.indexOf('{', close);
  if (!param) return null;
  return {
    at: `${src.rel}:${name}`,
    param,
    body: src.text.slice(bodyOpen, matchClose(src.text, bodyOpen) + 1),
  };
}

/** Every body that can change the config: the mutators, and the helpers they reach. */
function bodies(all: Source[] = sources): Body[] {
  const inline = all.flatMap(mutators).flatMap(({ at, param, body }) => {
    return param ? [{ at, param, body }] : [];
  });
  const helpers = Object.keys(HELPERS).flatMap((name) => helperBody(name, all) ?? []);
  return [...inline, ...helpers];
}

function offenders(all: Source[] = sources): string[] {
  return bodies(all).flatMap((b) => {
    const problems: string[] = [];
    for (const key of new Set([...touchedKeys(b), ...assignedLiterals(b).keys])) {
      if (!Object.hasOwn(PROJECT_KEY_OWNER, key)) {
        problems.push(`${b.at}: "${key}" is not in PROJECT_KEY_OWNER`);
      }
    }
    if (assignedLiterals(b).unreadable) {
      problems.push(`${b.at}: Object.assign from something the walk cannot read the keys of`);
    }
    for (const name of handedTo(b)) {
      if (!Object.hasOwn(HELPERS, name)) {
        problems.push(`${b.at}: hands the config to ${name}, which is not in HELPERS`);
      }
    }
    return problems;
  });
}

describe('PROJECT_KEY_OWNER covers every key a mutator touches', () => {
  it('every row names one of the two files', () => {
    expect(Object.keys(PROJECT_KEY_OWNER).length).toBeGreaterThan(10);
    for (const [key, owner] of Object.entries(PROJECT_KEY_OWNER)) {
      expect(['config', 'state'], key).toContain(owner);
    }
  });

  it('no mutator or helper in src/ touches a key outside the table', () => {
    expect(
      offenders(),
      'Add the key to PROJECT_KEY_OWNER in src/lib/config.js: config if it is the same on ' +
        'every machine and belongs in git, state if a deploy or this machine records it.',
    ).toEqual([]);
  });

  it('every row except the hand-set pin has a writer in src/', () => {
    const written = new Set(bodies().flatMap(writtenKeys));
    const dead = Object.keys(PROJECT_KEY_OWNER).filter(
      (key) => !HAND_SET.includes(key) && !written.has(key),
    );
    expect(dead, 'no mutator writes these any more: remove the rows').toEqual([]);
    for (const key of HAND_SET) {
      expect(written.has(key), `${key} has a writer now: take it out of HAND_SET`).toBe(false);
    }
  });

  it('every helper is found, is reached by a mutator, and names a test on the real writer', () => {
    const reached = new Set(bodies().flatMap(handedTo));
    for (const [name, { test }] of Object.entries(HELPERS)) {
      expect(helperBody(name), `${name} is not where HELPERS says it is`).not.toBeNull();
      expect(reached.has(name), `no mutator hands its config to ${name} any more`).toBe(true);
      expect(existsSync(join(REPO_ROOT, test)), `${test} does not exist`).toBe(true);
      const text = readFileSync(join(REPO_ROOT, test), 'utf-8');
      // The real updateProjectConfig: no stand-in for lib/config.js in that file.
      expect(text, `${test} replaces lib/config.js`).not.toMatch(
        /projectConfigStore|vi\.mock\(\s*['"][^'"]*\/lib\/config\.js['"]/,
      );
    }
  });

  it('the walk sees the writers it guards', () => {
    expect(sources.flatMap(mutators).length).toBeGreaterThan(20);
    const written = new Set(bodies().flatMap(writtenKeys));
    // One key from each shape: an assignment, a delete, Object.assign, a helper's write.
    for (const key of ['environments', 'retiredAppKeys', 'projectName', 'stateBucketGeneration']) {
      expect(written.has(key), key).toBe(true);
    }
  });
});

describe('the census catches the shapes it exists for', () => {
  const planted = (text: string): Source[] => [{ rel: join('lib', 'planted.js'), text }];

  it('an assignment, a nullish assignment, a delete and a read of an unknown key', () => {
    for (const line of [
      'config.surprise = 1;',
      'config.surprise ??= {};',
      'delete config.surprise;',
      'const s = config?.surprise?.deep;',
      'config.surprise.deep = 1;',
    ]) {
      expect(offenders(planted(`updateProjectConfig((config) => {\n  ${line}\n});`)), line).toEqual(
        [expect.stringMatching(/"surprise" is not in PROJECT_KEY_OWNER/)],
      );
    }
  });

  it('a key laid on by Object.assign or by a returned literal', () => {
    expect(
      offenders(
        planted('updateProjectConfig((c) => Object.assign(c, { projectName, surprise: 1 }));'),
      ),
    ).toEqual([expect.stringMatching(/"surprise"/)]);
    expect(
      offenders(planted('updateProjectConfig((c) => ({ ...c, services: {}, surprise }));')),
    ).toEqual([expect.stringMatching(/"surprise"/)]);
    expect(offenders(planted('updateProjectConfig((c) => Object.assign(c, defaults()));'))).toEqual(
      [expect.stringMatching(/cannot read the keys/)],
    );
  });

  it('a mutator that hands its argument to a function nobody listed', () => {
    expect(offenders(planted('updateProjectConfig((c) => stamp(c, results));'))).toEqual([
      expect.stringMatching(/hands the config to stamp/),
    ]);
    expect(offenders(planted('updateProjectConfig((c) => {\n  stamp(results, c);\n});'))).toEqual([
      expect.stringMatching(/hands the config to stamp/),
    ]);
  });

  it('a writer called through an injected name', () => {
    // `<name> = updateProjectConfig` as a parameter's default, so a test can pass a stand-in.
    const aliased = (name: string) =>
      planted(
        `export function record(env, ${name} = updateProjectConfig) {\n` +
          `  hash.${name}(env);\n  ${name}((onDisk) => {\n    onDisk.surprise = env;\n  });\n}`,
      );
    for (const name of ['update', 'updateConfig']) {
      expect(offenders(aliased(name)), name).toEqual([expect.stringMatching(/"surprise"/)]);
    }
    // The result of a call is no alias.
    expect(
      offenders(
        planted('const written = updateProjectConfig((c) => c);\nwritten((c) => c.surprise);'),
      ),
    ).toEqual([]);
  });

  it('passes a mutator that stays inside the table', () => {
    const fine = `updateProjectConfig((config) => {
  const env = config.environments?.[name];
  if (env) env.surprise = 1;
  config.services = { ...(config.services ?? {}), redis: true };
});`;
    expect(offenders(planted(fine))).toEqual([]);
    expect(writtenKeys({ at: 'x', param: 'config', body: fine })).toEqual(['services']);
  });
});
