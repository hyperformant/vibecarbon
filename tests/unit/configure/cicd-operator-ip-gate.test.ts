/**
 * `configure cicd <k8s env>` reaches the k8s API from this machine, so it
 * lets the operator's address through the firewall first
 * (requireEnvOperatorIpAccess), before any GitOps step. A gate that stops
 * the command stops it before anything is seeded or handed to Flux, and a
 * run with no terminal is headless (`yes`), as `deploy -y` is.
 *
 * Which clusters it hands over is read from the environment's record
 * (gitopsTargets, through the tier registry: k8s-ha is recorded as
 * `kubernetes` plus `ha.enabled`) and each cluster's own kubeconfig: a k8s-ha
 * environment has one per side, `kubeconfig-<env>-primary` and `-standby`. A
 * side whose kubeconfig is not here is skipped, said once and in the outro;
 * with none here, the command stops naming each path. The gate and the
 * handover cover only the sides handed over.
 *
 * The project's own refusals (a Flux tree with a placeholder, a cluster file
 * still on https) are local, so they come before the gate and before any
 * token is asked for.
 *
 * Every side then goes to one deployK8sGitOps, which checks each cluster,
 * the branch and the image before its first write and locks vibecarbon/deploy
 * before its push (gitops-refusal-writes-nothing.test.ts runs it).
 *
 * Drives the real runConfigureCicd in a temp project: Stage 1's GitHub calls,
 * the gate, the notes and the handover are fakes; gitopsTargets and
 * refuseUnreadyGitopsProject are real.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProjectConfigFile, updateProjectConfig } from '../../../src/lib/config.js';
import { BUILD_WORKFLOW } from '../../../src/lib/deploy/k8s/gitops-deploy.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const m = vi.hoisted(() => ({
  order: [] as string[],
  projectConfig: {} as Record<string, unknown>,
  gate: vi.fn(),
  deploy: vi.fn(),
  note: vi.fn(),
  seed: vi.fn(),
  log: {
    info: vi.fn(),
    step: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  outro: vi.fn(),
  /** Every prompt: none is expected, so one that runs fails the test. */
  prompt: vi.fn(() => {
    throw new Error('unexpected prompt');
  }),
}));

vi.mock('@clack/prompts', async (orig) => ({
  ...(await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: [],
    spinner: true,
    fns: ['intro', 'note'],
  }),
  log: m.log,
  outro: m.outro,
  text: m.prompt,
  password: m.prompt,
  confirm: m.prompt,
  select: m.prompt,
}));
vi.mock('../../../src/lib/cli/intro.js', () => ({ introCommand: () => {} }));
vi.mock('../../../src/lib/project-guard.js', () => ({
  assertInProjectDir: () => m.projectConfig,
}));
vi.mock('../../../src/lib/deploy/preflight.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  assertScaffoldSupportsRoleFile: () => {},
}));
// Stage 1: gh is there and signed in, and the repo is acme/proj.
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  checkDependency: () => true,
  runCommand: () => '',
}));
vi.mock('../../../src/lib/ci-setup.js', () => ({
  // Stage 1 is faked, so only .vibecarbon.json is read before it (cicd-uncommitted.test.ts drives the line).
  CICD_WRITTEN_FILES: [],
  detectGitHubUsername: () => 'acme',
  getGitHubRepo: () => ({ owner: 'acme', name: 'proj' }),
  installWorkflowFile: () => false,
  updateImageReferences: () => {},
}));
// The end-of-run note reads git; these runs end inside a faked Stage 2, so
// it has nothing to say (cicd-uncommitted.test.ts drives the line).
vi.mock('../../../src/lib/uncommitted-changes.js', () => ({
  snapshotFiles: () => new Map(),
  uncommittedChanges: () => [],
  uncommittedChangesLine: () => null,
}));
// The repo variables the build workflow bakes into the image: a gh write, so a fake.
vi.mock('../../../src/lib/github-environments.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  seedBuildVars: m.seed,
}));
vi.mock('../../../src/lib/operator-ip-gate.js', () => ({ requireEnvOperatorIpAccess: m.gate }));
vi.mock('../../../src/lib/deploy/k8s/gitops-deploy.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  deployK8sGitOps: m.deploy,
  noteUnreadTokenSecrets: m.note,
  resolveOwnerAndRepo: () => ({ owner: 'acme', name: 'proj' }),
}));

