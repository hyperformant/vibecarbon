/**
 * The resize stall watch (src/lib/iac/resize-stall.js) under every command
 * whose up can resize a server in place: scale, deploy, `deploy -restore`
 * and failover. Every up is watched since 2026-11-30 (lib/iac/index.js
 * runUp); the command only words the stop. Driven as
 * tests/unit/iac/resize-stall.test.ts drives it: engine events in, one read
 * of each resizing server every 30 s on a fake clock, the scripted answers
 * of a Vultr instance over time.
 *
 * Two stall shapes:
 *   - powered off on the old plan (runs 45994716507 and 46026681963,
 *     2026-11-27), #631's;
 *   - running on the old plan and not answering (run 46515843791,
 *     2026-11-30, lax): the database server's SSH port timed out from about
 *     16 minutes into its resize while Vultr reported `status ok, power
 *     running, subscription active, plan vc2-1c-2gb` for the rest of the
 *     hour.
 * And the healthy shapes neither may stop: a database server down on its
 * old plan for 9.2 minutes (run 45922250720), and 18.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createResizeStallWatch,
  describeResizeStall,
  RESIZE_STALL_COMMANDS,
  ResizeStallError,
  serversInState,
} from '../../../src/lib/iac/resize-stall.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';

const MIN = 60_000;
// Run 46515843791's scale started its up at 21:43:26Z.
const START = Date.parse('2026-11-30T21:43:26Z');
const TYPE = 'vultr:index/instance:Instance';
const DB_ID = 'd950c238-ad31-4798-8c4d-712bc383db7f';
const DB_IP = '140.82.17.173';

type State = {
  poweredOn: boolean | null;
  plan: string | null;
  detail?: string;
  reachable?: boolean | null;
};
type Script = (minutesIn: number) => State | Error;
type Command = 'scale' | 'deploy' | 'restore' | 'failover';

/** Each command as its rerun line spells it, and the side its up runs on. */
const COMMANDS: Record<
  Command,
  { rerun: string; side: 'primary' | 'standby' | null; noun: string }
> = {
  scale: { rerun: 'vibecarbon scale prod -type vc2-4c-8gb -y', side: 'primary', noun: 'scale' },
  deploy: {
    rerun: 'vibecarbon deploy prod -server-type vc2-4c-8gb -y',
    side: null,
    noun: 'deploy',
  },
  restore: {
    rerun: 'vibecarbon deploy prod -mode k8s -server-type vc2-4c-8gb -restore latest -y',
    side: null,
    noun: 'deploy',
  },
  failover: {
    rerun: 'vibecarbon failover prod -server-type vc2-4c-8gb -y',
    side: 'standby',
    noun: 'failover',
  },
};

/** The engine's resourcePreEvent of a Vultr instance's update (or another op). */
function stepEvent({
  name,
  role,
  id,
  op = 'update',
  type = TYPE,
}: {
  name: string;
  role: string;
  id: string;
  op?: string;
  type?: string;
}) {
  const inputs = {
    label: `myapp-prod-${name}`,
    region: 'lax',
    plan: 'vc2-1c-2gb',
    tags: ['project:myapp', 'environment:prod', `role:${role}`],
  };
  return {
    resourcePreEvent: {
      metadata: {
        op,
        urn: `urn:pulumi:prod::myapp::${type}::${name}`,
        type,
        old: { id, inputs, outputs: { ...inputs, mainIp: DB_IP } },
        new: { inputs: { ...inputs, plan: 'vc2-4c-8gb' } },
        diffs: ['plan'],
      },
    },
  };
}
const outputsEvent = (name: string, type = TYPE) => ({
  resOutputsEvent: { metadata: { op: 'update', urn: `urn:pulumi:prod::myapp::${type}::${name}` } },
});
const cancellingEvent = {
  stdoutEvent: {
    message:
      '^C received; cancelling. If you would like to terminate immediately, press ^C again.\n',
  },
};

