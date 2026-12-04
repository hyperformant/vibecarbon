import { describe, expect, it } from 'vitest';
import { escapeRegExp } from '../../_shared/regexp.js';
import { readRepoFile, stripComments } from '../../_shared/source-files.js';

/**
 * Escape-class guard: every FILE the core compose files bind-mount from
 * ./volumes/ must be (a) scaffolded by `vibecarbon create` and (b) shipped
 * to the server by the deploy bundle. A file missing from either list makes
 * Docker auto-create an empty DIRECTORY at the mount source — the service
 * then dies with "Is a directory".
 *
 * This class has bitten THREE times: wal-archive.sh (postgres archive exit
 * 126, see create.js's comment), then two db init mount sources together
 * (db init aborted, every db-connected service crash-looped on SASL auth —
 * RCA: kept compose rig e1, 2026-08-06). Grep-level, so it runs in the unit
 * tier.
 */

const composeSources = [
  ...readRepoFile('carbon/docker-compose.yml').matchAll(/\.\/(volumes\/[A-Za-z0-9._/-]+)/g),
  ...readRepoFile('carbon/docker-compose.prod.yml').matchAll(/\.\/(volumes\/[A-Za-z0-9._/-]+)/g),
].map((m) => m[1]);

// FILE mounts only (last path segment carries an extension). Directory
// mounts (e.g. ./volumes/traefik) are created wholesale by other paths.
const fileMounts = [...new Set(composeSources)].filter((p) =>
  /\.[a-z]+$/.test(p.split('/').at(-1) ?? ''),
);

describe('compose file bind-mount sources', () => {
  it('found exactly the known mounts (sanity — regex still matches the compose files)', () => {
    // The real set, pinned exactly: the lean stack bind-mounts three files
    // (the WAL archive script, the lineage prefix walg-env.sh both wal-g
    // callers source, and the db entrypoint guard) and one directory
    // (Traefik's). A regex that
    // stops matching fails here instead of silently testing nothing, and a
    // new mount must be added here, which is the moment to check it is
    // scaffolded and shipped (the cases below).
    expect([...new Set(composeSources)].sort()).toEqual([
      'volumes/db/db-guard.sh',
      'volumes/db/wal-archive.sh',
      'volumes/db/walg-env.sh',
      'volumes/traefik',
    ]);
    expect(fileMounts.sort()).toEqual([
      'volumes/db/db-guard.sh',
      'volumes/db/wal-archive.sh',
      'volumes/db/walg-env.sh',
    ]);
  });

  it.each(fileMounts)('%s is scaffolded by create.js', (rel) => {
    const createSrc = readRepoFile('src/create.js');
    // Must match the SOURCE argument position — `join(projectDir, '<rel>')`
    // destination args also contain the literal and must not satisfy this.
    const asCopySource = new RegExp(`copyTemplate\\(\\s*'${escapeRegExp(rel)}'`);
    expect(
      asCopySource.test(createSrc),
      `${rel} is bind-mounted by a core compose file but create.js never copies it — ` +
        'the scaffold ships without it and Docker mounts an empty directory on the server.',
    ).toBe(true);
  });

  it.each([...new Set(fileMounts.map((p) => p.split('/').slice(0, 2).join('/')))])(
    '%s is shipped to the server by the deploy bundle',
    (dir) => {
      const bundleSrc = readRepoFile('src/lib/deploy/bundle.js');
      expect(
        bundleSrc.includes(`'${dir}'`),
        `${dir} holds bind-mount sources but bundle.js never ships it — ` +
          'the server gets auto-created directories instead of the files.',
      ).toBe(true);
    },
  );

  it('template files exist for every file mount', () => {
    for (const rel of fileMounts) {
      expect(() => readRepoFile(`carbon/${rel}`), `carbon/${rel} missing`).not.toThrow();
    }
  });
});

/**
 * Fourth member of the class (docker-compose.dev-init.yml, 2026-08-15):
 * create.js scaffolded the dev-repo-only generated overlay, whose
 * super-admin.generated.sql mount source is never scaffolded — Docker mounted
 * an auto-created directory over /tmp/super-admin.sql and db:migrate aborted
 * on the first `up` of every fresh project. Two guards close it:
 *
 * 1. The mount walk above only covered docker-compose.yml + prod.yml. Walk
 *    EVERY compose file create.js scaffolds: each of its ./volumes file
 *    mounts must itself be scaffolded.
 * 2. The bug shipped only from a dev checkout because the npm tarball
 *    excludes the file (copyTemplate silently skips missing sources) — a
 *    local create and a packaged create must not diverge, so no copyTemplate
 *    source may be excluded by carbon/.npmignore.
 */

// Code only: a copyTemplate call quoted in a comment scaffolds nothing.
const copyTemplateSources = [
  ...stripComments(readRepoFile('src/create.js')).matchAll(/copyTemplate\(\s*'([^']+)'/g),
].map((m) => m[1]);

describe('compose files scaffolded by create.js', () => {
  const composeSources = copyTemplateSources.filter((p) => /^docker-compose[^/]*\.yml$/.test(p));
  const fileMountsOf = (compose: string) =>
    [...readRepoFile(`carbon/${compose}`).matchAll(/\.\/(volumes\/[A-Za-z0-9._/-]+)/g)]
      .map((m) => m[1])
      .filter((p) => /\.[a-z]+$/.test(p.split('/').at(-1) ?? ''));

  it('walks every scaffolded compose file and finds the file mounts each one has', () => {
    // Pinned per file, so a walk that stops matching, or a compose file
    // whose mounts are only directories (prod.yml), cannot pass on zero
    // checks. A new mount or compose file is added here, which is the moment
    // to scaffold its mount sources too.
    expect(Object.fromEntries(composeSources.map((f) => [f, fileMountsOf(f)]))).toEqual({
      'docker-compose.yml': [
        'volumes/db/wal-archive.sh',
        'volumes/db/walg-env.sh',
        'volumes/db/db-guard.sh',
      ],
      'docker-compose.prod.yml': [],
      'docker-compose.override.yml': [
        'volumes/traefik/middlewares.dev.yml',
        'volumes/s3/garage.toml',
      ],
    });
  });

  it.each(composeSources.flatMap((f) => fileMountsOf(f).map((rel) => [f, rel])))(
    '%s bind-mounts ./%s, which create.js scaffolds',
    (compose, rel) => {
      expect(
        copyTemplateSources.includes(rel),
        `${compose} is scaffolded and bind-mounts ./${rel}, but create.js never copies ${rel}: ` +
          'Docker auto-creates a directory there and the service dies with "Is a directory".',
      ).toBe(true);
    },
  );
});

describe('create.js copy sources vs the npm tarball', () => {
  // Literal paths plus simple `*.ext`-style globs — the only pattern shapes
  // carbon/.npmignore currently uses for files.
  const npmignore = readRepoFile('carbon/.npmignore')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  const excludedBy = (src: string) =>
    npmignore.find((pat) => {
      if (pat === src || pat === `/${src}`) return true;
      if (pat.startsWith('*') && src.endsWith(pat.slice(1))) return true;
      return false;
    });

  it.each(copyTemplateSources)('%s is not excluded from the published template', (src) => {
    const pat = excludedBy(src);
    expect(
      pat === undefined,
      `create.js scaffolds ${src}, but carbon/.npmignore excludes it (pattern "${pat}") — ` +
        'a packaged create silently skips it while a dev-checkout create ships it, ' +
        'so the two scaffolds diverge (this is how docker-compose.dev-init.yml broke fresh projects).',
    ).toBe(true);
  });
});