const { runConfigureCicd } = await import('../../../src/configure.js');

const envConfig = {
  status: 'deployed',
  provider: 'hetzner',
  deployMode: 'kubernetes',
  region: 'nbg1',
  domain: 'app.example.test',
};

/** A k8s-ha environment as its deploy records it. */
const haEnvConfig = {
  status: 'deployed',
  provider: 'hetzner',
  deployMode: 'kubernetes',
  region: 'nbg1',
  secondaryRegion: 'fsn1',
  domain: 'app.example.test',
  ha: {
    enabled: true,
    failoverRegion: 'fsn1',
    primary: { stack: 'prod-primary', region: 'nbg1' },
    standby: { stack: 'prod-standby', region: 'fsn1' },
  },
};

class Exit extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

let dir: string;
let cwd: ReturnType<typeof vi.spyOn>;
const ttyWas = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const setTTY = (value: boolean | undefined) =>
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });

/** The project's record for prod, and the kubeconfigs this machine has (by stack). */
function project(prod: Record<string, unknown>, kubeconfigs: string[]) {
  m.projectConfig = { projectName: 'proj', environments: { prod } };
  // Through the writer: a test may record a project twice, and the first run saved state.
  updateProjectConfig(() => structuredClone(m.projectConfig), dir);
  // The build workflow stage 1 installed (mocked here), as this version ships it.
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, BUILD_WORKFLOW), readRepoFile(`carbon/${BUILD_WORKFLOW}`));
  for (const stack of kubeconfigs) {
    writeFileSync(join(dir, '.vibecarbon', `kubeconfig-${stack}`), 'apiVersion: v1\n');
  }
}

/** runConfigureCicd, with a process.exit it asked for as the rejection. */
const run = () => runConfigureCicd('prod');

/** What a log or the outro was handed, without its colour. */
const said = (fn: { mock: { calls: unknown[][] } }) =>
  fn.mock.calls.map((c) => stripVTControlCharacters(String(c[0])));

beforeEach(() => {
  m.order.length = 0;
  vi.clearAllMocks();
  dir = createTempDir('vc-cicd-gate-');
  mkdirSync(join(dir, '.vibecarbon'), { recursive: true });
  project(envConfig, ['prod']);
  cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(code);
  }) as never);
  m.gate.mockImplementation(async () => {
    m.order.push('gate');
  });
  m.seed.mockImplementation(async () => {
    m.order.push('seed');
    return ['VITE_PROJECT_NAME'];
  });
  m.note.mockImplementation(async () => {
    m.order.push('note');
    return [];
  });
  m.deploy.mockImplementation(async ({ sides }: { sides: Array<{ envName: string }> }) => {
    m.order.push('deploy');
    return { committed: true, pushed: true, handed: sides.map((side) => side.envName) };
  });
});

afterEach(() => {
  cwd.mockRestore();
  vi.restoreAllMocks();
  if (ttyWas) Object.defineProperty(process.stdin, 'isTTY', ttyWas);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
});

