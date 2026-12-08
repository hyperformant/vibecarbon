#!/usr/bin/env node

/**
 * Carbon8 CLI
 *
 * A unified CLI for creating and managing Carbon8 applications.
 *
 * Usage:
 *   carbon8 create [app-name]      # Create new project
 *   carbon8 deploy                 # Deploy to cloud
 *   carbon8 destroy                # Tear down environment
 *   carbon8 -h                     # Show help
 */

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { COMMANDS, loadAllSpecs } from './lib/cli/command-registry.js';
import { exitCancelled, installUnsettledExitGuard } from './lib/cli/exit-guard.js';
import { formatExamples, renderCommandList } from './lib/cli/help.js';
import { enterJsonMode, wantsJson, writeJson } from './lib/cli/json-mode.js';
import { c, link } from './lib/colors.js';
import { dbImageOverrideProblem, setDbImageWarningSink } from './lib/images.js';
import { applyNetworkDefaults } from './lib/net-defaults.js';
import { closeOpeningConnections } from './lib/opening-connections.js';
import { perfEnabled, perfTimer } from './lib/perf.js';
import { bootstrapOperatorEnv } from './lib/project.js';
import { compareVersions, floorFor, parseVersion } from './lib/runtime-floors.js';
import { syncProjectState } from './lib/state-copy.js';
import { recordCommandStart, reportCrash, settlePendingTelemetry } from './lib/telemetry/index.js';
import { printUpdateNotice, refreshUpdateCache } from './lib/telemetry/update-check.js';
import { VERSION } from './lib/version.js';

applyNetworkDefaults();

// Hard-disable any ssh-askpass / interactive password fallback for every
// child ssh/scp this process spawns. Belt to BatchMode=yes's suspenders:
// individual ssh callsites already pass `-o BatchMode=yes`, but a single
// missed callsite causes ssh to spawn a graphical password dialog that
// hangs the deploy until the operator-run timeout fires (multiple-hour
// recurring footgun observed since project inception — manifested as
// "k3s did not become ready" / "Canceled" timeouts that masked the
// actual cause). With these env vars set process-wide, no ssh under us
// can EVER prompt regardless of what flags it inherits:
//   - SSH_ASKPASS_REQUIRE=never (OpenSSH 8.4+) — refuse askpass entirely.
//   - DISPLAY unset — older sshd/ssh fall back to /bin/false instead of X.
//   - SSH_ASKPASS=/bin/false — if anything still tries, it exits cleanly.
process.env.SSH_ASKPASS_REQUIRE = 'never';
process.env.SSH_ASKPASS = '/bin/false';
delete process.env.DISPLAY;

/**
 * Guard against unsupported platforms. Native Windows is not supported —
 * users should run carbon8 inside WSL2, which provides a full Linux
 * environment including Docker, SSH, and rsync.
 *
 * @param {NodeJS.Platform} platform - Defaults to process.platform; injectable for testing
 */
export function checkPlatform(platform = process.platform) {
  if (platform === 'win32') {
    console.error('Windows native is not supported. Please run carbon8 inside WSL2.');
    console.error(
      `See: ${link('https://learn.microsoft.com/en-us/windows/wsl/install', undefined, { stream: process.stderr })}`,
    );
    process.exit(1);
  }
}

/**
 * A malformed CARBON8_DB_IMAGE stops the CLI before any command runs, with
 * one line saying what is wrong and how to fix it, instead of a throw from
 * deep inside create/upgrade/deploy. A good one routes the resolver's
 * "using dev db image" warning through the clack logger. All of it goes to
 * stderr: it is a diagnostic, and stdout belongs to the command (a `status`
 * or `-dry` run piped into a file must not carry it). main() calls this
 * after top-level `-h`/`-v` and skips it for a command's own `-h`/`-v`, so
 * help and version always print.
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function checkDbImageOverride(env = process.env) {
  const toStderr = { output: process.stderr };
  setDbImageWarningSink((msg) => p.log.warn(msg, toStderr));
  const problem = dbImageOverrideProblem(env);
  if (!problem) return;
  p.log.error(problem, toStderr);
  p.log.info('fix the ref, or unset CARBON8_DB_IMAGE to use the release db image', toStderr);
  process.exit(1);
}

/**
 * Whether a command's own flags ask for its help or version (`-h` / `-v`).
 * Only the command's flags count: everything after `--` belongs to whatever
 * the command passes it to (`carbon8 shell -- psql -v ON_ERROR_STOP=1`).
 *
 * @param {string[]} args - the command's arguments (after the command name)
 * @returns {boolean}
 */
