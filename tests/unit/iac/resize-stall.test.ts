/**
 * The resize stall watch (src/lib/iac/resize-stall.js), driven the way an up
 * drives it: engine events in, one read of each resizing server every 30 s
 * on a fake clock, and the scripted answers of a Vultr instance over time.
 *
 * The shapes are Vultr's: runs 45994716507 and 46026681963 (2026-11-27),
 * where a resize left a server powered off on its old plan until the
 * provider's hour ran out, and the healthy resizes of runs 45922250720 and
 * 45994716507, which took up to 18.6 minutes and kept their database
 * servers powered off on the old plan for about 7.0 and 9.2 of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createResizeStallWatch,
  describeResizeStall,
  RESIZE_STALL_MINUTES,
  RESIZE_STALL_POLL_MS,
  ResizeStallError,
  resizeOf,
  serverSizesInState,
  serverTypeChangeOf,
  TERMINATE_AFTER_MS,
} from '../../../src/lib/iac/resize-stall.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';

const MIN = 60_000;
const START = Date.parse('2026-11-27T16:28:00Z');
const TYPE = 'vultr:index/instance:Instance';
const DB_ID = 'bea05fc1-e5e1-4df9-ac87-1bfe8ea886c3';
const WORKER_ID = '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const RERUN = 'vibecarbon scale prod -type vc2-4c-8gb -y';

type State = { poweredOn: boolean | null; plan: string | null; detail?: string };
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
/** Pulumi's own line on the first SIGINT, as the engine's stdout event. */
const cancellingEvent = {
  stdoutEvent: {
    message:
      '^C received; cancelling. If you would like to terminate immediately, press ^C again.\n',
  },
};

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

