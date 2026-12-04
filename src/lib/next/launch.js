/**
 * Run a `vibecarbon` step from the `?` guide (e.g. `['up']`) as a child that
 * inherits the terminal. A pure library: src/next.js decides what to show.
 *
 * While the child runs, launchCli parks every SIGINT/SIGTERM listener (the
 * immediate exits in cli.js and command.js would orphan the child mid
 * shutdown) and restores them in order, once, when it closes or fails to
 * spawn. Install ours first, then remove each saved one with `removeListener`,
 * then spawn, so no moment is without a SIGINT listener; hence `child?.kill`.
 * Ctrl+C already reaches the child's process group; SIGTERM is forwarded.
 * Either arms an unref'd `graceMs` SIGKILL timer, cleared when the child closes.
 * `proc` is injectable: a fake EventEmitter with `execPath` serves tests.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Absolute path of src/cli.js, resolved relative to this module so it works
 * both from source and from an installed package.
 * @returns {string}
 */
export function cliEntryPath() {
  return fileURLToPath(new URL('../../cli.js', import.meta.url));
}

/**
 * Run `vibecarbon <argv...>` as a child that inherits the terminal, exactly
 * as if the user had typed it. Resolves when the child closes.
 *
 * @param {string[]} argv
 * @param {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   spawn?: typeof nodeSpawn,
 *   proc?: NodeJS.Process,
 *   graceMs?: number,
 * }} [options]
 * @returns {Promise<{ code: number|null, signal: string|null }>}
 */
export function launchCli(
  argv,
  {
    cwd = process.cwd(),
    env = process.env,
    spawn = nodeSpawn,
    proc = process,
    graceMs = 10_000,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const savedSigint = proc.listeners('SIGINT');
    const savedSigterm = proc.listeners('SIGTERM');

    /** @type {import('node:child_process').ChildProcess|undefined} */
    let child;

    let graceTimer = null;
    const armGrace = () => {
      if (graceTimer) return;
      graceTimer = setTimeout(() => child?.kill('SIGKILL'), graceMs);
      graceTimer.unref();
    };

    const onSigint = () => {
      // The tty already delivered Ctrl+C to the whole foreground group, so
      // the child has it too; just bound how long we wait for it.
      armGrace();
    };
    const onSigterm = () => {
      // SIGTERM reaches only this process, so forward it explicitly.
      child?.kill('SIGTERM');
      armGrace();
    };

    // Ours go on before the inherited ones come off, so there is never an
    // instant without a SIGINT listener. Then park the saved listeners one
    // by one, leaving ours in place.
    proc.on('SIGINT', onSigint);
    proc.on('SIGTERM', onSigterm);
    for (const listener of savedSigint) proc.removeListener('SIGINT', listener);
    for (const listener of savedSigterm) proc.removeListener('SIGTERM', listener);

    let restored = false;
    const restore = () => {
      // `error` is followed by `close`, so this can be called twice; the
      // second call must not duplicate the saved listeners.
      if (restored) return;
      restored = true;
      if (graceTimer) clearTimeout(graceTimer);
      proc.removeListener('SIGINT', onSigint);
      proc.removeListener('SIGTERM', onSigterm);
      for (const listener of savedSigint) proc.on('SIGINT', listener);
      for (const listener of savedSigterm) proc.on('SIGTERM', listener);
    };

    child = spawn(proc.execPath, [cliEntryPath(), ...argv], { cwd, env, stdio: 'inherit' });

    child.on('close', (code, signal) => {
      restore();
      resolve({ code, signal });
    });

    child.on('error', (err) => {
      restore();
      reject(err);
    });
  });
}
