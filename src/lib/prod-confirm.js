/**
 * Shared production type-to-confirm guard.
 *
 * Destructive commands (destroy, restore, failover) must NOT let a `-y`
 * flag silently blow away a production environment. This module is the
 * single source of truth for "which envs are production" and for the
 * type-to-confirm prompt that runs UNCONDITIONALLY (independent of -y) on those
 * envs — matching `destroy`'s long-standing behavior.
 *
 * `src/destroy.js` imports requiresProdTypeToConfirm from here but keeps its
 * bespoke `projectName-envName` slug prompt (it type-confirms every env
 * interactively, not just prod).
 */

import * as p from '@clack/prompts';
import { exitCancelled } from './cli/exit-guard.js';

/**
 * Returns true for environment names that require a type-to-confirm prompt even
 * when -y is passed. Currently: `prod` and `production` (case-insensitive).
 * A trailing/leading qualifier (e.g. `prod-backup`, `production-us`) is NOT
 * treated as production — it is a distinct environment.
 *
 * @param {string | null | undefined} envName
 * @returns {boolean}
 */
export function requiresProdTypeToConfirm(envName) {
  if (!envName) return false;
  return /^(prod|production)$/i.test(envName);
}

/**
 * If `envName` is a production environment, require the operator to type a
 * confirmation, even under -y; a non-prod env returns at once. A cancel exits
 * 0. `-confirm <value>` answers it for scripts: a match passes, a mismatch
 * exits 1 (a script typo must not turn into a hang). Off a TTY with no
 * `-confirm`, it exits 1 up front rather than open a prompt nothing can answer.
 *
 * @param {string} envName
 * @param {object} [opts]
 * @param {string} [opts.confirmValue=envName] - the exact string to type
 * @param {string} [opts.actionLabel='this operation'] - verb shown in the prompt (e.g. 'restore')
 * @param {boolean} [opts.yes=false] - whether -y was passed (only affects the warning copy)
 * @param {string} [opts.confirm] - value passed via `-confirm`, if any
 * @param {boolean} [opts.isTTY=process.stdin.isTTY] - injectable for tests
 * @returns {Promise<void>}
 */
export async function confirmProdOrExit(envName, opts = {}) {
  const {
    confirmValue = envName,
    actionLabel = 'this operation',
    yes = false,
    confirm,
    isTTY = process.stdin.isTTY === true,
  } = opts;
  if (!requiresProdTypeToConfirm(envName)) return;

  if (confirm !== undefined && confirm !== null) {
    if (confirm === confirmValue) return;
    p.log.error(
      `-confirm ${JSON.stringify(confirm)} does not match the production environment. ` +
        `Pass \`-confirm ${confirmValue}\` to ${actionLabel} it.`,
    );
    process.exit(1);
  }

  if (!isTTY) {
    p.log.error(
      `A ${actionLabel} against a production environment requires type-to-confirm, and there is no ` +
        `interactive terminal to type it in. Re-run from a terminal, or pass \`-confirm ${confirmValue}\` ` +
        'to confirm on the command line.',
    );
    process.exit(1);
  }

  if (yes) {
    p.log.warn(
      `A ${actionLabel} against a production environment still requires type-to-confirm, even with -y.`,
    );
  }

  const doubleConfirm = await p.text({
    message: `Type "${confirmValue}" to confirm ${actionLabel} of the production environment:`,
    validate: (v) => (v !== confirmValue ? `Please type "${confirmValue}" to confirm` : undefined),
  });
  if (p.isCancel(doubleConfirm)) {
    exitCancelled();
  }
}
