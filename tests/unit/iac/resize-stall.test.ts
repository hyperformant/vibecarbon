/**
 * The resize stall watch (src/lib/iac/resize-stall.js), driven the way an up
 * drives it: engine events in, one read of each resizing server every 30 s
 * on a fake clock, and the scripted answers of a Vultr instance over time.
 *
 * The shapes are Vultr's: runs 45994716507 and 46026681963 (2026-11-27),
 * where a resize left a server powered off on its old plan until the
 * provider's hour ran out, and the healthy resizes of runs 45922250720 and
 * 45994716507, which kept the server running and took up to 18.6 minutes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createResizeStallWatch,
  describeResizeStall,
  RESIZE_STALL_MINUTES,
  RESIZE_STALL_POLL_MS,
  ResizeStallError,
  resizeOf,
  TERMINATE_AFTER_MS,
} from '../../../src/lib/iac/resize-stall.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';

const MIN = 60_000;
const START = Date.parse('2026-11-27T16:28:00Z');
const TYPE = 'vultr:index/instance:Instance';
const DB_ID = 'bea05fc1-e5e1-4df9-ac87-1bfe8ea886c3';
const WORKER_ID = '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const RERUN = 'vibecarbon scale prod -type vc2-4c-8gb -y';

type State = { poweredOn: boolean; plan: string | null };
type Script = (minutesIn: number) => State | Error;

/** The engine's resourcePreEvent of a Vultr instance's update. */
function updateEvent({
  name,
  role,
  id,
  oldPlan = 'vc2-1c-2gb',
  newPlan = 'vc2-4c-8gb',
  ip = '144.202.9.194',
  op = 'update',
  type = TYPE,
}: {
  name: string;
  role: string;
  id: string;
  oldPlan?: string;
  newPlan?: string;
  ip?: string;
  op?: string;
  type?: string;
}) {
  const inputs = {
    label: `myapp-prod-${name}`,
    region: 'ewr',
    plan: oldPlan,
    tags: ['project:myapp', 'environment:prod', `role:${role}`],
  };
  return {
    resourcePreEvent: {
      metadata: {
        op,
        urn: `urn:pulumi:prod::myapp::${type}::${name}`,
        type,
        old: { id, inputs, outputs: { ...inputs, mainIp: ip } },
        new: { inputs: { ...inputs, plan: newPlan } },
        diffs: ['plan'],
      },
    },
  };
}

const outputsEvent = (name: string) => ({
  resOutputsEvent: { metadata: { op: 'update', urn: `urn:pulumi:prod::myapp::${TYPE}::${name}` } },
});
const failedEvent = (urn: string) => ({ resOpFailedEvent: { metadata: { op: 'create', urn } } });

/** A watch over Vultr's servers whose reads follow `scripts[id]` on the fake clock. */
function watchOf(scripts: Record<string, Script>, side: 'primary' | 'standby' | null = null) {
  const reads: string[] = [];
  const logged: string[] = [];
  const aborts: number[] = [];
  const watch = createResizeStallWatch({
    Provider: VultrProvider,
    side,
    readResizeState: async (id: string) => {
      reads.push(id);
      const answer = scripts[id]((Date.now() - START) / MIN);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    rerunCommand: RERUN,
    log: (line: string) => logged.push(line),
  });
  watch.signal.addEventListener('abort', () => aborts.push((Date.now() - START) / MIN));
  return { watch, reads, logged, aborts };
}

/** Let `minutes` of the fake clock pass, reads and all. */
const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MIN);

