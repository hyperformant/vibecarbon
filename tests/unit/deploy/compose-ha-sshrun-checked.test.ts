import { describe, expect, it } from 'vitest';
import { sshRunChecked } from '../../../src/lib/deploy/compose/index.js';
import { readRepoFile, stripComments } from '../../_shared/source-files.js';

// `sshRun` never throws; it answers `false` (the poll loops rely on that).
// So in ha.js two shapes are bugs:
//   1. `await sshRun(...)` with the result discarded: a failed CREATE ROLE
//      surfaced minutes later as `role "replicator" does not exist`.
//   2. `try { await sshRun(...) } catch { ... }`: the catch cannot run.
//      Failover's split-brain step printed "Old primary services stopped"
//      even when the old primary was unreachable, the usual reason to fail
//      over. (A ready-wait loop combining both is gone with the restart it
//      waited on: no-warm-primary-restart-census.test.ts.)
const haSrc = readRepoFile('src/lib/deploy/compose/ha.js');

/** Commands that must abort the deploy when they fail. */
const MUST_SUCCEED = [
  { what: 'replicator role', label: 'replicator role \\+ replication slot creation' },
  { what: 'slot re-create', label: 'replication-slot re-create on the primary' },
  { what: 'primary repl-gateway', label: "primary's repl-gateway start" },
  { what: 'standby repl-gateway', label: "standby's repl-gateway start" },
];

describe('compose-ha: commands that must succeed use sshRunChecked', () => {
  it('sshRunChecked throws when the underlying run answers false', async () => {
    const failing = async () => false;
    await expect(
      sshRunChecked('10.0.0.1', '/tmp/key', 'true', { what: 'demo step', runImpl: failing }),
    ).rejects.toThrow(/demo step failed on 10\.0\.0\.1/);
  });

  it.each(MUST_SUCCEED)('$what is issued through sshRunChecked', ({ label }) => {
    // The label inside the sshRunChecked( call's own statement: the same
    // options on a plain sshRun( would never throw.
    expect(stripComments(haSrc)).toMatch(new RegExp(`sshRunChecked\\([^;]*what: ['"]${label}['"]`));
  });

  it('no `try { await sshRun(...) } catch` remains — sshRun cannot throw', () => {
    // A catch around a bare sshRun is always dead code. Matches the await and
    // the catch within a short window so an unrelated try/catch does not trip.
    // Judge CODE, not prose: the fix's own comments quote the broken shape.
    const code = haSrc
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    const deadCatch = /try\s*\{\s*await sshRun\((?:[^}]|\}(?!\s*catch))*?\}\s*catch/g;
    const hits = code.match(deadCatch) ?? [];
    expect(
      hits,
      'sshRun answers `false` and never throws, so this catch can never run. ' +
        'Either check the return value explicitly or use sshRunChecked.',
    ).toEqual([]);
  });

  it('failover reports split-brain risk instead of asserting success', () => {
    // The old primary's stop is the one failover flow's, for both tiers.
    const flowSrc = readRepoFile('src/lib/deploy/failover-flow.js');
    expect(flowSrc).toMatch(/SPLIT-BRAIN RISK/);
    expect(flowSrc, 'the spinner must not claim the old primary stopped when it did not').toMatch(
      /Old primary NOT stopped/,
    );
  });
});