export function asksHelpOrVersion(args) {
  const end = args.indexOf('--');
  const own = end === -1 ? args : args.slice(0, end);
  return own.includes('-h') || own.includes('-v');
}

/**
 * Guard against Node versions below the engines floor. `engines.node` only
 * produces an npm *warning* on install, so without this a user on Node 20/22
 * gets a working `create` and then a cryptic crash (undici throws on import)
 * at the first deploy/provider command. Fail fast with a clear message instead.
 *
 * @param {string} current - defaults to process.versions.node; injectable for testing
 * @param {string|null} floor - defaults to the node row of the floors table
 */
export function checkNodeVersion(
  current = process.versions.node,
  floor = floorFor('node', 'laptop')?.min ?? null,
) {
  if (!floor) return;
  const cur = parseVersion(current);
  if (!cur) return;
  if (compareVersions(cur, floor) < 0) {
    console.error(`carbon8 requires Node.js ${floor} or newer; you are running ${current}.`);
    console.error(
      `Upgrade Node (e.g. \`nvm install 24 && nvm use 24\`) or see ${link('https://nodejs.org', undefined, { stream: process.stderr })}.`,
    );
    process.exit(1);
  }
}

// Ensure Ctrl+C always exits immediately. Without this, SIGINT during execSync
// is caught by retry loops and the process becomes unresponsive.
process.on('SIGINT', () => process.exit(130));

// All registered subcommands — tested in tests/unit/cli/routing.test.ts
export const KNOWN_COMMANDS = [
  'create',
  'next',
  'add',
  'remove',
  'up',
  'down',
  'reset',
  'deploy',
  'destroy',
  'status',
  'backup',
  'restore',
  'failover',
  'scale',
  'update',
  'upgrade',
  'configure',
  'shell',
  'diagnose',
  'console',
  'access',
  'telemetry',
];

/**
 * Whether a run of `command` may be reported to telemetry: a command the CLI
 * has, other than `telemetry` itself (opting out must not phone home).
 * @param {string | undefined} command
 */
export function reportsTelemetry(command) {
  return command !== 'telemetry' && KNOWN_COMMANDS.includes(command);
}

const GLOBAL_EXAMPLES = [
  { description: 'Not sure what to do next?', commands: ['carbon8 ?'] },
  { description: 'Create a new project', commands: ['carbon8 create my-app', 'cd my-app'] },
  { description: 'Local development', commands: ['carbon8 up'] },
  { description: 'Add features', commands: ['carbon8 add observability'] },
  { description: 'Wire up external services', commands: ['carbon8 configure'] },
  { description: 'Deploy to production', commands: ['carbon8 deploy prod'] },
  {
    description: 'Backup and restore',
    commands: ['carbon8 backup prod -l', 'carbon8 restore prod'],
  },
];

async function showHelp() {
  const rows = (await loadAllSpecs()).map(({ entry, spec }) => ({
    ...entry,
    summary: spec.summary,
  }));
  console.log(`
${c.bold('Carbon8 CLI')} ${c.dim(`v${VERSION}`)}

${c.bold('USAGE')}
  ${c.info('carbon8')} <command> [flags]

${renderCommandList(rows)}

${c.bold('GLOBAL FLAGS')}
  ${c.dim('-h')}    Show help for a command
  ${c.dim('-v')}    Show version number

  ${c.dim('Carbon8 uses single-dash flags only; --version is the one exception.')}
  ${c.dim('Run any command with -h to see its specific flags.')}

${c.bold('EXAMPLES')}
${formatExamples(GLOBAL_EXAMPLES).join('\n')}
${c.bold('DOCUMENTATION')}
  ${link('https://github.com/hyperformant/carbon8')}
`);
}

/** The conflict question of the state copy, asked in the terminal. */
async function askWhichStateCopy(question) {
  const answer = await p.select(question);
  if (p.isCancel(answer)) exitCancelled();
  return answer;
}

function showVersion() {
  console.log(`carbon8 v${VERSION}`);
}

