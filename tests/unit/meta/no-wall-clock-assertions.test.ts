/**
 * Census: a unit test never asserts how long something took by the wall
 * clock. Under a full-suite load a 100 ms bound reads 137 (the autoscaler's
 * NodeGroupIncreaseSize test, 2026-12-02), and the hook fails a commit that
 * touched nothing near it. Prove ordering instead (a promise still pending
 * when the answer arrives), or move the clock with fake timers.
 *
 * What is counted: an `expect(` whose subject reads the clock
 * (`Date.now() - x`, `performance.now() - x`) or is a measured duration
 * (`elapsed`, `elapsedMs`, `*.ms`), compared with toBeLessThan(OrEqual).
 *
 * The allowlist is per file, with the number of sites and why each must stay.
 * It only shrinks: a new site, or a file not listed, fails.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const UNIT = join(REPO_ROOT, 'tests', 'unit');

const SUBJECT =
  /expect\(\s*(?:Date\.now\(\)\s*-|performance\.now\(\)\s*-|(?:\w+\.)?elapsed\w*\b|\w+\.ms\b)[^;]*?\.toBeLessThan(?:OrEqual)?\(/g;

const CEILING = 'a ceiling of seconds on a real subprocess, socket or script that must not hang';
const COMPLEXITY =
  'a linear-time guard against catastrophic backtracking: 200,000 repeats, so a quadratic read takes minutes, with a 5 s bound';

/** file (relative to tests/unit) -> [sites allowed, why they must stay]. */
const ALLOWED: Record<string, [number, string]> = {
  'lib/scp-transient-retry.test.ts': [1, `${CEILING} (real 5 s retry rung)`],
  'e2e/ssh-reachability.test.ts': [1, CEILING],
  'template/tls-snapshot-script.test.ts': [1, CEILING],
  'providers/s3-definite-answers.test.ts': [1, CEILING],
  'deploy/k8s-image-delivery.test.ts': [1, COMPLEXITY],
  'e2e/cli-runner-process-group.test.ts': [1, CEILING],
  'deploy/flux-placeholders.test.ts': [1, COMPLEXITY],
  'e2e/provider-view.test.ts': [1, `${CEILING} (a 60 ms bound read against 1.5 s)`],
  'deploy/app-health-probe-script.test.ts': [5, `${CEILING}, real curl timeouts`],
  'deploy/walg-archive-script-parity.test.ts': [1, CEILING],
  'deploy/boot-timing.test.ts': [1, CEILING],
  'deploy/pod-exec-bounds.test.ts': [2, `${CEILING} (a hung exec must be cut)`],
  'lib/command.test.ts': [1, CEILING],
  'lib/version-channel.test.ts': [2, CEILING],
  'backup/backup-lock-wait.test.ts': [2, CEILING],
  'deploy/remote-marker.test.ts': [3, `${CEILING}, a real bash script`],
  'deploy/k8s-tls-restore.test.ts': [1, CEILING],
  'access/operator-ip-everywhere.test.ts': [
    1,
    'a stamp written moments ago is within 60 s: freshness, not a duration',
  ],
};

describe('no unit test asserts a wall-clock duration', () => {
  const found = new Map<string, number>();
  for (const abs of sourceFiles(UNIT, { exts: ['.ts'] })) {
    const hits = readFileSync(abs, 'utf-8').match(SUBJECT)?.length ?? 0;
    if (hits > 0 && !abs.endsWith('no-wall-clock-assertions.test.ts'))
      found.set(relative(UNIT, abs), hits);
  }

  it('has no site beyond the allowlist', () => {
    const over = [...found]
      .filter(([file, n]) => n > (ALLOWED[file]?.[0] ?? 0))
      .map(([file, n]) => `${file}: ${n} (allowed ${ALLOWED[file]?.[0] ?? 0})`);
    expect(over, 'prove ordering, or use fake timers; do not bound the clock').toEqual([]);
  });

  it('lists only sites that still exist', () => {
    const stale = Object.entries(ALLOWED)
      .filter(([file, [n]]) => (found.get(file) ?? 0) < n)
      .map(([file]) => file);
    expect(stale, 'shrink the allowlist').toEqual([]);
  });
});