/** A watch under `command` whose reads of the db follow `script` on the fake clock. */
function watchOf(script: Script, command: Command | null = 'scale') {
  const logged: string[] = [];
  const aborts: number[] = [];
  let reads = 0;
  const watch = createResizeStallWatch({
    Provider: VultrProvider,
    command,
    side: command ? COMMANDS[command].side : null,
    rerunCommand: command ? COMMANDS[command].rerun : null,
    readResizeState: async () => {
      reads += 1;
      const answer = script((Date.now() - START) / MIN);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    log: (line: string) => logged.push(line),
  });
  // In seconds: the first interrupt at the threshold, the second 5 s on
  // (TERMINATE_AFTER_MS) once nothing but in-place updates is in flight.
  watch.signal.addEventListener('abort', () =>
    aborts.push(Math.round((Date.now() - START) / 1000)),
  );
  return { watch, logged, aborts, reads: () => reads };
}
const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MIN);

const RUNNING = 'power_status running, status active, server_status ok';
const STOPPED = 'power_status stopped, status active, server_status ok';
/** Running, and the probe's answer (true, false, null; left out: not probed). */
const running = (plan: string, reachable?: boolean | null): State => ({
  poweredOn: true,
  plan,
  detail: RUNNING,
  ...(reachable !== undefined && { reachable }),
});
const off = (plan: string): State => ({ poweredOn: false, plan, detail: STOPPED });

/** Run 45922250720's healthy db resize, powered off on its old plan for `offFor` minutes. */
const healthyOff =
  (offFor: number): Script =>
  (t) =>
    t < 1.5
      ? running('vc2-1c-2gb', true)
      : t < 1.5 + offFor
        ? off('vc2-1c-2gb')
        : t < 2 + offFor
          ? off('vc2-4c-8gb')
          : running('vc2-4c-8gb', true);

/**
 * The same healthy resize seen from here: answering, then not answering on
 * its old plan for `downFor` minutes (the guest down, whatever Vultr says of
 * its power), then on the new plan.
 */
const healthyQuiet =
  (downFor: number): Script =>
  (t) =>
    t < 1.5
      ? running('vc2-1c-2gb', true)
      : t < 1.5 + downFor
        ? running('vc2-1c-2gb', false)
        : running('vc2-4c-8gb', t >= 2 + downFor);

/** Run 46515843791's db: answering for 15.5 minutes, then running, old plan, silent. */
const run46515843791: Script = (t) =>
  t < 15.5 ? running('vc2-1c-2gb', true) : running('vc2-1c-2gb', false);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

it('names the four commands that can resize a server in place', () => {
  expect([...RESIZE_STALL_COMMANDS].sort()).toEqual(['deploy', 'failover', 'restore', 'scale']);
});

// What a stopped failover reports it left: the servers its state holds by
// role, read from the checkpoint (the outputs stay the last finished up's).
it('counts the servers of a role a stopped up left in its state', () => {
  const vultr = (name: string, role: string, extra: Record<string, unknown> = {}) => ({
    type: 'vultr:index/instance:Instance',
    urn: `urn:pulumi:prod-standby::myapp::vultr:index/instance:Instance::${name}`,
    inputs: { tags: [`role:${role}`, 'project:myapp'] },
    outputs: { tags: [`role:${role}`, 'project:myapp'] },
    ...extra,
  });
  const resources = [
    { type: 'pulumi:pulumi:Stack', urn: 'urn:pulumi:prod-standby::myapp::pulumi:pulumi:Stack::x' },
    vultr('master', 'master'),
    vultr('db', 'db'),
    vultr('worker-1', 'worker'),
    vultr('worker-2', 'worker'),
    // A replace's old half, marked for deletion: on its way out.
    vultr('worker-2', 'worker', { delete: true }),
    // Not a server, whatever its tags.
    { type: 'vultr:index/vpc:Vpc', outputs: { tags: ['role:worker'] } },
    // A Hetzner server labels by map.
    { type: 'hcloud:index/server:Server', inputs: { labels: { role: 'worker' } } },
  ];
  expect(serversInState(resources, 'worker')).toBe(3);
  expect(serversInState(resources, 'db')).toBe(1);
  expect(serversInState(resources, 'compose')).toBe(0);
  expect(serversInState(undefined, 'worker')).toBe(0);
});

