/**
 * Census: every provider decides whether a scale's in-place resize needs the
 * stall watch (RESIZE_STALL_WATCH, src/lib/providers/base.js), and a new
 * provider cannot inherit the base class's blank answer.
 *
 * Watched: the class names the plan input and implements readResizeState.
 * Not watched: one line that says why, and no read. Only Vultr is watched
 * today: its provider waits an hour on the plan alone, and twice left a
 * server powered off on its old plan for that hour (runs 45994716507 and
 * 46026681963). The programs' side (each watched server carries the plan
 * input, and a change of it reads as a named resize) is in
 * tests/unit/iac/server-create-timeouts-census.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { SERVER_RESOURCE_TYPES } from '../../../src/lib/iac/create-timeout.js';
import { BaseProvider } from '../../../src/lib/providers/base.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';

type Watch = { planInput?: string; publicIpOutput?: string; notNeeded?: string };

/** What a provider class decided, or why its decision does not count. */
function decision(Provider: typeof BaseProvider): string {
  if (!Object.hasOwn(Provider, 'RESIZE_STALL_WATCH')) {
    return `${Provider.NAME} does not declare RESIZE_STALL_WATCH`;
  }
  const watch = Provider.RESIZE_STALL_WATCH as Watch;
  if (!Object.isFrozen(watch)) return `${Provider.NAME}'s RESIZE_STALL_WATCH is not frozen`;
  const reads = Object.hasOwn(Provider.prototype, 'readResizeState');
  if (typeof watch.planInput === 'string' && watch.planInput !== '') {
    if (!reads) return `${Provider.NAME} watches resizes but has no readResizeState`;
    if (!(Provider.SERVER_RESOURCE_TYPE in SERVER_RESOURCE_TYPES)) {
      return `${Provider.NAME}'s server type is not a server class`;
    }
    return 'watched';
  }
  const why = watch.notNeeded ?? '';
  if (why.trim() === '') return `${Provider.NAME} gives no reason it needs no watch`;
  if (/\n/.test(why)) return `${Provider.NAME}'s reason is more than one line`;
  if (reads) return `${Provider.NAME} needs no watch but implements readResizeState`;
  return 'not needed';
}

describe('every provider decides on the resize stall watch (census)', () => {
  it('covers every registered provider', () => {
    expect(Object.keys(PROVIDERS).sort()).toEqual(
      ['digitalocean', 'hetzner', 'linode', 'scaleway', 'vultr'].sort(),
    );
  });

  it.each(Object.entries(PROVIDERS))('%s decides', (_id, Provider) => {
    expect(decision(Provider as typeof BaseProvider)).toMatch(/^(watched|not needed)$/);
  });

  it('only Vultr is watched', () => {
    const watched = Object.entries(PROVIDERS)
      .filter(([, Provider]) => decision(Provider as typeof BaseProvider) === 'watched')
      .map(([id]) => id);
    expect(watched).toEqual(['vultr']);
  });

  it('a new provider that says nothing fails, as does one that says too little', () => {
    class NewCloud extends BaseProvider {
      static NAME = 'New Cloud';
    }
    expect(decision(NewCloud)).toBe('New Cloud does not declare RESIZE_STALL_WATCH');

    class Blank extends BaseProvider {
      static NAME = 'Blank Cloud';
      static RESIZE_STALL_WATCH = Object.freeze({ notNeeded: '' });
    }
    expect(decision(Blank)).toBe('Blank Cloud gives no reason it needs no watch');

    class Unread extends BaseProvider {
      static NAME = 'Unread Cloud';
      static SERVER_RESOURCE_TYPE = 'vultr:index/instance:Instance';
      static RESIZE_STALL_WATCH = Object.freeze({ planInput: 'plan' });
    }
    expect(decision(Unread)).toBe('Unread Cloud watches resizes but has no readResizeState');
  });
});
