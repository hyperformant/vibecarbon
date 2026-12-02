import { vi } from 'vitest';

/**
 * Make the retry waits of a ladder instant, and record which ones it asked
 * for. Only a `setTimeout` for exactly one of `waitsMs` is shortened (to 0);
 * every other timer, a command's own timeout included, runs for real. A test
 * then asserts the ladder it pins from `requested`, not from the clock.
 * Call `restore()` in afterEach.
 */
export function skipRetryWaits(waitsMs: readonly number[]) {
  const real = globalThis.setTimeout;
  const requested: number[] = [];
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (typeof ms === 'number' && waitsMs.includes(ms)) {
      requested.push(ms);
      return real(fn, 0, ...args);
    }
    return real(fn, ms, ...args);
  }) as typeof setTimeout);
  return { requested, restore: () => spy.mockRestore() };
}