describe.each(Object.keys(COMMANDS) as Command[])('under %s', (command) => {
  const { rerun, noun } = COMMANDS[command];

  it('the healthy db resize, off on its old plan for 9.2 minutes, does not stop', async () => {
    const { watch, aborts } = watchOf(healthyOff(9.2), command);
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(11.25);
    watch.onEvent(outputsEvent('db'));
    await pass(30);
    watch.stop();
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
  });

  it('the same shape off for 18 minutes does not stop either', async () => {
    const { watch, aborts } = watchOf(healthyOff(18), command);
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(20);
    watch.onEvent(outputsEvent('db'));
    await pass(30);
    watch.stop();
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
  });

  it(`a stall powered off on the old plan stops at 22.0 minutes, worded for the ${command}`, async () => {
    const { watch, aborts, logged } = watchOf(
      (t) => (t < 2 ? running('vc2-1c-2gb', true) : off('vc2-1c-2gb')),
      command,
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(23);
    expect(aborts).toEqual([22 * 60, 22 * 60 + 5]);
    const stall = watch.stalled as ResizeStallError;
    expect(stall).toBeInstanceOf(ResizeStallError);
    expect(stall.message).toContain(
      `powered off and still on vc2-1c-2gb for 20 minutes, since 21:45 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${STOPPED}), so the ${noun} stopped here`,
    );
    expect(stall.hint).toContain(`so just run the same ${noun} again.`);
    expect(stall.hint.endsWith(`\n  ${rerun}`)).toBe(true);
    expect(stall.resizeStall).toMatchObject({ command, rerunCommand: rerun });
    expect(logged.at(-1)).toBe(
      `[resize] myapp-prod-db stayed powered off on vc2-1c-2gb for 20 minutes; stopping the ${noun}`,
    );
    watch.stop();
  });

  it('a whole hour of failed reads never stops it', async () => {
    const { watch, aborts, reads } = watchOf(() => new Error('Vultr GET /instances: 503'), command);
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(60);
    watch.stop();
    expect(reads()).toBe(120);
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
  });

  it(`run 46515843791's db, running and silent on its old plan, stops at 35.5 minutes, worded for the ${command}`, async () => {
    const { watch, aborts } = watchOf(run46515843791, command);
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(36);
    expect(aborts).toEqual([35.5 * 60, 35.5 * 60 + 5]);
    const stall = watch.stalled as ResizeStallError;
    expect(stall.message).toContain(
      `unreachable and still on vc2-1c-2gb for 20 minutes, since 21:58 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${RUNNING}, but it has not answered on its SSH port from here), so the ${noun} stopped here`,
    );
    expect(stall.hint.endsWith(`\n  ${rerun}`)).toBe(true);
    watch.stop();
  });

  it('the second interrupt waits for a server create in flight, then terminates', async () => {
    // A failover's converge creates the standby's workers while it resizes;
    // a deploy may too. The stop must never leave a pending create.
    const { watch, aborts } = watchOf(
      (t) => (t < 2 ? running('vc2-1c-2gb', true) : off('vc2-1c-2gb')),
      command,
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    watch.onEvent(stepEvent({ name: 'worker-2', role: 'worker', id: '', op: 'create' }));
    await pass(22);
    expect(aborts).toEqual([22 * 60]);
    watch.onEvent(cancellingEvent);
    await pass(5);
    // Pulumi said it is cancelling and the fallback passed: still one, the create runs.
    expect(aborts).toEqual([22 * 60]);
    watch.onEvent(outputsEvent('worker-2'));
    expect(aborts).toEqual([22 * 60, 27 * 60]);
    watch.stop();
  });
});

describe('a server running on its old plan that does not answer', () => {
  it('a healthy resize quiet on its old plan for 9.2 minutes does not stop', async () => {
    const { watch, aborts, logged } = watchOf(healthyQuiet(9.2));
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(12);
    watch.onEvent(outputsEvent('db'));
    await pass(30);
    watch.stop();
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    expect(logged).toEqual([
      `[resize] Vultr has myapp-prod-db running on vc2-1c-2gb (${RUNNING}), but it does not answer on its SSH port; a resize can keep it down for several minutes while Vultr moves it, so the scale stops only if it stays down for 20 minutes`,
      `[resize] Vultr has myapp-prod-db on vc2-4c-8gb now (${RUNNING}); waiting for its update to end`,
    ]);
  });

  it('nor one quiet for 18 minutes', async () => {
    const { watch, aborts } = watchOf(healthyQuiet(18));
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(21);
    watch.onEvent(outputsEvent('db'));
    await pass(30);
    watch.stop();
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
  });

  it("run 46515843791's timeline stops at the threshold, with the provider's words and the probe's", async () => {
    const { watch, aborts, logged } = watchOf(run46515843791);
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(35);
    expect(aborts).toEqual([]);
    await pass(1);
    expect(aborts).toEqual([35.5 * 60, 35.5 * 60 + 5]);
    const stall = watch.stalled as ResizeStallError;
    expect(stall.message).toBe(
      `Vultr has kept the database server myapp-prod-db (instance ${DB_ID}, ${DB_IP}, lax) unreachable and still on vc2-1c-2gb for 20 minutes, since 21:58 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${RUNNING}, but it has not answered on its SSH port from here), so the scale stopped here rather than wait up to an hour on it. A resize that stalls like this is on Vultr's side, not something in your project. It is your cluster's database server, so your app may be down while it is unreachable.`,
    );
    expect(stall.resizeStall.downAs).toEqual({
      stopped: false,
      unreachable: true,
      last: 'unreachable',
    });
    expect(logged).toEqual([
      `[resize] Vultr has myapp-prod-db running on vc2-1c-2gb (${RUNNING}), but it does not answer on its SSH port; a resize can keep it down for several minutes while Vultr moves it, so the scale stops only if it stays down for 20 minutes`,
      '[resize] myapp-prod-db stayed unreachable on vc2-1c-2gb for 20 minutes; stopping the scale',
    ]);
    watch.stop();
  });

  it('one answer clears the clock: quiet 15 minutes, one answer, quiet 15 more does not stop', async () => {
    const { watch, aborts, logged } = watchOf((t) =>
      t < 1
        ? running('vc2-1c-2gb', true)
        : t < 16
          ? running('vc2-1c-2gb', false)
          : t < 16.5
            ? running('vc2-1c-2gb', true)
            : t < 31.5
              ? running('vc2-1c-2gb', false)
              : running('vc2-4c-8gb', true),
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(32);
    watch.onEvent(outputsEvent('db'));
    watch.stop();
    expect(watch.stalled).toBeNull();
    expect(aborts).toEqual([]);
    expect(logged).toContain(
      `[resize] myapp-prod-db answers again on vc2-1c-2gb (${RUNNING}); waiting for its resize to vc2-4c-8gb`,
    );
  });

  it('and the clock starts over from the next quiet read', async () => {
    const { watch, aborts } = watchOf((t) =>
      t < 1
        ? running('vc2-1c-2gb', true)
        : t < 16
          ? running('vc2-1c-2gb', false)
          : t < 16.5
            ? running('vc2-1c-2gb', true)
            : running('vc2-1c-2gb', false),
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(36);
    expect(aborts).toEqual([]);
    await pass(1);
    expect(aborts).toEqual([36.5 * 60, 36.5 * 60 + 5]);
    watch.stop();
  });

  it('a probe that could not run neither counts nor clears the clock', async () => {
    // Quiet from 2, the probe unable to run from 10 to 15, quiet after: the
    // clock that started at 2 runs on through the gap, and stops at 22.
    const { watch, aborts } = watchOf((t) =>
      t < 2
        ? running('vc2-1c-2gb', true)
        : t >= 10 && t < 15
          ? running('vc2-1c-2gb', null)
          : running('vc2-1c-2gb', false),
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(23);
    expect(aborts).toEqual([22 * 60, 22 * 60 + 5]);
    watch.stop();
  });

  it('a probe that never runs never stops anything', async () => {
    const { watch, aborts, logged } = watchOf((t) =>
      t < 2 ? running('vc2-1c-2gb', true) : running('vc2-1c-2gb', null),
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(60);
    watch.stop();
    expect(aborts).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('a server this machine never reached is read by its power alone: an hour of silence never stops it', async () => {
    // The firewall lets the operator CIDRs through; from another address every
    // probe times out, and that says nothing about the server.
    const { watch, aborts, logged } = watchOf(() => running('vc2-1c-2gb', false));
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(60);
    watch.stop();
    expect(aborts).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('quiet, then powered off, is one spell, worded as both', async () => {
    // A guest shutting down stops answering before Vultr reports it stopped.
    const { watch, aborts, logged } = watchOf((t) =>
      t < 2
        ? running('vc2-1c-2gb', true)
        : t < 3
          ? running('vc2-1c-2gb', false)
          : off('vc2-1c-2gb'),
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(23);
    expect(aborts).toEqual([22 * 60, 22 * 60 + 5]);
    const stall = watch.stalled as ResizeStallError;
    expect(stall.message).toContain(
      `powered off or unreachable and still on vc2-1c-2gb for 20 minutes, since 21:45 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${STOPPED}), so the scale stopped here`,
    );
    // Off at the last read: the hint asks for a start, not for an answer.
    expect(stall.hint).toContain('start one in the Vultr console if it stays off');
    expect(logged[1]).toBe(`[resize] Vultr now reports myapp-prod-db as ${STOPPED}`);
    watch.stop();
  });

  it("every server is read at once, so a slow probe never stretches the others' reads", async () => {
    // A probe of a silent server takes up to about 19 s (three 5 s attempts,
    // 2 s apart). Read one after another, four of them would take a tick
    // past the 30 s between reads.
    const started: Array<[string, number]> = [];
    const watch = createResizeStallWatch({
      Provider: VultrProvider,
      command: 'scale',
      rerunCommand: COMMANDS.scale.rerun,
      readResizeState: async (id: string) => {
        started.push([id, (Date.now() - START) / 1000]);
        await new Promise((r) => setTimeout(r, 19_000));
        return running('vc2-1c-2gb', false);
      },
    });
    const ids = [DB_ID, '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5'];
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: ids[0] }));
    watch.onEvent(stepEvent({ name: 'worker-1', role: 'worker', id: ids[1] }));
    await pass(1.5);
    watch.stop();
    // Every 30 s, both servers together. One after another, the worker's
    // read would start 19 s after the db's.
    expect(started).toEqual([
      [ids[0], 30],
      [ids[1], 30],
      [ids[0], 60],
      [ids[1], 60],
      [ids[0], 90],
      [ids[1], 90],
    ]);
  });

  it('a reboot on the new plan that has not answered yet is not a stall', async () => {
    const { watch, aborts } = watchOf((t) =>
      t < 2 ? running('vc2-1c-2gb', true) : running('vc2-4c-8gb', false),
    );
    watch.onEvent(stepEvent({ name: 'db', role: 'db', id: DB_ID }));
    await pass(40);
    watch.stop();
    expect(aborts).toEqual([]);
  });
});

describe('the stop, word for word', () => {
  const details = {
    providerName: 'Vultr',
    urn: 'urn:pulumi:prod::myapp::vultr:index/instance:Instance::db',
    id: DB_ID,
    name: 'myapp-prod-db',
    role: 'db',
    region: 'lax',
    publicIp: DB_IP,
    oldPlan: 'vc2-1c-2gb',
    newPlan: 'vc2-4c-8gb',
    offMinutes: 20,
    since: new Date('2026-11-30T21:59:00Z'),
  };
  const STOP = { stopped: true, unreachable: false, last: 'stopped' } as const;
  const QUIET = { stopped: false, unreachable: true, last: 'unreachable' } as const;
  const FACTS = `myapp-prod-db (instance ${DB_ID}, ${DB_IP}, lax)`;

  it('a deploy', () => {
    const { message, hint } = describeResizeStall({
      ...details,
      command: 'deploy',
      rerunCommand: COMMANDS.deploy.rerun,
      reported: STOPPED,
      downAs: STOP,
    });
    expect(message).toBe(
      `Vultr has kept the database server ${FACTS} powered off and still on vc2-1c-2gb for 20 minutes, since 21:59 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${STOPPED}), so the deploy stopped here rather than wait up to an hour on it. A resize that stalls like this is on Vultr's side, not something in your project. It is your cluster's database server, so your app may be down while it is off.`,
    );
    expect(hint).toBe(
      `check the Vultr console first: if it shows myapp-prod-db running on vc2-4c-8gb, Vultr finished the resize late, so just run the same deploy again. if not, open a ticket with Vultr support quoting instance ${DB_ID} and ask them to finish or revert the resize. once every server in this deploy is running again (start one in the Vultr console if it stays off), run the same deploy again: it picks up where this one stopped and resizes whatever is still on the old plan.\n  vibecarbon deploy prod -server-type vc2-4c-8gb -y`,
    );
  });

  it('a deploy -restore', () => {
    const { hint } = describeResizeStall({
      ...details,
      command: 'restore',
      rerunCommand: COMMANDS.restore.rerun,
      reported: STOPPED,
      downAs: STOP,
    });
    expect(hint).toBe(
      `check the Vultr console first: if it shows myapp-prod-db running on vc2-4c-8gb, Vultr finished the resize late, so just run the same deploy again. if not, open a ticket with Vultr support quoting instance ${DB_ID} and ask them to finish or revert the resize. once every server in this deploy is running again (start one in the Vultr console if it stays off), run the same deploy again: it picks up where this one stopped, resizes whatever is still on the old plan and goes on with the restore.\n  vibecarbon deploy prod -mode k8s -server-type vc2-4c-8gb -restore latest -y`,
    );
  });

  it('a failover, powered off: Vultr finishes or reverts it, and only then the rerun, with no start mid-resize', () => {
    const { message, hint } = describeResizeStall({
      ...details,
      command: 'failover',
      side: 'standby',
      rerunCommand: COMMANDS.failover.rerun,
      reported: STOPPED,
      downAs: STOP,
    });
    expect(message).toBe(
      `Vultr has kept the database server ${FACTS} powered off and still on vc2-1c-2gb for 20 minutes, since 21:59 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${STOPPED}), so the failover stopped here rather than wait up to an hour on it. A resize that stalls like this is on Vultr's side, not something in your project. It is on the standby cluster your app is failing over to, so the failover cannot finish until it is back.`,
    );
    expect(hint).toBe(
      `check the Vultr console first: if it shows myapp-prod-db running on vc2-4c-8gb, Vultr finished the resize late, so just run the same failover again. if not, open a ticket with Vultr support quoting instance ${DB_ID} and ask them to finish or revert the resize. once Vultr has finished or reverted the resize and myapp-prod-db is running again (start it in the Vultr console if it stays off), run the same failover again: it asks for the resize again only if it was reverted, under the same watch, and stops again if that one stalls too; otherwise it goes on with the failover.\n  vibecarbon failover prod -server-type vc2-4c-8gb -y`,
    );
  });

  it('a failover, unreachable: the ticket asks for it back, and the rerun waits on Vultr', () => {
    const { message, hint } = describeResizeStall({
      ...details,
      command: 'failover',
      side: 'standby',
      rerunCommand: COMMANDS.failover.rerun,
      reported: RUNNING,
      downAs: QUIET,
    });
    expect(message).toBe(
      `Vultr has kept the database server ${FACTS} unreachable and still on vc2-1c-2gb for 20 minutes, since 21:59 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${RUNNING}, but it has not answered on its SSH port from here), so the failover stopped here rather than wait up to an hour on it. A resize that stalls like this is on Vultr's side, not something in your project. It is on the standby cluster your app is failing over to, so the failover cannot finish until it is back.`,
    );
    expect(hint).toBe(
      `check the Vultr console first: if it shows myapp-prod-db running on vc2-4c-8gb, Vultr finished the resize late, so just run the same failover again. if not, open a ticket with Vultr support quoting instance ${DB_ID}: Vultr reports it running on vc2-1c-2gb, but it does not answer, so ask them to finish or revert the resize and bring it back. once Vultr has finished or reverted the resize and myapp-prod-db is running and answering again, run the same failover again: it asks for the resize again only if it was reverted, under the same watch, and stops again if that one stalls too; otherwise it goes on with the failover.\n  vibecarbon failover prod -server-type vc2-4c-8gb -y`,
    );
  });

  it('a compose server: the app runs on it, so the app may be down while it is off', () => {
    const stopped = describeResizeStall({
      ...details,
      role: 'compose',
      command: 'deploy',
      rerunCommand: COMMANDS.deploy.rerun,
      reported: STOPPED,
      downAs: STOP,
    });
    expect(stopped.message).toBe(
      `Vultr has kept the server ${FACTS} powered off and still on vc2-1c-2gb for 20 minutes, since 21:59 UTC, instead of resizing it to vc2-4c-8gb (Vultr reports ${STOPPED}), so the deploy stopped here rather than wait up to an hour on it. A resize that stalls like this is on Vultr's side, not something in your project. It is the server your app runs on, so your app may be down while it is off.`,
    );
    const quiet = describeResizeStall({
      ...details,
      role: 'compose',
      command: 'deploy',
      rerunCommand: COMMANDS.deploy.rerun,
      reported: RUNNING,
      downAs: QUIET,
    });
    expect(quiet.message).toMatch(
      / It is the server your app runs on, so your app may be down while it is unreachable\.$/,
    );
  });

  it('a scale, unreachable', () => {
    const { hint } = describeResizeStall({
      ...details,
      command: 'scale',
      rerunCommand: COMMANDS.scale.rerun,
      reported: RUNNING,
      downAs: QUIET,
    });
    expect(hint).toBe(
      `check the Vultr console first: if it shows myapp-prod-db running on vc2-4c-8gb, Vultr finished the resize late, so just run the same scale again. if not, open a ticket with Vultr support quoting instance ${DB_ID}: Vultr reports it running on vc2-1c-2gb, but it does not answer, so ask them to finish or revert the resize and bring it back. once every server in this scale is running and answering again, run the same scale again: it resizes whatever is still on the old plan and finishes the rest.\n  vibecarbon scale prod -type vc2-4c-8gb -y`,
    );
  });

  it('an up whose caller named no command stops in words that fit any, with no command line', () => {
    const { message, hint } = describeResizeStall({
      ...details,
      command: null,
      rerunCommand: null,
      reported: STOPPED,
      downAs: STOP,
    });
    expect(message).toContain('so the run stopped here rather than wait up to an hour on it.');
    expect(hint).toBe(
      `check the Vultr console first: if it shows myapp-prod-db running on vc2-4c-8gb, Vultr finished the resize late, so just run the same run again. if not, open a ticket with Vultr support quoting instance ${DB_ID} and ask them to finish or revert the resize. once every server in this run is running again (start one in the Vultr console if it stays off), run the same run again: it resizes whatever is still on the old plan.`,
    );
  });

  it('no em or en dash in any command, role, side or shape, and each hint ends on its command', () => {
    for (const command of RESIZE_STALL_COMMANDS) {
      for (const role of ['db', 'master', 'worker', 'compose', null]) {
        for (const side of ['primary', 'standby', null] as const) {
          for (const downAs of [
            STOP,
            QUIET,
            { stopped: true, unreachable: true, last: 'unreachable' } as const,
          ]) {
            const rerunCommand = COMMANDS[command as Command].rerun;
            const { message, hint } = describeResizeStall({
              ...details,
              role,
              side,
              command,
              rerunCommand,
              reported: STOPPED,
              downAs,
            });
            expect(`${message}\n${hint}`).not.toMatch(/[–—]/);
            expect(hint.split('\n').at(-1)).toBe(`  ${rerunCommand}`);
            // The hint's prose is lowercase-led, as the CLI's hints are.
            expect(hint[0]).toBe(hint[0].toLowerCase());
            // A failover's rerun asks for the same resize, so it waits on
            // Vultr, and no start mid-resize is offered as a way around it.
            if (command === 'failover') {
              expect(hint).toContain(
                'once Vultr has finished or reverted the resize and myapp-prod-db is running',
              );
              expect(hint).not.toMatch(/meanwhile|without waiting|during a resize/);
            }
          }
        }
      }
    }
  });
});
