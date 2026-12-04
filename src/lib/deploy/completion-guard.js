/**
 * Silent-success guard for the deploy process. A deploy chain whose promise
 * never settles leaves Node with nothing to wait on, so it exits 0 without its
 * DR gate or its config write. `executeDeployment` arms the guard on entry and
 * marks completion only after the terminal config write; an exit with a
 * success code while armed-but-not-completed is forced non-zero with a
 * diagnostic. The runner's `required`-step throw covers the other class, a
 * load-bearing step gated out.
 * Why: docs/history.md, "A deploy that exits 0 has not proven it finished" (2026-07-07).
 */

import { UNSETTLED_EXIT_CODE } from '../cli/exit-guard.js';

// Neutral as to the code being exited with: this fires both on a success exit
// (the original silent-exit-0 case) and on the CLI-wide guard's 70, where
// "exiting successfully" would have been simply false.
const GUARD_MESSAGE =
  '\nFATAL: the deploy process is exiting but the deployment never reached its ' +
  'terminal state, configuration was NOT persisted and the replication/DR gate was NOT ' +
  'verified. This is the silent-failure guard: the deploy did NOT complete (a deploy step ' +
  'likely hung or an awaited promise never settled). Treat this environment as NOT deployed; ' +
  're-run `vibecarbon deploy` and check the deploy log.\n';

let armed = false;
let completed = false;
let registered = false;

/**
 * Pure decision function (exported for unit tests): given the guard state and
 * the code the process is exiting with, decide whether to fail the exit.
 * @param {{armed:boolean, completed:boolean, exitCode:number|null|undefined}} state
 * @returns {{fail:boolean, message?:string, exitCode?:number}}
 */
export function evaluateExitGuard({ armed: isArmed, completed: isCompleted, exitCode }) {
  if (!isArmed || isCompleted) return { fail: false };

  // A SUCCESS exit (0 / unset) is the original silent-failure case: force a
  // non-zero code and say why.
  const isSuccessCode = exitCode === 0 || exitCode === undefined || exitCode === null;
  if (isSuccessCode) {
    return { fail: true, message: GUARD_MESSAGE, exitCode: 1 };
  }

  // The CLI-wide unsettled guard (lib/cli/exit-guard.js) gets to `beforeExit`
  // first and stamps 70 on the same drain this guard was built for. That code
  // is already loud, but it is generic — it cannot say that config was never
  // persisted or that the DR gate never ran. Keep its code, add our meaning.
  if (exitCode === UNSETTLED_EXIT_CODE) {
    return { fail: true, message: GUARD_MESSAGE, exitCode: UNSETTLED_EXIT_CODE };
  }

  // Any other non-zero code is a real failure that already reported itself —
  // never mask it.
  return { fail: false };
}

/**
 * Arm the guard for the current deploy. Call once at the top of
 * executeDeployment. Registers a single process 'exit' handler (idempotent).
 * Skips handler registration under Vitest so a test that exercises the
 * orchestrator can't flip the test runner's own exit code — the decision logic
 * is validated directly via `evaluateExitGuard`.
 */
export function armDeployCompletionGuard() {
  armed = true;
  completed = false;
  if (registered || process.env.VITEST) return;
  registered = true;
  process.on('exit', (code) => {
    // 'exit' handlers must be synchronous. For a NATURAL event-loop drain
    // (exactly tonight's failure) Node finalizes the code from process.exitCode
    // AFTER handlers run, so setting it here takes effect.
    const verdict = evaluateExitGuard({ armed, completed, exitCode: code });
    if (verdict.fail) {
      process.exitCode = verdict.exitCode;
      process.stderr.write(verdict.message);
    }
  });
}

/**
 * Mark the deploy as having reached its terminal, fully-persisted state. Call
 * once at the very end of executeDeployment (after the final config write).
 */
export function markDeployCompleted() {
  completed = true;
}

/** Test-only: reset module state between cases. */
export function __resetCompletionGuardForTest() {
  armed = false;
  completed = false;
}