describe('configure cicd <k8s env> lets the operator in first', () => {
  it('gates the environment before any GitOps step, headless without a terminal', async () => {
    setTTY(undefined);
    await run();
    // One handover for the environment, after the gate and the notes.
    expect(m.order).toEqual(['gate', 'note', 'seed', 'deploy']);
    expect(m.deploy).toHaveBeenCalledTimes(1);
    expect(m.deploy.mock.calls[0][0]).toEqual({
      projectDir: dir,
      environment: 'prod',
      projectName: 'proj',
      githubOwner: 'acme',
      githubRepo: 'proj',
      sides: [
        {
          envName: 'prod',
          kubeconfigPath: expect.stringMatching(/\.vibecarbon\/kubeconfig-prod$/),
          role: 'primary',
        },
      ],
      // The cluster is read for the environment's address before Flux gets it.
      domain: 'app.example.test',
    });
    expect(m.gate).toHaveBeenCalledWith({
      projectConfig: m.projectConfig,
      envName: 'prod',
      envConfig,
      yes: true,
      sides: ['prod'],
    });
    expect(said(m.outro)).toEqual([
      expect.stringContaining(
        'flux now runs vibecarbon/deploy on prod. a push to main deploys once its build is green: ' +
          'the build pins your image there. after you change a secret or the infrastructure, run ' +
          'vibecarbon deploy prod',
      ),
    ]);
  });

  it("seeds the build workflow's VITE_* variables before the handover, so a k8s-only project does not ship empty client config", async () => {
    setTTY(undefined);
    await run();
    // Project-wide values only: the environment's address is no build
    // variable, since every environment runs the one image the build makes.
    expect(m.seed).toHaveBeenCalledWith({ VITE_PROJECT_NAME: 'proj' });
  });

  it('a variable that cannot be set warns and the handover goes on', async () => {
    setTTY(undefined);
    m.seed.mockRejectedValue(new Error('gh: HTTP 403'));
    await run();
    expect(said(m.log.warn).join('\n')).toContain(
      "could not set the repo's VITE_* build variables (gh: HTTP 403)",
    );
    expect(m.deploy).toHaveBeenCalledTimes(1);
  });

  it('in a terminal the gate may ask', async () => {
    setTTY(true);
    await run();
    expect(m.gate.mock.calls[0][0].yes).toBe(false);
  });

  it('a gate that stops the command stops it before anything is seeded or handed to Flux', async () => {
    // The real gate exits 1; a throw stands in for it.
    m.gate.mockRejectedValue(new Error('the firewall check failed'));
    await expect(run()).rejects.toThrow('the firewall check failed');
    expect(m.note).not.toHaveBeenCalled();
    expect(m.deploy).not.toHaveBeenCalled();
  });

  it('a handover that stops prints its words and exits 1, with no crash report and no outro', async () => {
    const words = 'nothing on prod changed: prod is not handed to flux yet.\nno branch yet';
    m.deploy.mockRejectedValue(new Error(words));
    // Exit 1 from here, so the error never reaches cli.js's reportCrash,
    // which would send the domain and the cluster names.
    await expect(run()).rejects.toEqual(new Exit(1));
    expect(said(m.log.error)).toEqual([words]);
    expect(m.outro).not.toHaveBeenCalled();
  });

  it('a bug in the handover still crashes, so it is reported', async () => {
    m.deploy.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'x')"));
    await expect(run()).rejects.toBeInstanceOf(TypeError);
    // One wrapped by a stop is a bug too, and the crash report gets the bug
    // itself: the stop's lines name the stacks, and never reach it.
    const bug = new ReferenceError('x is not defined');
    m.deploy.mockRejectedValue(
      new Error(
        'nothing on prod-primary changed: prod-primary is not handed to flux yet.\nstopped',
        { cause: new Error('the lock on app.example.test stopped', { cause: bug }) },
      ),
    );
    const err = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBe(bug);
    expect(String((err as Error).message)).not.toMatch(/prod-primary|app\.example\.test/);
    // The stop's own words reach the terminal, which is the user's: they say
    // which side flux has. A bare bug is printed once, by the crash.
    expect(said(m.log.error)).toEqual([
      'nothing on prod-primary changed: prod-primary is not handed to flux yet.\nstopped',
    ]);
  });

  it('a bug after the primary was handed over still records it', async () => {
    project(envConfig, ['prod']);
    const stop = Object.assign(
      new Error('flux runs the app on prod.\nstopped', { cause: new TypeError('x is undefined') }),
      { handed: ['prod'] },
    );
    m.deploy.mockRejectedValue(stop);
    await expect(run()).rejects.toBeInstanceOf(TypeError);
    expect(readProjectConfigFile(dir).environments.prod).toMatchObject({ cicd: true });
  });

  it('a record that cannot be written after a finished handover is said, and the run still succeeds', async () => {
    // Flux has every side: a failed note in the project's record is no handover stop.
    m.deploy.mockImplementationOnce(async () => {
      writeFileSync(join(dir, '.vibecarbon.json'), '{ not json\n');
      return { committed: true, pushed: true, handed: ['prod'] };
    });
    await run();
    expect(m.log.error).not.toHaveBeenCalled();
    expect(said(m.log.warn)).toEqual([
      expect.stringMatching(
        /^flux has prod, but vibecarbon could not note in \.vibecarbon\/state\.json that ci\/cd ships the code there \(.*is not valid JSON.*\), so status may still name the last deployed commit\. the next deploy reads the cluster and notes it: vibecarbon deploy prod$/,
      ),
    ]);
    expect(said(m.outro)).toEqual([
      expect.stringContaining('flux now runs vibecarbon/deploy on prod.'),
    ]);
  });
});

