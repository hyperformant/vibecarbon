/**
 * Command registry: the one list of vibecarbon commands, in display order.
 *
 * Top-level help and generated docs render from this list plus each
 * command's exported `SPEC` (summary + flags). The registry carries only what
 * a SPEC can't: the display category and the argument hint shown after the
 * name. Loaders use dynamic `import()`: a normal command loads only its own
 * module, while top-level `-h` imports every command (about 0.2s).
 */

/** @typedef {import('./parse-flags.js').CommandSpec} CommandSpec */

/**
 * @typedef {object} CommandEntry
 * @property {string} name
 * @property {string[]} [aliases]
 * @property {'dev' | 'deploy' | 'debug'} category
 * @property {string} usage - argument hint shown after the name ('' when none)
 * @property {boolean} syncsState - whether the command works on deployed
 *   environments, so cli.js reads the project's state copy from its state
 *   bucket before it runs and sends its changes after (lib/state-copy.js).
 *   False for the local dev loop, which writes no state and must work offline.
 * @property {() => Promise<CommandSpec & { summary?: string }>} loadSpec
 */

/** @type {CommandEntry[]} */
export const COMMANDS = [
  // Dev
  {
    name: 'next',
    syncsState: true,
    aliases: ['?'],
    category: 'dev',
    usage: '',
    loadSpec: async () => (await import('../../next.js')).SPEC,
  },
  {
    name: 'create',
    syncsState: false,
    category: 'dev',
    usage: '<project-name>',
    loadSpec: async () => (await import('../../create.js')).SPEC,
  },
  {
    name: 'up',
    syncsState: false,
    category: 'dev',
    usage: '',
    loadSpec: async () => (await import('../../up.js')).SPEC,
  },
  {
    name: 'down',
    syncsState: false,
    category: 'dev',
    usage: '',
    loadSpec: async () => (await import('../../down.js')).SPEC,
  },
  {
    name: 'status',
    syncsState: true,
    category: 'dev',
    usage: '[env]',
    loadSpec: async () => (await import('../../status.js')).SPEC,
  },
  {
    name: 'reset',
    syncsState: false,
    category: 'dev',
    usage: '',
    loadSpec: async () => (await import('../../reset.js')).SPEC,
  },
  {
    name: 'add',
    syncsState: false,
    category: 'dev',
    usage: '[feature]',
    loadSpec: async () => (await import('../../add.js')).buildSpec(),
  },
  {
    name: 'remove',
    syncsState: false,
    category: 'dev',
    usage: '[feature]',
    loadSpec: async () => (await import('../../remove.js')).SPEC,
  },
  {
    name: 'configure',
    syncsState: true,
    category: 'dev',
    usage: '',
    loadSpec: async () => (await import('../../configure.js')).SPEC,
  },
  {
    name: 'upgrade',
    syncsState: false,
    category: 'dev',
    usage: '',
    loadSpec: async () => (await import('../../upgrade.js')).SPEC,
  },
  {
    name: 'telemetry',
    syncsState: false,
    category: 'dev',
    usage: '[on|off]',
    loadSpec: async () => (await import('../../telemetry.js')).SPEC,
  },
  // Deploy
  {
    name: 'deploy',
    syncsState: true,
    category: 'deploy',
    usage: '[env]',
    loadSpec: async () => (await import('../../deploy.js')).SPEC,
  },
  {
    name: 'destroy',
    syncsState: true,
    category: 'deploy',
    usage: '[env]',
    loadSpec: async () => (await import('../../destroy.js')).SPEC,
  },
  {
    name: 'backup',
    syncsState: true,
    category: 'deploy',
    usage: '[env]',
    loadSpec: async () => (await import('../../backup.js')).SPEC,
  },
  {
    name: 'restore',
    syncsState: true,
    category: 'deploy',
    usage: '[env]',
    loadSpec: async () => (await import('../../restore.js')).SPEC,
  },
  {
    name: 'failover',
    syncsState: true,
    category: 'deploy',
    usage: '[env]',
    loadSpec: async () => (await import('../../failover.js')).SPEC,
  },
  {
    name: 'scale',
    syncsState: true,
    category: 'deploy',
    usage: '[env]',
    loadSpec: async () => (await import('../../scale.js')).SPEC,
  },
  {
    name: 'update',
    syncsState: true,
    category: 'deploy',
    usage: '[env]',
    loadSpec: async () => (await import('../../update.js')).SPEC,
  },
  // Debug
  {
    name: 'shell',
    syncsState: true,
    category: 'debug',
    usage: '[env]',
    loadSpec: async () => (await import('../../shell.js')).SPEC,
  },
  {
    name: 'diagnose',
    syncsState: true,
    category: 'debug',
    usage: '[env]',
    loadSpec: async () => (await import('../../diagnose.js')).SPEC,
  },
  {
    name: 'console',
    syncsState: true,
    category: 'debug',
    usage: '<node>',
    loadSpec: async () => (await import('../../console.js')).SPEC,
  },
  {
    name: 'access',
    syncsState: true,
    category: 'debug',
    usage: '[subcommand]',
    loadSpec: async () => (await import('../../access.js')).SPEC,
  },
];

/**
 * Load every command's SPEC, in registry order.
 * @returns {Promise<Array<{ entry: CommandEntry, spec: CommandSpec & { summary?: string } }>>}
 */
export async function loadAllSpecs() {
  return Promise.all(COMMANDS.map(async (entry) => ({ entry, spec: await entry.loadSpec() })));
}
