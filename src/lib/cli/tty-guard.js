/**
 * TTY guard for interactive-by-default commands. Off a TTY a clack prompt
 * hangs or misbehaves, so a command calls `requireTTYOrFlags()` after parsing:
 * on a TTY it does nothing; off one, it exits 1 naming the flags that would
 * skip the prompts still unanswered. Only those count, so a command that
 * never prompts needs no flags.
 *
 * @typedef {object} PromptRequirement
 * @property {string} flag - the flag name that pre-fills this prompt
 *   (e.g. "env", "action").
 * @property {string} description - what this prompt would ask, in
 *   imperative form (e.g. "select an environment").
 * @property {boolean} satisfied - true if argv already supplies a
 *   value (operator pre-filled via flag or positional). When false,
 *   the command would have opened a prompt.
 */

import { c } from '../colors.js';

/**
 * Verify we're either on an interactive TTY OR the operator supplied
 * every flag needed to skip the prompts. Exits 1 with a canonical
 * "needs TTY or these flags" message otherwise. Returns void on
 * success.
 *
 * @param {object} options
 * @param {PromptRequirement[]} options.requirements - prompts the
 *   command would issue without flag short-circuits.
 * @param {NodeJS.ReadStream} [options.stdin=process.stdin] - injectable
 *   for testing.
 * @param {NodeJS.WriteStream} [options.stderr=process.stderr] -
 *   injectable for testing.
 * @param {(code: number) => never} [options.exit=process.exit] -
 *   injectable for testing.
 */
export function requireTTYOrFlags(options) {
  const {
    requirements,
    stdin = process.stdin,
    stderr = process.stderr,
    exit = /** @type {(code: number) => never} */ (process.exit.bind(process)),
  } = options;

  if (stdin.isTTY) return;

  const missing = requirements.filter((r) => !r.satisfied);
  if (missing.length === 0) return;

  // Format: one line per missing prompt with the flag that would
  // unblock it, so the operator can copy-paste a working invocation.
  const lines = [
    '',
    `${c.error('✗')} This command needs an interactive terminal, or these flags to skip prompts:`,
    '',
    ...missing.map((m) => `    -${m.flag.padEnd(10)}  ${m.description}`),
    '',
    'Run again with -h for the full flag reference.',
    '',
  ];
  stderr.write(`${lines.join('\n')}\n`);
  exit(1);
}

/**
 * Guard a prompt argv cannot pre-empt, which requireTTYOrFlags cannot see:
 * `getApiToken` prompts only after a live API call rejects the token. Off a
 * TTY, clack's prompt never resolves on EOF stdin, the loop drains and node
 * exits 0 mid-deploy, so this throws instead, through the caller's normal
 * error path. Why: docs/history.md, "A prompt with no terminal fails loudly".
 *
 * @param {object} options
 * @param {string} options.what - what the prompt would ask for, as a noun
 *   phrase ("the Vultr API key").
 * @param {string} options.envVar - the env var that pre-empts this prompt;
 *   named in the error so the operator can fix the run in one step.
 * @param {{isTTY?: boolean}} [options.stdin=process.stdin] - injectable for
 *   testing (mirrors requireTTYOrFlags above).
 * @returns {void}
 */
export function assertInteractiveStdin(options) {
  const { what, envVar, stdin = process.stdin } = options;
  if (stdin.isTTY) return;
  throw new Error(
    `Cannot prompt for ${what}: stdin is not a TTY (non-interactive run), ` +
      `so the prompt could never be answered. Set ${envVar} to a valid value ` +
      'before re-running, or run this command in an interactive terminal.',
  );
}