const running = (plan: string): State => ({ poweredOn: true, plan });
const off = (plan: string): State => ({ poweredOn: false, plan });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the stall watch', () => {
  it('the threshold is 10 minutes and each server is read every 30 s', () => {
    expect(RESIZE_STALL_MINUTES).toBe(10);
    expect(RESIZE_STALL_POLL_MS).toBe(30_000);
    expect(TERMINATE_AFTER_MS).toBe(5_000);
  });

  it('a healthy migration, running on its old plan for 25 minutes, never stops the scale', async () => {
    const { watch, reads, aborts } = watchOf({
      [DB_ID]: (t) => (t < 25 ? running('vc2-1c-2gb') : running('vc2-4c-8gb')),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(25.5);
    watch.onEvent(outputsEvent('db'));
    await pass(30);
    watch.stop();

    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    // Read while it resized, and not once after its update ended.
    expect(reads.length).toBe(51);
  });

  it('a reboot at the end of a resize, off for 90 s, never stops it', async () => {
    const { watch, aborts } = watchOf({
      [DB_ID]: (t) =>
        t < 14 ? running('vc2-1c-2gb') : t < 15.5 ? off('vc2-1c-2gb') : running('vc2-4c-8gb'),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(40);
    watch.stop();
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
  });

  it('off for 9.5 minutes, back on, then off again for 9.5: the time off must be continuous', async () => {
    const { watch, aborts, logged } = watchOf({
      [DB_ID]: (t) => (t >= 9.5 && t < 10 ? running('vc2-1c-2gb') : off('vc2-1c-2gb')),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(19.4);
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    expect(logged.some((l) => l.includes('running again'))).toBe(true);
    // The second spell reaches 10 minutes at 20.0.
    await pass(0.7);
    expect(watch.stalled).toBeInstanceOf(ResizeStallError);
    watch.stop();
  });

  it('powered off on its old plan past 10 minutes stops the scale once, naming the server', async () => {
    // Run 46026681963: the master and a worker resized in seconds, the
    // database server went off on vc2-1c-2gb and stayed there.
    const { watch, aborts, logged } = watchOf({
      [DB_ID]: (t) => (t < 2 ? running('vc2-1c-2gb') : off('vc2-1c-2gb')),
      [WORKER_ID]: (t) => (t < 0.2 ? running('vc2-1c-2gb') : running('vc2-4c-8gb')),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    watch.onEvent(
      updateEvent({ name: 'worker-1', role: 'worker', id: WORKER_ID, ip: '104.238.129.171' }),
    );
    await pass(0.25);
    watch.onEvent(outputsEvent('worker-1'));

    // First read off at 2.0; 10 minutes later is 12.0.
    await pass(11.7);
    expect(watch.stalled).toBeNull();
    expect(logged).toEqual([
      '[resize] Vultr has myapp-prod-db powered off and still on vc2-1c-2gb; a healthy resize keeps it running, so the scale stops if it stays off for 10 minutes',
    ]);
    await pass(0.1);
    const stalled = watch.stalled as ResizeStallError;
    expect(stalled).toBeInstanceOf(ResizeStallError);
    expect(aborts).toEqual([12]);
    expect(stalled.resizeStall).toMatchObject({
      providerName: 'Vultr',
      role: 'db',
      name: 'myapp-prod-db',
      id: DB_ID,
      publicIp: '144.202.9.194',
      region: 'ewr',
      oldPlan: 'vc2-1c-2gb',
      newPlan: 'vc2-4c-8gb',
      offMinutes: 10,
      rerunCommand: RERUN,
    });
    expect(stalled.resizeStall.since.toISOString()).toBe('2026-11-27T16:30:00.000Z');
    expect(stalled.message).toBe(
      "Vultr has kept the database server myapp-prod-db (instance bea05fc1-e5e1-4df9-ac87-1bfe8ea886c3, 144.202.9.194, ewr) powered off and still on vc2-1c-2gb for 10 minutes, since 16:30 UTC, instead of resizing it to vc2-4c-8gb, so the scale stopped here rather than wait up to an hour on it. A resize that stalls like this is on Vultr's side, not something in your project. It is your cluster's database server, so your app may be down while it is off.",
    );
    expect(stalled.logLines).toEqual([stalled.message]);
    expect(logged.at(-1)).toBe(`[resize] ${stalled.message}`);

    // Pulumi says it is cancelling, 3 s on: the second interrupt terminates.
    watch.onOutput(
      '^C received; cancelling. If you would like to terminate immediately, press ^C again.\n',
    );
    expect(aborts).toEqual([12, 12.05]);
    // Once: no more reads, no more interrupts.
    await pass(30);
    watch.onOutput('^C received; cancelling.');
    expect(aborts).toEqual([12, 12.05]);
    watch.stop();
  });

  it('on a k8s-ha standby, the stop says the app stays up on the primary', async () => {
    const { watch } = watchOf({ [DB_ID]: () => off('vc2-1c-2gb') }, 'standby');
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(10.55);
    const stalled = watch.stalled as ResizeStallError;
    expect(stalled.resizeStall.side).toBe('standby');
    expect(stalled.message).toContain('your app stays up on the primary');
    expect(stalled.message).not.toMatch(/may be down/);
    watch.stop();
  });

  it('a read that fails is no news: it neither stops the scale nor restarts the clock', async () => {
    const outage = new Error('Vultr answered HTTP 500 for /instances/x');
    const { watch, aborts } = watchOf({
      [DB_ID]: (t) => (t < 5 ? off('vc2-1c-2gb') : t < 40 ? outage : off('vc2-1c-2gb')),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    // Off from the first read (30 s in), then 35 minutes of failed reads:
    // no stop.
    await pass(39.9);
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    // The stop comes only from a read that shows it off, on the old plan.
    await pass(0.2);
    expect(watch.stalled?.resizeStall.offMinutes).toBe(39);
    watch.stop();
  });

  it('every read failing, for the whole hour, never stops it', async () => {
    const { watch, reads, aborts } = watchOf({ [DB_ID]: () => new Error('fetch failed') });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(60);
    watch.stop();
    expect(reads.length).toBe(120);
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
  });

  it('off on the new plan, or on another plan, is not a stall', async () => {
    const { watch, aborts } = watchOf({
      [DB_ID]: () => off('vc2-4c-8gb'),
      [WORKER_ID]: () => off('vc2-2c-4gb'),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    watch.onEvent(updateEvent({ name: 'worker-1', role: 'worker', id: WORKER_ID }));
    await pass(30);
    watch.stop();
    expect(aborts).toEqual([]);
  });

  it('nothing is read when no step is a resize', async () => {
    const { watch, reads } = watchOf({});
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID, newPlan: 'vc2-1c-2gb' }));
    watch.onEvent(
      updateEvent({
        name: 'fw',
        role: 'db',
        id: DB_ID,
        type: 'vultr:index/firewallGroup:FirewallGroup',
      }),
    );
    watch.onEvent(updateEvent({ name: 'worker-2', role: 'worker', id: WORKER_ID, op: 'create' }));
    await pass(15);
    watch.stop();
    expect(reads).toEqual([]);
  });
});

describe('the stop interrupts Pulumi twice: cancel, then terminate', () => {
  const stallAt = async (scripts: Record<string, Script>) => {
    const w = watchOf(scripts);
    w.watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    // Off from the first read, 30 s in: the stop is at 10.5.
    await pass(10.55);
    expect(w.aborts).toEqual([10.5]);
    return w;
  };

  it('without Pulumi saying it is cancelling, it terminates 5 s after the first', async () => {
    const { watch, aborts } = await stallAt({ [DB_ID]: () => off('vc2-1c-2gb') });
    // 3 s already passed since the first.
    await vi.advanceTimersByTimeAsync(TERMINATE_AFTER_MS - 3_000 - 100);
    expect(aborts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(aborts).toHaveLength(2);
    watch.stop();
  });

  it("Pulumi's cancelling line also arrives as an engine stdout event", async () => {
    const { watch, aborts } = await stallAt({ [DB_ID]: () => off('vc2-1c-2gb') });
    watch.onEvent({
      stdoutEvent: {
        message:
          '^C received; cancelling. If you would like to terminate immediately, press ^C again.\n',
      },
    });
    expect(aborts).toHaveLength(2);
    watch.stop();
  });

  it('a create or delete in flight is waited out first, so a stop never leaves one pending', async () => {
    const { watch, aborts } = watchOf({ [DB_ID]: () => off('vc2-1c-2gb') });
    const workerUrn = `urn:pulumi:prod::myapp::${TYPE}::worker-2`;
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    watch.onEvent({ resourcePreEvent: { metadata: { op: 'create', urn: workerUrn, type: TYPE } } });
    await pass(10.6);
    expect(aborts).toHaveLength(1);
    watch.onOutput('^C received; cancelling.');
    await pass(3);
    expect(aborts).toHaveLength(1);
    // The create ends (here it fails): now the terminate.
    watch.onEvent(failedEvent(workerUrn));
    expect(aborts).toHaveLength(2);
    watch.stop();
  });

  it('a watch fault never reaches the up', () => {
    const { watch } = watchOf({});
    expect(() => watch.onEvent(null)).not.toThrow();
    expect(() =>
      watch.onEvent({
        resourcePreEvent: {
          metadata: {
            urn: 'u',
            op: 'update',
            type: TYPE,
            old: {
              get inputs() {
                throw new Error('boom');
              },
            },
          },
        },
      }),
    ).not.toThrow();
    watch.stop();
  });
});

describe('resizeOf: which steps are resizes, and what names them', () => {
  const spec = { serverType: TYPE, planInput: 'plan', publicIpOutput: 'mainIp' };

  it('an update of the server type that changes its plan', () => {
    expect(
      resizeOf(
        updateEvent({ name: 'master', role: 'master', id: DB_ID }).resourcePreEvent.metadata,
        spec,
      ),
    ).toEqual({
      urn: `urn:pulumi:prod::myapp::${TYPE}::master`,
      id: DB_ID,
      name: 'myapp-prod-master',
      role: 'master',
      region: 'ewr',
      publicIp: '144.202.9.194',
      oldPlan: 'vc2-1c-2gb',
      newPlan: 'vc2-4c-8gb',
    });
  });

  it('a Hetzner-style labels map names the role too, and the logical name stands in for a missing label', () => {
    const meta = {
      op: 'update',
      urn: 'urn:pulumi:prod::myapp::hcloud:index/server:Server::db',
      type: 'hcloud:index/server:Server',
      old: { id: '42', inputs: { serverType: 'cx23', labels: { role: 'db' } }, outputs: {} },
      new: { inputs: { serverType: 'cx33', labels: { role: 'db' } } },
    };
    const resize = resizeOf(meta, {
      serverType: 'hcloud:index/server:Server',
      planInput: 'serverType',
    });
    expect(resize).toMatchObject({
      id: '42',
      name: 'db',
      role: 'db',
      region: null,
      publicIp: null,
    });
  });

  it.each([
    ['a create', { op: 'create' }],
    ['a replace', { op: 'replace' }],
    ['another type', { type: 'vultr:index/vpc:Vpc' }],
    ['the same plan', { newPlan: 'vc2-1c-2gb' }],
  ])('not %s', (_label, over) => {
    const meta = updateEvent({ name: 'db', role: 'db', id: DB_ID, ...over }).resourcePreEvent
      .metadata;
    expect(resizeOf(meta, spec)).toBeNull();
  });
});

describe('the message', () => {
  const details = {
    providerName: 'Vultr',
    urn: 'u',
    id: DB_ID,
    name: 'myapp-prod-master',
    role: 'master',
    region: 'ewr',
    publicIp: '45.77.1.2',
    oldPlan: 'vc2-1c-2gb',
    newPlan: 'vc2-4c-8gb',
    offMinutes: 1,
    since: new Date('2026-11-27T12:35:40Z'),
    rerunCommand: 'vibecarbon scale prod',
  };

  it('the master: named, and one minute is singular', () => {
    const { message } = describeResizeStall(details);
    expect(message).toContain('the master myapp-prod-master (instance');
    expect(message).toContain('for 1 minute, since 12:35 UTC');
  });

  // What the server being off means, by its role and its cluster's side. A
  // single cluster (no side) and a k8s-ha primary serve the app; a standby
  // does not, and its database server and master are what failover needs.
  const IMPACT: Array<[string, 'primary' | 'standby' | null, string]> = [
    ['db', null, "It is your cluster's database server, so your app may be down while it is off."],
    [
      'db',
      'primary',
      "It is your cluster's database server, so your app may be down while it is off.",
    ],
    ['master', null, "It is your cluster's only master, so your app may be down while it is off."],
    [
      'master',
      'primary',
      "It is your cluster's only master, so your app may be down while it is off.",
    ],
    [
      'worker',
      null,
      "It is a worker, so your app keeps running on the cluster's other servers, with less room, until it is back.",
    ],
    [
      'worker',
      'primary',
      "It is a worker, so your app keeps running on the cluster's other servers, with less room, until it is back.",
    ],
    [
      'db',
      'standby',
      'It is on your standby cluster, so your app stays up on the primary, but the standby, and with it a failover, is unavailable until it is back.',
    ],
    [
      'master',
      'standby',
      'It is on your standby cluster, so your app stays up on the primary, but the standby, and with it a failover, is unavailable until it is back.',
    ],
    [
      'worker',
      'standby',
      'It is a worker on your standby cluster, so your app stays up on the primary, and the standby runs one worker short until it is back.',
    ],
  ];

  it.each(IMPACT)('a %s on side %s: the message ends "%s"', (role, side, impact) => {
    const { message } = describeResizeStall({ ...details, role, side });
    expect(message.endsWith(`not something in your project. ${impact}`)).toBe(true);
  });

  it('only a server of the cluster serving the app says the app may be down', () => {
    for (const [role, side] of IMPACT) {
      const { message } = describeResizeStall({ ...details, role, side });
      const servesApp = side !== 'standby' && (role === 'db' || role === 'master');
      expect(/may be down/.test(message), `${role} on ${side}`).toBe(servesApp);
    }
  });

  it('a server of no known role claims nothing about the app', () => {
    for (const side of [null, 'primary'] as const) {
      const { message } = describeResizeStall({ ...details, role: null, side });
      expect(message.endsWith('not something in your project.')).toBe(true);
    }
  });

  it('a server with no address yet is named by its id and region', () => {
    const { message } = describeResizeStall({ ...details, publicIp: null });
    expect(message).toContain(`(instance ${DB_ID}, ewr)`);
  });

  it('the hint: a ticket quoting the instance, then the same scale, which ends its own line', () => {
    const { hint } = describeResizeStall({ ...details, rerunCommand: RERUN });
    expect(hint).toBe(
      `open a ticket with Vultr support quoting instance ${DB_ID} and ask them to finish or revert the resize. once the server is running again (start it in the Vultr console if it stays off), run the same scale again: it resizes whatever is still on the old plan and finishes the rest.\n  ${RERUN}`,
    );
    expect(hint.split('\n').at(-1)).toBe(`  ${RERUN}`);
  });

  it('no em or en dashes anywhere', () => {
    for (const role of ['db', 'master', 'worker', 'other']) {
      for (const side of [null, 'primary', 'standby'] as const) {
        const { message, hint } = describeResizeStall({ ...details, role, side });
        expect(`${message}\n${hint}`).not.toMatch(/[–—]/);
      }
    }
  });
});
