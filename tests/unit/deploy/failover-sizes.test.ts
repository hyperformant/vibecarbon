/**
 * lib/deploy/failover-sizes.js: the sizes failover keeps, and what it says
 * about them at the end. Pure: each case is the input and the words a user
 * sees. failover/failover-keep-sizes.test.ts drives the same rules through
 * the real converge; failover/pilot-flow.test.ts pins where the end report
 * prints.
 */
import { describe, expect, it } from 'vitest';
import {
  keptStandbySizes,
  NEVER_RESIZES_WHY,
  oldPrimarySizes,
  promotedSizeReport,
  resizeGuardHint,
  resizeRefusalLines,
} from '../../../src/lib/deploy/failover-sizes.js';

const server = (name: string, role: string, type: string | null) => ({ name, role, type });
const PILOT = [server('m', 'master', 'cx23'), server('d', 'db', 'cx23')];

describe('keptStandbySizes', () => {
  it('nothing read: the record, and the requested worker size, as before', () => {
    expect(
      keptStandbySizes({
        servers: null,
        record: { master: 'cx33', db: undefined },
        workerType: 'cx23',
        override: 'cpx31',
      }),
    ).toEqual({
      master: 'cx33',
      db: undefined,
      worker: 'cpx31',
      live: false,
      drain: [],
      lines: [],
      asked: null,
    });
  });

  it('what runs wins over the record, with one line per role that disagrees', () => {
    const kept = keptStandbySizes({
      servers: [server('m', 'master', 'cx33'), server('d', 'db', 'cx23')],
      record: { master: 'cx23', db: 'CX23' },
      workerType: 'cx23',
    });
    expect(kept).toMatchObject({ master: 'cx33', db: 'cx23', worker: 'cx23', live: true });
    expect(kept.lines).toEqual([
      `the standby's master runs cx33, not cx23 as .vibecarbon/state.json records, so it stays on cx33: ${NEVER_RESIZES_WHY}.`,
    ]);
  });

  it('a role the state holds no size for keeps the record', () => {
    const kept = keptStandbySizes({
      servers: [server('m', 'master', null), server('d', 'db', 'cx23')],
      record: { master: 'cx33' },
      workerType: 'cx23',
    });
    expect(kept.master).toBe('cx33');
  });

  it('no workers yet: -server-type when given, else the spec, and nothing to drain', () => {
    expect(
      keptStandbySizes({ servers: PILOT, record: {}, workerType: 'cx23', override: 'cpx31' }),
    ).toMatchObject({ worker: 'cpx31', drain: [], lines: [] });
    expect(keptStandbySizes({ servers: PILOT, record: {}, workerType: 'cx23' })).toMatchObject({
      worker: 'cx23',
      drain: [],
    });
  });

  it('workers on the size it asks for stay, case aside', () => {
    const servers = [...PILOT, server('w1', 'worker', 'cpx31')];
    const kept = keptStandbySizes({ servers, record: {}, workerType: 'cx23', override: 'CPX31' });
    expect(kept).toMatchObject({ worker: 'CPX31', drain: [], lines: [] });
  });

  it('workers on another size: all drained, every worker on the size asked for, said once', () => {
    const servers = [...PILOT, server('w1', 'worker', 'cx23'), server('w2', 'worker', 'cx23')];
    const kept = keptStandbySizes({ servers, record: {}, workerType: 'cx23', override: 'cpx31' });
    expect(kept).toMatchObject({ worker: 'cpx31', drain: ['w1', 'w2'] });
    expect(kept.lines).toEqual([
      `the standby's 2 workers run cx23, not the cpx31 this failover brings up, so it removes both first and starts every worker on cpx31: a cluster's workers all take one size, and ${NEVER_RESIZES_WHY}.`,
    ]);
    const one = [...PILOT, server('w1', 'worker', 'cpx31')];
    expect(keptStandbySizes({ servers: one, record: {}, workerType: 'cx23' }).lines[0]).toMatch(
      /^the standby's 1 worker runs cpx31, not the cx23 this failover brings up, so it removes it first /,
    );
  });

  it('workers on more than one size: no refusal, every one drained, the odd sizes named', () => {
    const servers = [
      ...PILOT,
      server('w1', 'worker', 'cx23'),
      server('w2', 'worker', 'cpx31'),
      server('w3', 'worker', 'cpx41'),
    ];
    const kept = keptStandbySizes({ servers, record: {}, workerType: 'cx23' });
    expect(kept).toMatchObject({ worker: 'cx23', drain: ['w1', 'w2', 'w3'] });
    expect(kept).not.toHaveProperty('refusal');
    expect(kept.lines).toEqual([
      `2 of the standby's 3 workers run cpx31 and cpx41, not the cx23 this failover brings up, so it removes all 3 first and starts every worker on cx23: a cluster's workers all take one size, and ${NEVER_RESIZES_WHY}.`,
    ]);
  });

  it('resuming without -server-type: the workers the unfinished run made keep their one size, and the line names the real scale flag', () => {
    const servers = [...PILOT, server('w1', 'worker', 'cpx31'), server('w2', 'worker', 'cpx31')];
    const kept = keptStandbySizes({
      servers,
      record: {},
      workerType: 'cx23',
      resuming: true,
      envName: 'prod',
    });
    expect(kept).toMatchObject({ worker: 'cpx31', drain: [], asked: null });
    expect(kept.lines).toEqual([
      "the standby's 2 workers run cpx31, as the unfinished run of this failover brought them up, so they stay: the promoted app may run on them. to change their size once the failover has finished, run this after `vibecarbon deploy prod` has rebuilt the old primary, since scale waits for that. it sizes every role on both clusters to <id>, so leave off -type and -y to pick each role's size:\n  vibecarbon scale prod -type <id> -y",
    ]);
    expect(kept.lines[0]).not.toMatch(/pass -server-type/);
    // On the spec already: nothing to say.
    const onSpec = [...PILOT, server('w1', 'worker', 'cx23')];
    expect(
      keptStandbySizes({ servers: onSpec, record: {}, workerType: 'cx23', resuming: true }),
    ).toMatchObject({ worker: 'cx23', drain: [], lines: [], asked: null });
  });

  it('resuming with -server-type naming another size: the workers stay, and the type is asked for at the end', () => {
    const one = [...PILOT, server('w1', 'worker', 'cpx31')];
    const kept = keptStandbySizes({
      servers: one,
      record: {},
      workerType: 'cx23',
      override: 'cpx41',
      resuming: true,
      envName: 'prod',
    });
    expect(kept).toMatchObject({ worker: 'cpx31', drain: [], asked: 'cpx41' });
    expect(kept.lines).toEqual([
      "-server-type cpx41 doesn't apply on a resume: the standby's 1 worker runs cpx31, and replacing it would take the promoted app down, so it stays. the scale line at the end of this failover sizes it.",
    ]);
    // The size they run: nothing to ask for.
    expect(
      keptStandbySizes({
        servers: one,
        record: {},
        workerType: 'cx23',
        override: 'CPX31',
        resuming: true,
      }),
    ).toMatchObject({ worker: 'cpx31', drain: [], lines: [], asked: null });
  });

  it('resuming with workers on more than one size: drained, and the line says the app is down until the new ones are Ready', () => {
    const mixed = [...PILOT, server('w1', 'worker', 'cpx31'), server('w2', 'worker', 'cx23')];
    const kept = keptStandbySizes({
      servers: mixed,
      record: {},
      workerType: 'cx23',
      resuming: true,
    });
    expect(kept).toMatchObject({ worker: 'cx23', drain: ['w1', 'w2'], asked: null });
    expect(kept.lines).toEqual([
      `1 of the standby's 2 workers runs cpx31, not the cx23 this failover brings up, so it removes both first and starts every worker on cx23: a cluster's workers all take one size, and ${NEVER_RESIZES_WHY}. the promoted app may run on them, so it is down until the new workers are Ready.`,
    ]);
    // With -server-type too: it applies, since they are replaced anyway.
    expect(
      keptStandbySizes({
        servers: mixed,
        record: {},
        workerType: 'cx23',
        override: 'cpx41',
        resuming: true,
      }),
    ).toMatchObject({ worker: 'cpx41', drain: ['w1', 'w2'], asked: null });
    // A first run's drain says nothing about the app: it is not on them yet.
    expect(
      keptStandbySizes({ servers: mixed, record: {}, workerType: 'cx23' }).lines[0],
    ).not.toMatch(/promoted app/);
  });
});

