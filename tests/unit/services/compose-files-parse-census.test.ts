/**
 * Every compose file Dependabot reads must be YAML as it sits in the repo.
 *
 * Dependabot parses carbon/ and services/<add-on>/compose/ with a plain YAML
 * loader, placeholders unfilled. An unquoted `{{PROJECT_NAME}}-redis` reads as
 * a flow mapping and fails the parse, and one bad file fails the whole
 * docker-compose update: no compose image moved from 2026-10-31 to 2026-12-02
 * for that reason. Quote a value that begins with a placeholder.
 */
import { execFileSync } from 'node:child_process';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

const files = execFileSync(
  'git',
  ['ls-files', 'carbon/docker-compose*.yml', 'services/*/compose/*.yml'],
  { cwd: REPO_ROOT, encoding: 'utf8' },
)
  .split('\n')
  .filter(Boolean);

describe('compose files parse as plain YAML', () => {
  it('there are files to check (never vacuously green)', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it.each(files)('%s', (file) => {
    // Compose's merge tags are valid YAML that js-yaml has no type for.
    const text = readRepoFile(file).replace(/!(reset|override)\b[ \t]*/g, '');
    expect(() => load(text)).not.toThrow();
  });
});