describe('configure cicd records that ci/cd ships the code once flux has the side that serves', () => {
  /** prod as .vibecarbon.json now holds it. */
  const recorded = () => readProjectConfigFile(dir).environments.prod;

  it('a handover that finishes: cicd set, and the commit an earlier deploy recorded dropped', async () => {
    project({ ...envConfig, deployedCommit: 'a'.repeat(40), deployedDirty: false }, ['prod']);
    await run();
    expect(recorded()).toMatchObject({ cicd: true });
    expect(recorded()).not.toHaveProperty('deployedCommit');
    expect(recorded()).not.toHaveProperty('deployedDirty');
  });

  it('a stop after the primary was handed over records it; a stop before records nothing', async () => {
    project({ ...haEnvConfig, deployedCommit: 'a'.repeat(40) }, ['prod-primary', 'prod-standby']);
    m.deploy.mockRejectedValueOnce(
      Object.assign(new Error('flux has prod-primary and runs vibecarbon/deploy there.'), {
        handed: ['prod-primary'],
      }),
    );
    await expect(run()).rejects.toEqual(new Exit(1));
    expect(recorded()).toMatchObject({ cicd: true });

    project({ ...haEnvConfig, deployedCommit: 'a'.repeat(40) }, ['prod-primary', 'prod-standby']);
    m.deploy.mockRejectedValueOnce(
      Object.assign(new Error('nothing on prod changed'), { handed: [] }),
    );
    await expect(run()).rejects.toEqual(new Exit(1));
    expect(recorded()).not.toHaveProperty('cicd');
    expect(recorded()).toHaveProperty('deployedCommit');
  });

  it('after a failover only the promoted standby counts: the old primary alone records nothing', async () => {
    const swapped = {
      ...haEnvConfig,
      ha: { ...haEnvConfig.ha, primary: { stack: 'prod-standby' } },
    };
    project(swapped, ['prod-primary']);
    await run();
    expect(recorded()).not.toHaveProperty('cicd');
    project(swapped, ['prod-standby']);
    await run();
    expect(recorded()).toMatchObject({ cicd: true });
  });
});

