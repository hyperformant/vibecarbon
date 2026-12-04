/**
 * A recording stand-in for the Pulumi Automation API, for unit tests that run
 * the real iac layer with no CLI:
 *
 *   vi.mock('@pulumi/pulumi/automation/index.js', async () =>
 *     (await import('../../_shared/fake-pulumi-workspace.js')).fakeAutomationModule(),
 *   );
 *
 * Every stack exists (createStack throws). `fakePulumi.calls` records
 * `select:<stack>`, each verb, `removeStack:<stack>:<options JSON>` and
 * `importStack`; `workspaceEnvs` and `imports` (the deployment and the file's
 * and directory's modes) keep the rest. `behaviour` makes a verb fail or answer
 * differently. `trackRemovals()` makes a removed stack answer `no stack named`;
 * reset() clears the records but keeps tracking on. Each workspace gets a real
 * directory, under `workDirRoot` when a test sets one.
 */

import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTempDir } from './temp-dir.js';

export type StackVerb =
  | 'refresh'
  | 'exportStack'
  | 'importStack'
  | 'destroy'
  | 'outputs'
  | 'up'
  | 'cancel'
  | 'removeStack';

/** The fake workspace's pulumi binary: absent, so nothing can run it. */
export const FAKE_PULUMI_COMMAND = '/nonexistent/fake-pulumi';

let defaultWorkDirRoot: string | null = null;

/**
 * The working directory of a fake workspace for `stackName`: under
 * `fakePulumi.workDirRoot` when a test sets one, otherwise under one temp dir
 * per test file.
 */
export const fakeWorkDir = (stackName: string) => {
  defaultWorkDirRoot ??= createTempDir('fake-pulumi-workdirs-');
  return join(fakePulumi.workDirRoot ?? defaultWorkDirRoot, stackName);
};

/** One `stack import`, as the fake workspace's pulumi saw it. */
export interface FakeImport {
  stack: string;
  deployment: unknown;
  /** The file's and its directory's permission bits while the import ran. */
  fileMode: number;
  dirMode: number;
  file: string;
}

export const fakePulumi = {
  calls: [] as string[],
  workspaceEnvs: [] as Record<string, string | undefined>[],
  imports: [] as FakeImport[],
  /** Stacks removed while trackRemovals() is on; null when it is off. */
  removed: null as Set<string> | null,
  /** Where workspace directories go; null for a temp dir of this test file's. */
  workDirRoot: null as string | null,
  /**
   * Per-verb override; throw from it to make the verb fail. It gets the stack
   * name and the verb's own arguments (refresh's options, say).
   */
  behaviour: {} as Partial<Record<StackVerb, (stackName: string, ...args: unknown[]) => unknown>>,
  reset() {
    this.calls.length = 0;
    this.workspaceEnvs.length = 0;
    this.imports.length = 0;
    this.behaviour = {};
    this.removed?.clear();
    this.workDirRoot = null;
  },
  trackRemovals() {
    this.removed = new Set();
  },
  /** Every verb that reads the state throws `make()`, the way a refused passphrase does. */
  refuseReads(make: () => Error) {
    for (const verb of ['refresh', 'exportStack', 'destroy', 'outputs', 'up'] as const) {
      this.behaviour[verb] = () => {
        throw make();
      };
    }
  },
};

const DEFAULTS: Record<StackVerb, () => unknown> = {
  refresh: () => undefined,
  exportStack: () => ({ deployment: { resources: [] } }),
  importStack: () => undefined,
  destroy: () => ({ summary: { result: 'succeeded', resourceChanges: { delete: 1 } } }),
  outputs: () => ({}),
  up: () => ({ outputs: {}, summary: { result: 'succeeded' } }),
  cancel: () => undefined,
  removeStack: () => undefined,
};

function fakeStack(name: string, envVars: Record<string, string | undefined>) {
  const workDir = fakeWorkDir(name);
  mkdirSync(workDir, { recursive: true });
  const op =
    (verb: StackVerb) =>
    async (...args: unknown[]) => {
      fakePulumi.calls.push(
        verb === 'removeStack' ? `${verb}:${args[0]}:${JSON.stringify(args[1])}` : verb,
      );
      const answer = (fakePulumi.behaviour[verb] ?? DEFAULTS[verb])(name, ...args);
      if (verb === 'removeStack') fakePulumi.removed?.add(String(args[0]));
      return answer;
    };
  const importStack = op('importStack');
  /** The SDK's PulumiCommand.run, for `stack import --file <f> --stack <name>` only. */
  const run = async (args: string[]) => {
    if (args[0] !== 'stack' || args[1] !== 'import') {
      throw new Error(`the fake pulumi runs only \`stack import\`, not: ${args.join(' ')}`);
    }
    const file = args[args.indexOf('--file') + 1];
    const deployment = JSON.parse(readFileSync(file, 'utf8'));
    fakePulumi.imports.push({
      stack: args[args.indexOf('--stack') + 1],
      deployment,
      fileMode: statSync(file).mode & 0o777,
      dirMode: statSync(dirname(file)).mode & 0o777,
      file,
    });
    await importStack(deployment);
    return { stdout: '', stderr: '', code: 0 };
  };
  return {
    name,
    refresh: op('refresh'),
    exportStack: op('exportStack'),
    destroy: op('destroy'),
    outputs: op('outputs'),
    up: op('up'),
    cancel: op('cancel'),
    workspace: {
      removeStack: op('removeStack'),
      pulumiCommand: { command: FAKE_PULUMI_COMMAND, run },
      workDir,
      envVars,
    },
  };
}

/** The module object for `vi.mock('@pulumi/pulumi/automation/index.js', ...)`. */
export function fakeAutomationModule() {
  return {
    LocalWorkspace: {
      selectStack: async (
        args: { stackName: string },
        ws: { envVars?: Record<string, string | undefined> },
      ) => {
        fakePulumi.calls.push(`select:${args.stackName}`);
        fakePulumi.workspaceEnvs.push(ws?.envVars ?? {});
        if (fakePulumi.removed?.has(args.stackName)) {
          throw new Error(`error: no stack named '${args.stackName}' found`);
        }
        return fakeStack(args.stackName, ws?.envVars ?? {});
      },
      createStack: async () => {
        throw new Error('createStack must not be called: these callers never create a stack');
      },
      create: async () => ({ listStacks: async () => [], whoAmI: async () => 'me' }),
    },
  };
}
