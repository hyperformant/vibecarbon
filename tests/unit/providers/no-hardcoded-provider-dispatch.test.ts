/**
 * Census (final review Criticals #2/#3, Important #4/#5): no call site passes
 * a literal 'hetzner' to getObjectStorageProvider(), getProviderClass() or
 * resolveS3RegionFor() instead of resolving from envConfig via
 * providerIdFor()/providerFor(). On DigitalOcean that routed S3 and token
 * dispatch to Hetzner and every deploy died at S3 setup.
 *
 * src/lib/providers/ is excluded (its 'hetzner' default is the sanctioned
 * one). Each file is read as one string with a whitespace-tolerant regex,
 * because the offending calls put the literal on its own line.
 */
import { readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const SRC_ROOT = join(REPO_ROOT, 'src');
const EXEMPT_DIR = join(SRC_ROOT, 'lib', 'providers') + sep;

const HARDCODE_PATTERN =
  /(getObjectStorageProvider|resolveS3RegionFor|getProviderClass)\(\s*'hetzner'/;

describe("no hardcoded 'hetzner' provider-id literal at storage/token dispatch call sites", () => {
  it('no non-provider src/ file passes a hetzner literal into getObjectStorageProvider/resolveS3RegionFor/getProviderClass', () => {
    const files = sourceFiles(SRC_ROOT, { exts: ['.js'] }).filter((f) => !f.startsWith(EXEMPT_DIR));
    expect(files.length).toBeGreaterThan(50); // sanity: the walk actually found the tree

    const offenders: Array<{ file: string; match: string }> = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf-8');
      const match = content.match(HARDCODE_PATTERN);
      if (match) {
        offenders.push({ file, match: match[0].replace(/\s+/g, ' ') });
      }
    }

    expect(offenders).toEqual([]);
  });

  // Positive control: proves HARDCODE_PATTERN actually catches the
  // multi-line shape the review found (not just a same-line one), so a
  // silently-broken regex can't make the assertion above pass vacuously.
  it('pattern control: matches both single-line and multi-line hardcoded calls', () => {
    const singleLine = "getObjectStorageProvider('hetzner', accessKey, secretKey, region)";
    const multiLine = `getObjectStorageProvider(\n    'hetzner',\n    accessKey,\n    secretKey,\n  )`;
    const notHardcoded =
      'getObjectStorageProvider(providerIdFor(envConfig), accessKey, secretKey, region)';

    expect(HARDCODE_PATTERN.test(singleLine)).toBe(true);
    expect(HARDCODE_PATTERN.test(multiLine)).toBe(true);
    expect(HARDCODE_PATTERN.test(notHardcoded)).toBe(false);
  });
});