describe('configure cicd <k8s-ha env> hands over each side whose kubeconfig is here', () => {
  const PRIMARY = /\.vibecarbon\/kubeconfig-prod-primary$/;
  const STANDBY = /\.vibecarbon\/kubeconfig-prod-standby$/;

  it('a k8s-ha record as the deploy writes it finds both kubeconfigs and hands over both sides', async () => {
    // `kubernetes` plus ha.enabled: no deploy records `k8s-ha`.
    expect(haEnvConfig.deployMode).toBe('kubernetes');
    expect(haEnvConfig.ha.enabled).toBe(true);
    project(haEnvConfig, ['prod-primary', 'prod-standby']);
    await run();
    expect(m.order).toEqual(['gate', 'note', 'seed', 'deploy']);
    // One handover, both sides in it: every check covers both before either
    // is written, and both follow the one branch.
    expect(m.deploy).toHaveBeenCalledTimes(1);
    const [handover] = m.deploy.mock.calls[0];
    expect(handover.environment).toBe('prod');
    // Each side with its role, so the handover holds the standby's counts at
    // zero once Flux has applied the branch.
    expect(
      handover.sides.map((s: { envName: string; kubeconfigPath: string; role: string }) => [
        s.envName,
        s.kubeconfigPath,
        s.role,
      ]),
    ).toEqual([
      ['prod-primary', expect.stringMatching(PRIMARY), 'primary'],
      ['prod-standby', expect.stringMatching(STANDBY), 'standby'],
    ]);
    expect(m.gate.mock.calls[0][0]).toMatchObject({
      envName: 'prod',
      sides: ['prod-primary', 'prod-standby'],
    });
    expect(said(m.log.warn)).toEqual([]);
    expect(said(m.log.error)).toEqual([]);
    expect(said(m.outro)).toEqual([
      expect.stringContaining('flux now runs vibecarbon/deploy on prod-primary and prod-standby.'),
    ]);
  });

  it('after a failover the promoted standby is handed over as the primary', async () => {
    project({ ...haEnvConfig, ha: { ...haEnvConfig.ha, primary: { stack: 'prod-standby' } } }, [
      'prod-primary',
      'prod-standby',
    ]);
    await run();
    const [handover] = m.deploy.mock.calls[0];
    expect(
      handover.sides.map((s: { envName: string; role: string }) => [s.envName, s.role]),
    ).toEqual([
      ['prod-primary', 'standby'],
      ['prod-standby', 'primary'],
    ]);
  });

  it("with only the primary's it hands over the primary, and the warning and the outro name the standby as skipped", async () => {
    project(haEnvConfig, ['prod-primary']);
    await run();
    expect(m.deploy).toHaveBeenCalledTimes(1);
    expect(m.deploy.mock.calls[0][0].sides.map((s: { envName: string }) => s.envName)).toEqual([
      'prod-primary',
    ]);
    // The gate, the notes and the handover cover the primary only.
    expect(m.gate.mock.calls[0][0].sides).toEqual(['prod-primary']);
    // Said once, before the gate: which side, why, and how to fetch it.
    expect(said(m.log.warn)).toEqual([
      'skipping prod-standby: its kubeconfig (.vibecarbon/kubeconfig-prod-standby) is not on ' +
        'this machine, so this run cannot reach that cluster. a deploy from here fetches it: ' +
        'vibecarbon deploy prod\nthen hand it over with: vibecarbon configure cicd prod',
    ]);
    const [outro] = said(m.outro);
    expect(outro).toContain('flux now runs vibecarbon/deploy on prod-primary.');
    expect(outro).toContain('prod-standby was skipped');
    expect(outro).not.toMatch(/on [^.]*prod-standby/);
    expect(outro).toMatch(/run vibecarbon deploy prod$/);
  });

  it('with neither it stops, naming both paths, with the command last', async () => {
    project(haEnvConfig, []);
    await expect(run()).rejects.toThrow(new Exit(1));
    const [message] = said(m.log.error);
    expect(message).toContain('.vibecarbon/kubeconfig-prod-primary');
    expect(message).toContain('.vibecarbon/kubeconfig-prod-standby');
    // The record already has the mode, so the command has no -mode flag.
    expect(message).toMatch(/: vibecarbon deploy prod$/);
    expect(m.gate).not.toHaveBeenCalled();
    expect(m.deploy).not.toHaveBeenCalled();
  });

  it('a single k8s env with no kubeconfig stops the same way', async () => {
    rmSync(join(dir, '.vibecarbon', 'kubeconfig-prod'));
    await expect(run()).rejects.toThrow(new Exit(1));
    expect(said(m.log.error)).toEqual([
      expect.stringMatching(/\.vibecarbon\/kubeconfig-prod is missing.*: vibecarbon deploy prod$/),
    ]);
    expect(m.gate).not.toHaveBeenCalled();
  });
});

describe('configure cicd refuses what is wrong in the project before it asks anything', () => {
  it('a cluster file still on https refuses with no prompt, no gate and no pull token resolve', async () => {
    setTTY(true);
    const clusterFile = join(dir, 'k8s', 'flux', 'clusters', 'primary', 'vibecarbon.yaml');
    mkdirSync(join(clusterFile, '..'), { recursive: true });
    writeFileSync(
      clusterFile,
      [
        'apiVersion: source.toolkit.fluxcd.io/v1',
        'kind: GitRepository',
        'metadata:',
        '  name: vibecarbon',
        '  namespace: flux-system',
        'spec:',
        '  url: https://github.com/acme/proj',
        '',
      ].join('\n'),
    );
    await expect(run()).rejects.toThrow(new Exit(1));
    expect(said(m.log.error)).toEqual([
      expect.stringContaining('still has flux read your repo over https'),
    ]);
    expect(said(m.log.error)[0]).toContain('ssh://git@github.com/acme/proj');
    expect(m.prompt).not.toHaveBeenCalled();
    expect(m.gate).not.toHaveBeenCalled();
    expect(m.note).not.toHaveBeenCalled();
    expect(m.deploy).not.toHaveBeenCalled();
  });
});
