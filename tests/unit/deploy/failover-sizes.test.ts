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
  resizeRefusalLines,
  sizeStandbyFirstHint,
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
    ).toMatchObject({
      master: 'cx33',
      db: undefined,
      worker: 'cpx31',
      live: false,
      lines: [],
      refusal: null,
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
      `the standby's master runs cx33, not cx23 as .vibecarbon.json records, so it stays on cx33: ${NEVER_RESIZES_WHY}.`,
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

  it('no workers yet: -server-type when given, else the spec', () => {
    expect(
      keptStandbySizes({ servers: PILOT, record: {}, workerType: 'cx23', override: 'cpx31' }),
    ).toMatchObject({ worker: 'cpx31', existingWorkers: 0, lines: [] });
    expect(keptStandbySizes({ servers: PILOT, record: {}, workerType: 'cx23' })).toMatchObject({
      worker: 'cx23',
    });
  });

  it('workers already up: every worker takes their size, and -server-type is deferred, said once', () => {
    const servers = [...PILOT, server('w1', 'worker', 'cx23'), server('w2', 'worker', 'cx23')];
    const kept = keptStandbySizes({ servers, record: {}, workerType: 'cx23', override: 'cpx31' });
    expect(kept).toMatchObject({ worker: 'cx23', existingWorkers: 2 });
    expect(kept.lines).toEqual([
      `-server-type cpx31 can't apply to this failover: the standby already runs 2 workers on cx23, a cluster's workers all take one size, and ${NEVER_RESIZES_WHY}. it goes into the scale line at the end instead.`,
    ]);
  });

  it('workers on another size than the spec: they keep it, said once, in the right number', () => {
    const two = [...PILOT, server('w1', 'worker', 'cpx31'), server('w2', 'worker', 'cpx31')];
    expect(keptStandbySizes({ servers: two, record: {}, workerType: 'cx23' }).lines).toEqual([
      `the standby's 2 workers run cpx31, not cx23 as .vibecarbon.json records for them, so every worker stays on or starts at cpx31: a cluster's workers all take one size, and ${NEVER_RESIZES_WHY}.`,
    ]);
    const one = [...PILOT, server('w1', 'worker', 'cpx31')];
    expect(keptStandbySizes({ servers: one, record: {}, workerType: 'cx23' }).lines[0]).toMatch(
      /^the standby's 1 worker runs cpx31, not cx23 as \.vibecarbon\.json records for it, /,
    );
  });

  it('-server-type that matches the running workers is no deferral', () => {
    const servers = [...PILOT, server('w1', 'worker', 'cpx31')];
    const kept = keptStandbySizes({ servers, record: {}, workerType: 'cx23', override: 'CPX31' });
    expect(kept).toMatchObject({ worker: 'cpx31', lines: [] });
  });

  it('workers on two sizes: a refusal that names them, and no size to converge with', () => {
    const servers = [
      ...PILOT,
      server('w1', 'worker', 'cx23'),
      server('w2', 'worker', 'cpx31'),
      server('w3', 'worker', 'cx23'),
    ];
    const kept = keptStandbySizes({ servers, record: {}, workerType: 'cx23' });
    expect(kept.refusal).toEqual([
      `the standby's workers run more than one size (cx23: w1, w3; cpx31: w2), and a cluster's workers all take one size, so this failover can't bring them up without resizing one. ${NEVER_RESIZES_WHY}. nothing was changed.`,
    ]);
  });
});