// What Vultr said of the stalled database server in run 46026681963.
const STOPPED = 'power_status stopped, status active, server_status ok';
const running = (plan: string): State => ({
  poweredOn: true,
  plan,
  detail: 'power_status running, status active, server_status ok',
});
const off = (plan: string, detail = STOPPED): State => ({ poweredOn: false, plan, detail });
/** A read whose power state Vultr left out or worded some other way. */
const unknown = (plan: string | null): State => ({
  poweredOn: null,
  plan,
  detail: 'status active, server_status locked',
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the stall watch', () => {
  it('the threshold is 20 minutes and each server is read every 30 s', () => {
    expect(RESIZE_STALL_MINUTES).toBe(20);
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

  // Run 45922250720, k8s-ha primary: the database server's update ran 644.7 s
  // and ended about 02:55:40. Postgres shut down cleanly at 02:46:30, about
  // a minute and a half in, and the node booted on the new plan at about
  // 02:55:20: powered off on its old plan for about 9.2 minutes, healthy.
  const healthyDbResize =
    (offFor: number): Script =>
    (t) =>
      t < 1.5
        ? running('vc2-1c-2gb')
        : t < 1.5 + offFor
          ? off('vc2-1c-2gb')
          : t < 2 + offFor
            ? off('vc2-4c-8gb')
            : running('vc2-4c-8gb');

  it('the healthy database resize of run 45922250720, off on its old plan for 9.2 minutes, never stops the scale', async () => {
    const { watch, aborts, logged } = watchOf({ [DB_ID]: healthyDbResize(9.2) });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    // The update ends once the provider's own poll sees the new plan.
    await pass(11.25);
    watch.onEvent(outputsEvent('db'));
    await pass(30);
    watch.stop();

    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    // What the user sees: the server off, said to be normal, then moved.
    expect(logged).toEqual([
      `[resize] Vultr has myapp-prod-db powered off on vc2-1c-2gb (${STOPPED}); a resize can keep it off for several minutes while Vultr moves it, so the scale stops only if it stays off for 20 minutes`,
      `[resize] Vultr has myapp-prod-db on vc2-4c-8gb now (${STOPPED}); waiting for its update to end`,
    ]);
  });

  it('one off nearly twice as long, 18 minutes, still does not stop it: the threshold keeps that margin', async () => {
    const { watch, aborts } = watchOf({ [DB_ID]: healthyDbResize(18) });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(19.75);
    watch.onEvent(outputsEvent('db'));
    await pass(30);
    watch.stop();
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
  });

  it('off for 19.5 minutes, back on, then off again for 19.5: the time off must be continuous', async () => {
    const { watch, aborts, logged } = watchOf({
      [DB_ID]: (t) => (t >= 19.5 && t < 20 ? running('vc2-1c-2gb') : off('vc2-1c-2gb')),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(39.9);
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    expect(logged.some((l) => l.includes('running again on vc2-1c-2gb'))).toBe(true);
    // The second spell reaches 20 minutes at 40.0.
    await pass(0.2);
    expect(watch.stalled).toBeInstanceOf(ResizeStallError);
    watch.stop();
  });

  it('powered off on its old plan past 20 minutes stops the scale once, naming the server', async () => {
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

    // First read off at 2.0; 20 minutes later is 22.0.
    await pass(21.7);
    expect(watch.stalled).toBeNull();
    expect(logged).toEqual([
      `[resize] Vultr has myapp-prod-db powered off on vc2-1c-2gb (${STOPPED}); a resize can keep it off for several minutes while Vultr moves it, so the scale stops only if it stays off for 20 minutes`,
    ]);
    await pass(0.1);
    const stalled = watch.stalled as ResizeStallError;
    expect(stalled).toBeInstanceOf(ResizeStallError);
    expect(aborts).toEqual([22]);
    expect(stalled.resizeStall).toMatchObject({
      providerName: 'Vultr',
      role: 'db',
      name: 'myapp-prod-db',
      id: DB_ID,
      publicIp: '144.202.9.194',
      region: 'ewr',
      oldPlan: 'vc2-1c-2gb',
      newPlan: 'vc2-4c-8gb',
      offMinutes: 20,
      rerunCommand: RERUN,
      reported: STOPPED,
    });
    expect(stalled.resizeStall.since.toISOString()).toBe('2026-11-27T16:30:00.000Z');
    expect(stalled.message).toBe(
      "Vultr has kept the database server myapp-prod-db (instance bea05fc1-e5e1-4df9-ac87-1bfe8ea886c3, 144.202.9.194, ewr) powered off and still on vc2-1c-2gb for 20 minutes, since 16:30 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports power_status stopped, status active, server_status ok), so the scale stopped here rather than wait up to an hour on it. A resize that stalls like this is on Vultr's side, not something in your project. It is your cluster's database server, so your app may be down while it is off.",
    );
    expect(stalled.logLines).toEqual([stalled.message]);
    // The log says it stopped; the message itself is the error's, printed once.
    expect(logged.at(-1)).toBe(
      '[resize] myapp-prod-db stayed powered off on vc2-1c-2gb for 20 minutes; stopping the scale',
    );

    // Pulumi says it is cancelling, 3 s on: the second interrupt terminates.
    watch.onEvent(cancellingEvent);
    expect(aborts).toEqual([22, 22.05]);
    // Once: no more reads, no more interrupts.
    await pass(30);
    watch.onEvent(cancellingEvent);
    expect(aborts).toEqual([22, 22.05]);
    watch.stop();
  });

  it('on a k8s-ha standby, the stop says the app stays up on the primary', async () => {
    const { watch } = watchOf({ [DB_ID]: () => off('vc2-1c-2gb') }, 'standby');
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(20.55);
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

  it('an unknown power state, for the whole hour, never stops it', async () => {
    const { watch, reads, aborts, logged } = watchOf({
      [DB_ID]: (t) => (t < 2 ? running('vc2-1c-2gb') : unknown('vc2-1c-2gb')),
      [WORKER_ID]: () => unknown(null),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    watch.onEvent(updateEvent({ name: 'worker-1', role: 'worker', id: WORKER_ID }));
    await pass(60);
    watch.stop();
    expect(reads.length).toBe(240);
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('an unknown power state or a plan-less read is no news: it neither counts as off nor clears the clock', async () => {
    const { watch, aborts, logged } = watchOf({
      [DB_ID]: (t) =>
        t < 10
          ? off('vc2-1c-2gb')
          : t < 13
            ? unknown('vc2-1c-2gb')
            : t < 15
              ? { poweredOn: false, plan: null }
              : off('vc2-1c-2gb'),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    // Off from the first read, 30 s in: neither kind of read restarted it,
    // so the stop is at 20.5, by an off read.
    await pass(20.4);
    expect(watch.stalled).toBeNull();
    await pass(0.2);
    expect(aborts[0]).toBe(20.5);
    expect(watch.stalled?.resizeStall.offMinutes).toBe(20);
    expect(logged.filter((l) => l.includes('running again'))).toEqual([]);
    watch.stop();
  });

  it('what Vultr says while it keeps the server off is logged as it changes, and the stop quotes the last', async () => {
    const { watch, logged } = watchOf({
      [DB_ID]: (t) =>
        t < 5
          ? off('vc2-1c-2gb', 'power_status stopped, status resizing, server_status locked')
          : off('vc2-1c-2gb'),
    });
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(20.55);
    expect(logged[1]).toBe(`[resize] Vultr now reports myapp-prod-db as ${STOPPED}`);
    expect(logged).toHaveLength(3);
    expect(watch.stalled?.message).toContain(`(Vultr reports ${STOPPED})`);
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
    // Off from the first read, 30 s in: the stop is at 20.5.
    await pass(20.55);
    expect(w.aborts).toEqual([20.5]);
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

  it("Pulumi's cancelling line is read from the engine's events only, not its stdout pipe", async () => {
    const { watch, aborts } = await stallAt({ [DB_ID]: () => off('vc2-1c-2gb') });
    // The pipe has no order against the events that say what is in flight.
    expect(watch).not.toHaveProperty('onOutput');
    watch.onEvent({ stdoutEvent: { message: 'Updating (prod):\n' } });
    expect(aborts).toHaveLength(1);
    watch.onEvent(cancellingEvent);
    expect(aborts).toHaveLength(2);
    watch.stop();
  });

  it('a create or delete in flight is waited out first, so a stop never leaves one pending', async () => {
    const { watch, aborts } = watchOf({ [DB_ID]: () => off('vc2-1c-2gb') });
    const workerUrn = `urn:pulumi:prod::myapp::${TYPE}::worker-2`;
    watch.onEvent(updateEvent({ name: 'db', role: 'db', id: DB_ID }));
    watch.onEvent({ resourcePreEvent: { metadata: { op: 'create', urn: workerUrn, type: TYPE } } });
    await pass(20.6);
    expect(aborts).toHaveLength(1);
    watch.onEvent(cancellingEvent);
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

  it('the old plan is the one the provider read back, before the recorded input', () => {
    const meta = updateEvent({ name: 'db', role: 'db', id: DB_ID }).resourcePreEvent.metadata;
    meta.old.outputs = { ...meta.old.outputs, plan: 'vc2-2c-4gb' };
    expect(resizeOf(meta, spec)?.oldPlan).toBe('vc2-2c-4gb');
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

  it("the provider's own words go after the plans, and nothing when it said none", () => {
    expect(describeResizeStall({ ...details, reported: STOPPED }).message).toContain(
      `instead of resizing it to vc2-4c-8gb (Vultr reports ${STOPPED}), so the scale stopped`,
    );
    expect(describeResizeStall(details).message).toContain(
      'instead of resizing it to vc2-4c-8gb, so the scale stopped',
    );
  });

  it('a server with no address yet is named by its id and region', () => {
    const { message } = describeResizeStall({ ...details, publicIp: null });
    expect(message).toContain(`(instance ${DB_ID}, ewr)`);
  });

  it('the hint: the console first, then a ticket quoting the instance, then the same scale, which ends its own line', () => {
    const { hint } = describeResizeStall({ ...details, rerunCommand: RERUN });
    expect(hint).toBe(
      `check the Vultr console first: if it shows myapp-prod-master running on vc2-4c-8gb, Vultr finished the resize late, so just run the same scale again. if not, open a ticket with Vultr support quoting instance ${DB_ID} and ask them to finish or revert the resize. once every server in this scale is running again (start one in the Vultr console if it stays off), run the same scale again: it resizes whatever is still on the old plan and finishes the rest.\n  ${RERUN}`,
    );
    expect(hint.split('\n').at(-1)).toBe(`  ${RERUN}`);
  });

  it('no em or en dashes anywhere', () => {
    for (const role of ['db', 'master', 'worker', 'other']) {
      for (const side of [null, 'primary', 'standby'] as const) {
        const { message, hint } = describeResizeStall({
          ...details,
          role,
          side,
          reported: STOPPED,
        });
        expect(`${message}\n${hint}`).not.toMatch(/[–—]/);
      }
    }
  });
});

/**
 * What failover reads to keep every standby server at its size
 * (lib/deploy/failover-sizes.js), and what its converge's preview refuses
 * (converge-cluster.js keepServerTypes): each provider's size input, by the
 * server class's sizeInput.
 */
describe('server sizes in a state, and a planned size change', () => {
  const SERVERS = [
    ['hcloud:index/server:Server', 'serverType', { labels: { role: 'db' } }],
    ['digitalocean:index/droplet:Droplet', 'size', { tags: ['role:db'] }],
    ['vultr:index/instance:Instance', 'plan', { tags: ['role:db'] }],
    ['linode:index/instance:Instance', 'type', { tags: ['role:db'] }],
    ['scaleway:instance/server:Server', 'type', { tags: ['role:db'] }],
  ] as const;

  it.each(SERVERS)('%s: the size from its outputs, then its inputs', (type, key, labels) => {
    const urn = `urn:pulumi:prod-standby::myapp::${type}::db`;
    const name = /^(vultr|linode):/.test(type) ? { label: 'myapp-db' } : { name: 'myapp-db' };
    // The outputs carry what a refresh read; the inputs what the program asked.
    expect(
      serverSizesInState([
        {
          type,
          urn,
          inputs: { ...name, ...labels, [key]: 'small' },
          outputs: { ...name, ...labels, [key]: 'big' },
        },
      ]),
    ).toEqual([{ urn, name: 'myapp-db', role: 'db', type: 'big' }]);
    expect(
      serverTypeChangeOf({
        op: 'update',
        type,
        urn,
        old: { inputs: { ...name, ...labels, [key]: 'small' } },
        new: { inputs: { ...name, ...labels, [key]: 'big' } },
      }),
    ).toEqual({ urn, name: 'myapp-db', role: 'db', from: 'small', to: 'big' });
  });

  it('skips what is no server, on its way out, or without a size', () => {
    const hz = (urn: string, extra: Record<string, unknown> = {}) => ({
      type: 'hcloud:index/server:Server',
      urn: `urn:pulumi:s::p::hcloud:index/server:Server::${urn}`,
      inputs: { serverType: 'cx23', labels: { role: 'worker' } },
      ...extra,
    });
    expect(
      serverSizesInState([
        { type: 'pulumi:pulumi:Stack', urn: 'urn:pulumi:s::p::pulumi:pulumi:Stack::x' },
        { type: 'hcloud:index/firewall:Firewall', inputs: { serverType: 'cx23' } },
        hz('w1'),
        hz('w2', { delete: true }),
        hz('w3', { inputs: { labels: { role: 'worker' } } }),
      ]),
    ).toEqual([
      { urn: expect.stringMatching(/::w1$/), name: 'w1', role: 'worker', type: 'cx23' },
      { urn: expect.stringMatching(/::w3$/), name: 'w3', role: 'worker', type: null },
    ]);
    expect(serverSizesInState(undefined)).toEqual([]);
  });

  it('a change of anything but the size, a create, a delete or a case change is no size change', () => {
    const type = 'hcloud:index/server:Server';
    const meta = (op: string, from: string | undefined, to: string | undefined, extra = {}) => ({
      op,
      type,
      urn: `urn:pulumi:s::p::${type}::w1`,
      old: from === undefined ? undefined : { inputs: { serverType: from, ...extra } },
      new: to === undefined ? undefined : { inputs: { serverType: to } },
    });
    expect(serverTypeChangeOf(meta('update', 'cx23', 'cx23', { userData: 'a' }))).toBeNull();
    expect(serverTypeChangeOf(meta('update', 'cx23', 'CX23'))).toBeNull();
    expect(serverTypeChangeOf(meta('create', undefined, 'cx33'))).toBeNull();
    expect(serverTypeChangeOf(meta('delete', 'cx23', undefined))).toBeNull();
    expect(serverTypeChangeOf(meta('same', 'cx23', 'cx33'))).toBeNull();
    expect(
      serverTypeChangeOf({
        ...meta('update', 'cx23', 'cx33'),
        type: 'hcloud:index/firewall:Firewall',
      }),
    ).toBeNull();
    // A replace that changes the size is one too.
    expect(serverTypeChangeOf(meta('replace', 'cx23', 'cx33'))).toMatchObject({
      name: 'w1',
      from: 'cx23',
      to: 'cx33',
    });
  });
});