describe('the refusal lines and their hint', () => {
  it('names each server it would have resized', () => {
    expect(
      resizeRefusalLines([
        { name: 'a-db', role: 'db', from: 'cx33', to: 'cx23' },
        { name: 'a-w1', role: null, from: 'cx23', to: 'cx33' },
      ]),
    ).toEqual([
      `failover stopped before changing anything: bringing up the standby would have resized 2 servers, and ${NEVER_RESIZES_WHY}.`,
      'a-db (db) would have gone from cx33 to cx23',
      'a-w1 would have gone from cx23 to cx33',
    ]);
  });

  it('after a drain, the first line says what it did change', () => {
    expect(
      resizeRefusalLines([{ name: 'a-db', role: 'db', from: 'cx33', to: 'cx23' }], {
        drained: true,
      })[0],
    ).toBe(
      `failover stopped after removing the standby's workers and before resizing anything: bringing up the standby would have resized a server, and ${NEVER_RESIZES_WHY}.`,
    );
  });

  it('the hint: a should-never-happen guard, a bug to report, never scale, and the rerun on its own line', () => {
    const hint = resizeGuardHint('vibecarbon failover prod -server-type cx33');
    expect(hint).toBe(
      'this check should never fire, so it is a bug in vibecarbon: please report it at https://github.com/hyperformant/vibecarbon/issues with this log so it gets fixed. nothing was changed. a newer vibecarbon may already fix it, so update with npm i -g vibecarbon and run the same failover again:\n  vibecarbon failover prod -server-type cx33',
    );
    expect(hint).not.toMatch(/vibecarbon scale/);
    expect(resizeGuardHint('vibecarbon failover prod', { drained: true })).toMatch(
      /the primary is untouched, and the standby lost only the workers failover removed first, which the next run brings up again\./,
    );
  });
});

