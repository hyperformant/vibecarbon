import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetCompletionGuardForTest,
  evaluateExitGuard,
} from '../../../src/lib/deploy/completion-guard.js';

// The silent-success guard converts tonight's failure mode — a deploy process
// that exits 0 while its awaited chain never settled (standby deployK3s promise
// dangled → event loop drained → Node exit 0 with the DR gate + config-persist
// never reached) — into a non-zero exit. These tests pin the pure decision
// function `evaluateExitGuard`, which the process 'exit' handler consults.
describe('evaluateExitGuard', () => {
  afterEach(() => __resetCompletionGuardForTest());

  it('FAILS a success exit when armed but never completed (the k8s-ha silent-exit-0 case)', () => {
    expect(evaluateExitGuard({ armed: true, completed: false, exitCode: 0 })).toEqual({
      fail: true,
      message: expect.stringContaining('silent-failure guard'),
      // The verdict now carries the code to set, because the CLI-wide
      // unsettled guard can hand this one a 70 that must be kept as-is.
      exitCode: 1,
    });
    // A natural event-loop drain exits with process.exitCode unset.
    expect(evaluateExitGuard({ armed: true, completed: false, exitCode: undefined }).fail).toBe(
      true,
    );
    expect(evaluateExitGuard({ armed: true, completed: false, exitCode: null }).fail).toBe(true);
  });

  it('accepts a success exit once the deploy has completed', () => {
    expect(evaluateExitGuard({ armed: true, completed: true, exitCode: 0 }).fail).toBe(false);
  });

  it('never masks an already-failing (non-zero) exit code', () => {
    // A deploy that threw + exited 1 is loud enough; the guard must not touch it.
    expect(evaluateExitGuard({ armed: true, completed: false, exitCode: 1 }).fail).toBe(false);
    expect(evaluateExitGuard({ armed: true, completed: false, exitCode: 130 }).fail).toBe(false);
  });

  it('is inert when never armed (e.g. -h/-v/secret-refuse early exits)', () => {
    expect(evaluateExitGuard({ armed: false, completed: false, exitCode: 0 }).fail).toBe(false);
  });

  it('arm() then markDeployCompleted(): the exit handler fails a success exit until the deploy completes', async () => {
    // Under Vitest, arming registers no 'exit' handler (it could flip the
    // runner's own exit code), so this arms a fresh copy of the module with
    // VITEST unset, takes the handler it registers and calls it by hand.
    vi.resetModules();
    const guard = await import('../../../src/lib/deploy/completion-guard.js');
    const on = vi.spyOn(process, 'on').mockImplementation(() => process);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('VITEST', '');
    const exitCode = process.exitCode;
    try {
      guard.armDeployCompletionGuard();
      const handler = on.mock.calls.find(([event]) => event === 'exit')?.[1] as (
        code: number,
      ) => void;
      expect(handler).toBeTypeOf('function');
      handler(0);
      expect(process.exitCode).toBe(1);
      expect(write).toHaveBeenCalledWith(expect.stringContaining('silent-failure guard'));

      process.exitCode = undefined;
      write.mockClear();
      guard.markDeployCompleted();
      handler(0);
      expect(process.exitCode).toBeUndefined();
      expect(write).not.toHaveBeenCalled();
    } finally {
      process.exitCode = exitCode;
      vi.unstubAllEnvs();
      on.mockRestore();
      write.mockRestore();
    }
  });
});
