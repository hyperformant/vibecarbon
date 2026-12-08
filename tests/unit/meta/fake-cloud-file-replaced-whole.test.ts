/**
 * The fake cloud's state file (tests/integration/iac/fakecloud) is shared by
 * a test and the provider process Pulumi runs, and each reads it while the
 * other writes. writeFileSync empties the file first, so a read in that
 * moment parsed '' and the provider's create threw: main's Integration Tests
 * failed on it once (run 48101644204, resize-stall-every-command).
 *
 * Every write of that file is a rename, on both sides.
 */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { replaceFile } from '../../_shared/replace-file.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const IAC = join(REPO_ROOT, 'tests', 'integration', 'iac');

const READER = `
  import { readFileSync } from 'node:fs';
  const end = Date.now() + 400;
  let reads = 0, bad = 0;
  while (Date.now() < end) {
    reads++;
    try { JSON.parse(readFileSync(process.argv[1], 'utf8')); } catch { bad++; }
  }
  console.log(JSON.stringify({ reads, bad }));
`;

describe('the fake cloud file is replaced whole', () => {
  it('a process reading during replaceFile never gets a file it cannot parse', async () => {
    const dir = createTempDir('replace-file-');
    try {
      const file = join(dir, 'cloud.json');
      const text = JSON.stringify({ servers: Array.from({ length: 40 }, (_, i) => ({ id: i })) });
      replaceFile(file, text);
      const reader = spawn(process.execPath, ['--input-type=module', '-e', READER, file]);
      let out = '';
      reader.stdout.on('data', (d) => {
        out += d;
      });
      let exited = false;
      reader.on('exit', () => {
        exited = true;
      });
      while (!exited) {
        for (let i = 0; i < 50; i++) replaceFile(file, text);
        await new Promise((r) => setImmediate(r));
      }
      const { reads, bad } = JSON.parse(out);
      expect(reads).toBeGreaterThan(0);
      expect(bad).toBe(0);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('no iac integration test writes the cloud file in place (census)', () => {
    const offenders = readdirSync(IAC, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.test.ts'))
      .filter((f) => /writeFileSync\(\s*cloudFile\b/.test(readFileSync(join(IAC, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it("the provider's save renames a temp file over it", () => {
    const provider = readFileSync(join(IAC, 'fakecloud', 'provider.mjs'), 'utf8');
    const save = provider.match(/const save = \(cloud\) => \{[\s\S]*?\n\};/)?.[0] ?? '';
    expect(save).toMatch(/renameSync\(tmp, file\)/);
    expect(provider).not.toMatch(/writeFileSync\(file\b/);
  });
});