describe('the refusal lines', () => {
  it('names each server it would have resized, and the way on ends with the command', () => {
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
    expect(sizeStandbyFirstHint('prod').split('\n').at(-1)).toBe('  vibecarbon scale prod');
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

  it('nothing differs: nothing to say', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'CX33', db: 'cx33', worker: 'cx33' },
        oldPrimary: OLD,
      }),
    ).toBeNull();
  });

  it('smaller roles that one -type puts back: each role, the db restart, and the command', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'cx23', db: 'cx23', worker: 'cx33' },
        oldPrimary: OLD,
      }),
    ).toEqual({
      heading:
        'failover kept every server at the size it ran, since a resize that stalls would have held it up. the promoted side runs other sizes than the old primary:',
      roles: [
        'master: cx23 now, the old primary ran cx33',
        'database server: cx23 now, the old primary ran cx33',
      ],
      next: 'to match, run this once vibecarbon deploy prod has rebuilt the old primary as the standby, since scale waits for that. sizing the database server restarts it once, so pick a quiet time.',
      command: 'vibecarbon scale prod -type cx33 -y',
    });
  });

  it('roles that need different sizes: the bare command, which asks, naming what to pick', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx23', worker: 'cx23' },
      oldPrimary: { master: 'cx33', db: 'cx23', worker: 'cx43' },
    });
    expect(report?.next).toBe(
      "to match, run this once vibecarbon deploy prod has rebuilt the old primary as the standby, since scale waits for that. scale's one flag sizes every role, so it asks instead: pick master cx33, workers cx43.",
    );
    expect(report?.command).toBe('vibecarbon scale prod');
  });

  it('a -server-type the failover could not apply is the workers target, said as asked for', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx33', db: 'cx33', worker: 'cx33' },
      oldPrimary: OLD,
      serverTypeOverride: 'cx43',
    });
    expect(report?.roles).toEqual([
      'workers: cx33 now, the old primary ran cx33, and you asked for cx43 with -server-type',
    ]);
    expect(report?.command).toBe('vibecarbon scale prod');
  });

  it('a -server-type the workers were made on is no gap, whatever the old primary ran', () => {
    expect(
      promotedSizeReport({
        envName: 'prod',
        promotedRegion: 'ash',
        promoted: { master: 'cx33', db: 'cx33', worker: 'cx53' },
        oldPrimary: OLD,
        serverTypeOverride: 'cx53',
      }),
    ).toBeNull();
  });

  it('a size the promoted region does not sell: said plainly, and left out of the command', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'tor1',
      promoted: { master: 's-2vcpu-4gb-intel', db: 's-2vcpu-4gb-intel', worker: 's-2vcpu-4gb' },
      oldPrimary: {
        master: 's-2vcpu-4gb-amd',
        db: 's-2vcpu-4gb-intel',
        worker: 's-2vcpu-4gb-intel',
      },
      sold: (type) => !type.endsWith('-amd'),
    });
    expect(report?.roles).toEqual([
      "master: s-2vcpu-4gb-intel now, the old primary ran s-2vcpu-4gb-amd; tor1 doesn't sell s-2vcpu-4gb-amd, so scale can't put the master on it there",
      'workers: s-2vcpu-4gb now, the old primary ran s-2vcpu-4gb-intel',
    ]);
    expect(report?.command).toBe('vibecarbon scale prod -type s-2vcpu-4gb-intel -y');
    expect(report?.next).not.toMatch(/restarts/);
  });

  it('nothing it could put back: the lines, and no command', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'tor1',
      promoted: { master: 'a', db: 'a', worker: 'a' },
      oldPrimary: { master: 'b-amd', db: 'a', worker: 'a' },
      sold: () => false,
    });
    expect(report).toMatchObject({ next: null, command: null });
  });

  it('every line it prints is lowercase, dash-free, and the command ends its line', () => {
    const report = promotedSizeReport({
      envName: 'prod',
      promotedRegion: 'ash',
      promoted: { master: 'cx23', db: 'cx23', worker: 'cx23' },
      oldPrimary: { master: 'cx33', db: 'cx43', worker: 'cx33' },
      serverTypeOverride: 'cx53',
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
    const lines = [
      report?.heading,
      ...(report?.roles ?? []),
      report?.next,
      ...kept.lines,
      ...resizeRefusalLines([{ name: 'x', role: 'db', from: 'a', to: 'b' }]),
      sizeStandbyFirstHint('prod'),
    ] as string[];
    for (const line of lines) {
      expect(line).not.toMatch(/[–—]/);
      expect(line[0]).toBe(line[0].toLowerCase());
    }
    expect(report?.command).toMatch(/^vibecarbon scale prod( -type \S+ -y)?$/);
  });
});
