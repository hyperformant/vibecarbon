/**
 * M3 Task 4: k8s manifests that provision a PVC route their StorageClass
 * through `{{K8S_STORAGE_CLASS}}`, rendered at deploy time by
 * `renderK8sStorageClassPlaceholder` (k3s.js): storageClassName is immutable
 * after create and the provider is known only per environment. A hardcoded
 * literal breaks every other provider's PVCs. Each provider's
 * K8S_STORAGE_CLASS literal is banned outside its own file:
 *   1. in carbon/k8s/ and services/ manifests, entirely (carbon/node_modules
 *      is not walked);
 *   2. in src/, except as the quoted value of that static (backtick doc
 *      references are not flagged).
 */
import { readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const CARBON_K8S_ROOT = join(REPO_ROOT, 'carbon', 'k8s');
const SERVICES_ROOT = join(REPO_ROOT, 'services');
const SRC_ROOT = join(REPO_ROOT, 'src');

// One row per registered provider: its sanctioned StorageClass literal and
// the ONE file allowed to carry it. Derived from the registry (2026-08-07
// test-architecture audit) — until then only Hetzner's `hcloud-volumes` was
// guarded, so a hardcode of DO's `do-block-storage` (or any future
// provider's literal) would have shipped unswept.
const PROVIDER_ROWS: Array<[string, string, string]> = Object.entries(PROVIDERS).map(
  ([id, Provider]) => [
    id,
    Provider.K8S_STORAGE_CLASS,
    join(SRC_ROOT, 'lib', 'providers', `${id}.js`),
  ],
);

const bareLiteralPattern = (literal: string) => new RegExp(`\\b${literal}\\b`);
const quotedLiteralPattern = (literal: string) => new RegExp(`['"]${literal}['"]`);

function walkJsFiles(dir: string): string[] {
  return sourceFiles(dir).filter((f) => f.endsWith('.js'));
}

describe.each(PROVIDER_ROWS)(
  'no hardcoded %s StorageClass literal (%s) outside its own provider file',
  (_id, literal, homeFile) => {
    it('k8s manifests (carbon/k8s/, services/) never hardcode the bare scalar', () => {
      const files = [...sourceFiles(CARBON_K8S_ROOT), ...sourceFiles(SERVICES_ROOT)];
      expect(files.length).toBeGreaterThan(50); // sanity: the walk actually found the trees

      const offenders: Array<{ file: string; match: string }> = [];
      for (const file of files) {
        const content = readFileSync(file, 'utf-8');
        const match = content.match(bareLiteralPattern(literal));
        if (match) {
          offenders.push({ file: file.replace(`${process.cwd()}${sep}`, ''), match: match[0] });
        }
      }

      expect(offenders).toEqual([]);
    });

    it('src/ never hardcodes the quoted string outside the provider file', () => {
      const files = walkJsFiles(SRC_ROOT).filter((f) => f !== homeFile);
      expect(files.length).toBeGreaterThan(50); // sanity: the walk actually found the tree

      const offenders: Array<{ file: string; match: string }> = [];
      for (const file of files) {
        const content = readFileSync(file, 'utf-8');
        const match = content.match(quotedLiteralPattern(literal));
        if (match) {
          offenders.push({ file: file.replace(`${process.cwd()}${sep}`, ''), match: match[0] });
        }
      }

      expect(offenders).toEqual([]);

      // The provider's own file must still carry the sanctioned static — an
      // empty exemption list would let this whole guard pass vacuously if
      // the static were ever deleted outright.
      expect(readFileSync(homeFile, 'utf-8')).toMatch(quotedLiteralPattern(literal));
    });
  },
);

describe('storage-class guard population', () => {
  it('every registered provider declares a distinct K8S_STORAGE_CLASS (not vacuously green)', () => {
    expect(PROVIDER_ROWS.length).toBeGreaterThanOrEqual(2);
    const literals = PROVIDER_ROWS.map(([, literal]) => literal);
    expect(new Set(literals).size).toBe(literals.length);
  });

  // Positive control: proves both pattern factories actually catch a
  // reintroduced hardcode (bare YAML scalar AND quoted JS string) and don't
  // flag the backtick-wrapped doc-comment cross-references that legitimately
  // mention the value for documentation (base.js, digitalocean.js).
  it('pattern control: bare + quoted forms match, backtick doc comments do not', () => {
    for (const literal of ['hcloud-volumes', 'do-block-storage']) {
      const yamlLine = `  storageClassName: ${literal}`;
      const jsAssignment = `  static K8S_STORAGE_CLASS = '${literal}';`;
      const jsDoubleQuoted = `  const x = "${literal}";`;
      const docComment = `   * default (e.g. Hetzner's \`${literal}\`, DigitalOcean's`;
      const placeholder = '  storageClassName: {{K8S_STORAGE_CLASS}}';

      expect(bareLiteralPattern(literal).test(yamlLine)).toBe(true);
      expect(bareLiteralPattern(literal).test(placeholder)).toBe(false);

      expect(quotedLiteralPattern(literal).test(jsAssignment)).toBe(true);
      expect(quotedLiteralPattern(literal).test(jsDoubleQuoted)).toBe(true);
      expect(quotedLiteralPattern(literal).test(docComment)).toBe(false);
    }
  });
});
