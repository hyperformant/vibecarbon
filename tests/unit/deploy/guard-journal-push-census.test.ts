/**
 * CENSUS: every call of a guard journal setter is awaited.
 *
 * The failover journal, the write fence marker, the scale cutover journal
 * and the server replacement record are written locally and then sent to the
 * project's state bucket, and the setter rejects when the journal did not get
 * there (src/lib/state-copy.js, `guard`). The step each one guards (the
 * promotion, the fence, the cutover, the old server's removal) must not start
 * then. A call without `await` starts the step anyway and leaves the refusal
 * as an unhandled rejection.
 *
 * The flows call two of them through seams (`writeMarker`, `writeJournal`),
 * so those names are held to the same rule.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const SETTERS = [
  'writeFailoverJournal',
  'writeWriteFenceMarker',
  'writeScaleCutoverJournal',
  'recordPendingServerState',
  'writeMarker',
  'writeJournal',
];
const CALL = new RegExp(`\\b(${SETTERS.join('|')})\\s*\\(`, 'g');

const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

interface Call {
  file: string;
  name: string;
  awaited: boolean;
}

function calls(): Call[] {
  const out: Call[] = [];
  const src = join(REPO_ROOT, 'src');
  for (const file of sourceFiles(src, { exts: ['.js'], relativeTo: src })) {
    const text = stripComments(readFileSync(join(src, file), 'utf-8'));
    for (const m of text.matchAll(CALL)) {
      const before = text.slice(Math.max(0, m.index - 24), m.index);
      // The setter's own definition is not a call.
      if (/function\s+$/.test(before)) continue;
      out.push({ file, name: m[1], awaited: /\bawait\s+$/.test(before) });
    }
  }
  return out;
}

describe('guard journal setters are awaited at every call', () => {
  const found = calls();

  it('the census found the call sites it exists for', () => {
    // Guards the walker: a scan that finds nothing must fail here.
    expect(found.map((c) => `${c.file}: ${c.name}`).sort()).toEqual(
      [
        'failover.js: writeJournal',
        'failover.js: writeMarker',
        'lib/deploy/compose/ha.js: writeJournal',
        'lib/deploy/compose/ha.js: writeMarker',
        'lib/deploy/compose/scale-cutover.js: writeMarker',
        'scale.js: recordPendingServerState',
        'scale.js: recordPendingServerState',
        'scale.js: writeScaleCutoverJournal',
      ].sort(),
    );
  });

  it('none of them starts its step before the journal is in the bucket', () => {
    expect(found.filter((c) => !c.awaited).map((c) => `${c.file}: ${c.name}`)).toEqual([]);
  });

  it('each of the four setters sends its journal as a guard', () => {
    for (const [file, name] of [
      ['lib/deploy/failover-guard.js', 'writeFailoverJournal'],
      ['lib/deploy/write-fence.js', 'writeWriteFenceMarker'],
      ['lib/deploy/write-fence.js', 'writeScaleCutoverJournal'],
      ['lib/deploy/compose/server-state-sync.js', 'recordPendingServerState'],
    ]) {
      const text = stripComments(readFileSync(join(REPO_ROOT, 'src', file), 'utf-8'));
      const start = text.indexOf(`export async function ${name}(`);
      expect(start, `${name} is an async export of ${file}`).toBeGreaterThan(-1);
      const body = text.slice(start, text.indexOf('\n}\n', start));
      expect(body, name).toMatch(/await sendGuardJournal\(/);
    }
  });
});