async function main() {
  checkPlatform();
  checkNodeVersion();

  // Fold operator-secret provider credentials (Hetzner/DO/Cloudflare tokens,
  // S3/Spaces keys) from this project's .env.local into process.env, so
  // every existing env-first credential resolution site picks them up
  // unchanged. Allowlist-only, real env wins — see bootstrapOperatorEnv()
  // in lib/project.js. Outside a project (e.g. `create`, or no .env.local
  // yet) this is a silent no-op. Must run before command dispatch.
  bootstrapOperatorEnv();

  const args = process.argv.slice(2);

  // Handle no arguments
  if (args.length === 0) {
    await showHelp();
    process.exit(0);
  }

  // `?` is a shell glob in zsh and sometimes bash, so both spellings are one
  // command. Normalized here rather than as a second `case`: the docs census
  // (tests/unit/docs/cli-docs-census.test.ts) pairs every `case '<name>':`
  // with a `## <name>` docs section and only sees `[a-z-]+`, so there must
  // never be a `case '?'`.
  const command = args[0] === '?' ? 'next' : args[0];

  // Top-level help / version. Flags are single-dash, so `--help` falls through
  // to the unknown-command branch. `--version` is the one exception: it is the
  // spelling people and tools try first to ask any CLI what it is.
  if (command === '-h') {
    await showHelp();
    process.exit(0);
  }

  if (command === '-v' || command === '--version') {
    showVersion();
    process.exit(0);
  }

  // After help/version: a bad CARBON8_DB_IMAGE must never hide them, at
  // the top level or for one command (`carbon8 up -h`).
  const subcommandArgs = args.slice(1);
  if (!asksHelpOrVersion(subcommandArgs)) checkDbImageOverride();

  // Route to subcommands. Every command's total wall-clock is logged as
  // `[perf] cli.<command>.total <ms>ms` when CARBON8_PERF=1 is set: the
  // e2e runner forces it on so we always have total + sub-step
  // breakdowns per CLI invocation.

  // JSON mode, decided once here for every command: from now on stdout is
  // reserved for the JSON document (written via writeJson), and clack output,
  // spinners, banners, warnings and stray console.log go to stderr. See
  // lib/cli/json-mode.js.
  const entry = COMMANDS.find((e) => e.name === command || e.aliases?.includes(command));
  const json =
    !!entry &&
    subcommandArgs.includes('-json') &&
    wantsJson(await entry.loadSpec(), subcommandArgs);
  if (json) enterJsonMode();

  // The project's state has a copy in its state bucket once a deploy made one
  // (lib/state-copy.js). A command that works on deployed environments reads
  // it before it runs: another machine's deploy, or a journal that says a
  // failover is half done, must be on this machine first. A project that
  // never deployed has no copy, and this returns without a network call.
  // A refusal stops the command here: it must not run on no record at all.
  const syncsState = !!entry?.syncsState && !asksHelpOrVersion(subcommandArgs);
  if (syncsState) {
    try {
      await syncProjectState(process.cwd(), {
        when: 'start',
        // Which copy to keep when both changed is asked only of a person.
        prompt: process.stdin.isTTY && !json ? askWhichStateCopy : undefined,
      });
    } catch (error) {
      p.log.error(error.message, { output: process.stderr });
      if (json) writeJson({ error: error.message });
      process.exit(1);
    }
  }

  const commandTimer = perfTimer(`cli.${command}.total`);

  // Anonymous usage event + async update-check refresh. Both are
  // fire-and-forget, throw-proof, and disabled in CI. See
  // src/lib/telemetry/ and https://carbon8.dev/docs/telemetry
  // Only a known command is reported: the first word of anything else is
  // whatever the user typed, and that page promises no arguments are sent.
  if (reportsTelemetry(command)) recordCommandStart(command);
  refreshUpdateCache();

  try {
    switch (command) {
      case 'create': {
        // Dynamically import and run the create command
        const createModule = await import('./create.js');
        await createModule.run(subcommandArgs);
        break;
      }

      case 'next': {
        const nextModule = await import('./next.js');
        await nextModule.run(subcommandArgs);
        break;
      }

      case 'add': {
        // Dynamically import and run the add command
        const addModule = await import('./add.js');
        await addModule.run(subcommandArgs);
        break;
      }

      case 'remove': {
        // Dynamically import and run the remove command
        const removeModule = await import('./remove.js');
        await removeModule.run(subcommandArgs);
        break;
      }

      case 'up': {
        const upModule = await import('./up.js');
        await upModule.run(subcommandArgs);
        break;
      }

      case 'down': {
        const downModule = await import('./down.js');
        await downModule.run(subcommandArgs);
        break;
      }

      case 'reset': {
        const resetModule = await import('./reset.js');
        await resetModule.run(subcommandArgs);
        break;
      }

      case 'deploy': {
        // Dynamically import and run the deploy command
        const deployModule = await import('./deploy.js');
        await deployModule.run(subcommandArgs);
        break;
      }

      case 'destroy': {
        // Dynamically import and run the destroy command
        const destroyModule = await import('./destroy.js');
        await destroyModule.run(subcommandArgs);
        break;
      }

      case 'status': {
        const statusModule = await import('./status.js');
        await statusModule.run(subcommandArgs);
        break;
      }

      case 'backup': {
        const backupModule = await import('./backup.js');
        await backupModule.run(subcommandArgs);
        break;
      }

      case 'restore': {
        const restoreModule = await import('./restore.js');
        await restoreModule.run(subcommandArgs);
        break;
      }

      case 'failover': {
        const failoverModule = await import('./failover.js');
        await failoverModule.run(subcommandArgs);
        break;
      }

      case 'scale': {
        const scaleModule = await import('./scale.js');
        await scaleModule.run(subcommandArgs);
        break;
      }

      case 'update': {
        const updateModule = await import('./update.js');
        await updateModule.run(subcommandArgs);
        break;
      }

      case 'upgrade': {
        const upgradeModule = await import('./upgrade.js');
        await upgradeModule.run(subcommandArgs);
        break;
      }

      case 'configure': {
        const configureModule = await import('./configure.js');
        await configureModule.run(subcommandArgs);
        break;
      }

      case 'shell': {
        const shellModule = await import('./shell.js');
        await shellModule.run(subcommandArgs);
        break;
      }

      case 'diagnose': {
        const diagnoseModule = await import('./diagnose.js');
        await diagnoseModule.run(subcommandArgs);
        break;
      }

      case 'console': {
        const consoleModule = await import('./console.js');
        await consoleModule.run(subcommandArgs);
        break;
      }

      case 'access': {
        const accessModule = await import('./access.js');
        await accessModule.run(subcommandArgs);
        break;
      }

      case 'telemetry': {
        const telemetryModule = await import('./telemetry.js');
        await telemetryModule.run(subcommandArgs);
        break;
      }

      default: {
        console.error(c.error(`Unknown command: ${command}`));
        // A bare `?` that matched a one-character file name in the cwd
        // arrives here as that file name, which reads as a baffling error.
        if (command.length === 1 && existsSync(join(process.cwd(), command))) {
          console.log(
            "Your shell may have expanded ? to a file name. Quote it (carbon8 '?') or run carbon8 next instead",
          );
        }
        console.log(`\nRun ${c.info('carbon8 -h')} for usage information.`);
        process.exit(1);
      }
    }
  } catch (error) {
    if (reportsTelemetry(command)) await reportCrash(command, error);
    throw error; // preserve today's failure behavior exactly
  } finally {
    // First, so a command that threw still leaves its changes in the bucket.
    // A command that ends with process.exit skips this; its changes reach the
    // bucket with this machine's next command. A failed send warns, and the
    // next command sends: it never replaces the command's own error or exit code.
    if (syncsState) {
      try {
        await syncProjectState(process.cwd(), { when: 'end' });
      } catch (error) {
        p.log.warn(`could not send this run's changes to the state bucket: ${error.message}`, {
          output: process.stderr,
        });
      }
    }
    // Fallback for commands that never draw a banner (console, diagnose,
    // shell, telemetry). Banner commands already printed it under the logo;
    // the once-guard makes this a no-op for them.
    printUpdateNotice({ leadingBlank: true });
    await settlePendingTelemetry();
    // A request that timed out while connecting must not hold the exit either.
    closeOpeningConnections();
    commandTimer.end();
    // After the total, so it never counts toward it: read back the first-boot
    // timing of any node this command provisioned (CARBON8_PERF only, one
    // bounded budget, never throws; a no-op when nothing was queued).
    if (perfEnabled()) {
      const { flushBootTiming } = await import('./lib/deploy/boot-timing.js');
      await flushBootTiming();
    }
  }
}

// Only run when executed directly (not when imported by tests).
// realpathSync resolves symlinks on both sides so `carbon8` works
// even though process.argv[1] points to the bin symlink, not cli.js itself.
const isEntryPoint = (() => {
  try {
    return (
      process.argv[1] &&
      realpathSync(new URL(import.meta.url).pathname) === realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  // Armed before main() so a command that stalls on an unanswerable prompt
  // (or any other never-settling await) can't drain the event loop into a
  // silent exit 0 — see lib/cli/exit-guard.js for the v1/vultr RCA.
  const command = installUnsettledExitGuard();
  main().then(command.done, (error) => {
    command.done();
    console.error(c.error('Error:'), error.message);
    // An error that names its own next step (a stalled resize's, from a
    // deploy: lib/iac/resize-stall.js) says it last, its command on the
    // last line.
    if (typeof error?.hint === 'string') console.error(error.hint);
    process.exit(1);
  });
}