describe('oldPrimarySizes', () => {
  it("ha.primary's own types, else the top level, else the unified serverType", () => {
    expect(
      oldPrimarySizes({
        serverType: 'cx23',
        dbServerType: 'cx33',
        ha: { primary: { masterServerType: 'cx43' } },
      }),
    ).toEqual({ master: 'cx43', db: 'cx33', worker: 'cx23' });
  });
});

describe('promotedSizeReport', () => {
  const OLD = { master: 'cx33', db: 'cx33', worker: 'cx33' };
  /** Hetzner's cx and cpx lines, as its catalog gives each type's specs. */
  const SPECS: Record<string, { vcpu: number; ram: number }> = {
    cx23: { vcpu: 2, ram: 4 },
    cx33: { vcpu: 4, ram: 8 },
    cx43: { vcpu: 8, ram: 16 },
    cx53: { vcpu: 16, ram: 32 },
    cpx31: { vcpu: 4, ram: 8 },
    // Made up: fewer vCPU than cx33, more RAM.
    r2x16: { vcpu: 2, ram: 16 },
  };
  const specOf = (type: string) => SPECS[type.toLowerCase()] ?? null;
  const HEADING =
    'the promoted side runs smaller servers than the old primary did. failover never resizes a server, since a resize that stalls would hold it up, so size them up when it suits you:';

  it('nothing differs: nothing to say', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'CX33', db: 'cx33', worker: 'cx33' },
        oldPrimary: OLD,
        specOf,
      }),
    ).toBeNull();
  });

  it('smaller roles that one -type sizes up: each role with its specs, the db restart, and the command', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'cx23', db: 'cx23', worker: 'cx33' },
        oldPrimary: OLD,
        specOf,
      }),
    ).toEqual({
      heading: HEADING,
      roles: [
        'master: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
        'database server: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
      ],
      next: 'run this once `vibecarbon deploy prod` has rebuilt the old primary as the standby, since scale waits for that. sizing the database server restarts it once, so pick a quiet time.',
      command: 'vibecarbon scale prod -type cx33 -y',
    });
  });

  it('never a downsize: a bigger promoted role is no line, and keeps the uniform -type off the table', () => {
    // The promoted db runs cx43, bigger than the cx33 the old primary ran:
    // `-type cx33` would size it down, so the command asks instead.
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx43', worker: 'cx33' },
      oldPrimary: OLD,
      specOf,
    });
    expect(report?.roles).toEqual([
      'master: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
    ]);
    expect(report?.command).toBe('vibecarbon scale prod');
    expect(report?.next).toMatch(/pick master cx33\.$/);
    // Every role bigger: nothing to say at all.
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'cx43', db: 'cx53', worker: 'cx43' },
        oldPrimary: OLD,
        specOf,
      }),
    ).toBeNull();
  });

  it('a type that is neither smaller nor bigger (more RAM, less CPU) is no line', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'r2x16', db: 'cx33', worker: 'cx33' },
        oldPrimary: { master: 'cx33', db: 'cx33', worker: 'cx33' },
        specOf,
      }),
    ).toBeNull();
    // Same specs under another name: no smaller either.
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'cpx31', db: 'cx33', worker: 'cx33' },
        oldPrimary: OLD,
        specOf,
      }),
    ).toBeNull();
  });

  it('a type whose specs are unknown is no line: no guess', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'zz9', db: 'cx33', worker: 'cx33' },
        oldPrimary: OLD,
        specOf,
      }),
    ).toBeNull();
  });

  it('one -type that would also resize a role of the rebuilt standby is not the line: it asks', () => {
    // Every role would land on cx33, but scale's -type sizes both clusters,
    // and the old primary (the standby once deploy rebuilds it) runs its
    // master on cx23: `-type cx33` would resize it, unasked.
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx33', db: 'cx23', worker: 'cx33' },
      oldPrimary: { master: 'cx23', db: 'cx33', worker: 'cx33' },
      specOf,
    });
    expect(report?.roles).toEqual([
      'database server: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
    ]);
    expect(report?.command).toBe('vibecarbon scale prod');
    expect(report?.next).toMatch(/pick database server cx33\. sizing the database server/);
  });

  it('roles that need different sizes: the bare command, which asks, naming what to pick', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx23', worker: 'cx23' },
      oldPrimary: { master: 'cx33', db: 'cx23', worker: 'cx43' },
      specOf,
    });
    expect(report?.next).toBe(
      "run this once `vibecarbon deploy prod` has rebuilt the old primary as the standby, since scale waits for that. scale's one flag sizes every role, so it asks instead: pick master cx33, workers cx43.",
    );
    expect(report?.command).toBe('vibecarbon scale prod');
  });

  it('workers -server-type chose are no gap, smaller or not', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'cx33', db: 'cx33', worker: 'cx23' },
        oldPrimary: OLD,
        serverTypeOverride: 'cx23',
        specOf,
      }),
    ).toBeNull();
  });

  it('a size the promoted region does not sell: said plainly, and left out of the command', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx33', worker: 'cx23' },
      oldPrimary: { master: 'cx43', db: 'cx33', worker: 'cx33' },
      specOf,
      sold: (type) => type !== 'cx43',
    });
    expect(report?.roles).toEqual([
      "master: cx23 (2 vCPU, 4 GB) now, the old primary ran cx43 (8 vCPU, 16 GB); ash doesn't sell cx43, so scale can't put the master on it there",
      'workers: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
    ]);
    // The master stays on cx23 in what scale would do, so one -type can't
    // cover it: the command asks.
    expect(report?.command).toBe('vibecarbon scale prod');
    expect(report?.next).toMatch(/pick workers cx33\.$/);
    expect(report?.next).not.toMatch(/restarts/);
  });

  it('nothing it could size up: the lines, and no command', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx33', worker: 'cx33' },
      oldPrimary: OLD,
      specOf,
      sold: () => false,
    });
    expect(report).toMatchObject({ next: null, command: null });
    expect(report?.roles).toHaveLength(1);
  });

  it('a -server-type a resume kept out: the workers are a line to the size asked for, bigger or not', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx33', db: 'cx33', worker: 'cpx31' },
      oldPrimary: OLD,
      serverTypeOverride: 'cx43',
      askedWorker: 'cx43',
      specOf,
    });
    expect(report).toEqual({
      heading:
        "the promoted side's workers stayed on cpx31, not the cx43 you asked for with -server-type, since replacing them on a resume would have taken the app down. size them when it suits you:",
      roles: ['workers: cpx31 (4 vCPU, 8 GB) now, you asked for cx43 (8 vCPU, 16 GB)'],
      // -type cx43 would size the master and db too: it asks.
      next: "run this once `vibecarbon deploy prod` has rebuilt the old primary as the standby, since scale waits for that. scale's one flag sizes every role, so it asks instead: pick workers cx43.",
      command: 'vibecarbon scale prod',
    });
  });

  it('a -server-type a resume kept out, when one -type fits every role on both clusters: that line', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx43', db: 'cx43', worker: 'cx33' },
      oldPrimary: { master: 'cx43', db: 'cx43', worker: 'cx43' },
      askedWorker: 'cx43',
      specOf,
    });
    expect(report?.command).toBe('vibecarbon scale prod -type cx43 -y');
    expect(report?.next).not.toMatch(/restarts/);
  });

  it('asked for and smaller roles together: one heading for both, every line', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx33', db: 'cx23', worker: 'cpx31' },
      oldPrimary: OLD,
      askedWorker: 'cx23',
      specOf,
    });
    expect(report?.heading).toBe(
      'the promoted side runs smaller servers than the old primary did, since failover never resizes a server, and its workers stayed on cpx31, not the cx23 you asked for with -server-type, since replacing them on a resume would have taken the app down. size them when it suits you:',
    );
    expect(report?.roles).toEqual([
      'database server: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
      'workers: cpx31 (4 vCPU, 8 GB) now, you asked for cx23 (2 vCPU, 4 GB)',
    ]);
  });

  it('askedOnly (DNS did not move): only the asked workers, never the smaller roles', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx23', worker: 'cpx31' },
      oldPrimary: OLD,
      askedWorker: 'cx43',
      askedOnly: true,
      specOf,
    });
    expect(report?.roles).toEqual([
      'workers: cpx31 (4 vCPU, 8 GB) now, you asked for cx43 (8 vCPU, 16 GB)',
    ]);
    expect(report?.heading).toMatch(/^the promoted side's workers stayed on cpx31/);
    // Nothing asked for: nothing to say.
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'cx23', db: 'cx23', worker: 'cpx31' },
        oldPrimary: OLD,
        askedOnly: true,
        specOf,
      }),
    ).toBeNull();
  });

  it('an asked type with unknown specs, or one the region does not sell, is still said', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx33', db: 'cx33', worker: 'cx33' },
      oldPrimary: OLD,
      askedWorker: 'zz9',
      specOf,
      sold: (type) => type !== 'zz9',
    });
    expect(report?.roles).toEqual([
      "workers: cx33 (4 vCPU, 8 GB) now, you asked for zz9; ash doesn't sell zz9, so scale can't put the workers on it there",
    ]);
    expect(report).toMatchObject({ next: null, command: null });
  });

  it('every line it prints is lowercase, dash-free, and the command ends its line', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx23', worker: 'cx23' },
      oldPrimary: { master: 'cx33', db: 'cx43', worker: 'cx33' },
      specOf,
    });
    const kept = keptStandbySizes({
      servers: [
        server('m', 'master', 'cx33'),
        server('d', 'db', 'cx23'),
        server('w', 'worker', 'cx23'),
      ],
      record: { master: 'cx23' },
      workerType: 'cx33',
      override: 'cx53',
    });
    const resumed = keptStandbySizes({
      servers: [...PILOT, server('w', 'worker', 'cpx31')],
      record: {},
      workerType: 'cx23',
      resuming: true,
    });
    const resumedAsked = keptStandbySizes({
      servers: [...PILOT, server('w', 'worker', 'cpx31')],
      record: {},
      workerType: 'cx23',
      override: 'cx43',
      resuming: true,
    });
    const resumedMixed = keptStandbySizes({
      servers: [...PILOT, server('w1', 'worker', 'cpx31'), server('w2', 'worker', 'cx23')],
      record: {},
      workerType: 'cx23',
      resuming: true,
    });
    const asked = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx23', worker: 'cpx31' },
      oldPrimary: { master: 'cx33', db: 'cx43', worker: 'cx33' },
      askedWorker: 'cx43',
      specOf,
    });
    const lines = [
      report?.heading,
      ...(report?.roles ?? []),
      report?.next,
      ...kept.lines,
      ...resumed.lines,
      ...resumedAsked.lines,
      ...resumedMixed.lines,
      asked?.heading,
      ...(asked?.roles ?? []),
      asked?.next,
      ...resizeRefusalLines([{ name: 'x', role: 'db', from: 'a', to: 'b' }]),
      ...resizeRefusalLines([{ name: 'x', role: 'db', from: 'a', to: 'b' }], { drained: true }),
      resizeGuardHint('vibecarbon failover prod'),
      resizeGuardHint('vibecarbon failover prod', { drained: true }),
    ] as string[];
    expect(kept.lines).toHaveLength(2);
    expect(resumed.lines).toHaveLength(1);
    expect(resumedAsked.lines).toHaveLength(1);
    expect(resumedMixed.lines).toHaveLength(1);
    // A line that hands a command ends with it, on its own line.
    expect(resumed.lines[0].split('\n').at(-1)).toBe('  vibecarbon scale <env> -type <id> -y');
    for (const line of lines) {
      expect(line).not.toMatch(/[–—]/);
      expect(line[0]).toBe(line[0].toLowerCase());
    }
    expect(report?.command).toMatch(/^vibecarbon scale prod( -type \S+ -y)?$/);
    expect(resizeGuardHint('vibecarbon failover prod').split('\n').at(-1)).toBe(
      '  vibecarbon failover prod',
    );
  });
});
