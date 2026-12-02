import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Safety-critical destroy gate (feedback_orphan_auto_destroy_hazard.md /
// PR 1S): orphan Pulumi stacks (deployment interrupted before
// .vibecarbon.json was saved, so they aren't tracked in project config) must
// NEVER be auto-destroyed under a bare `-y`. Auto-destroying orphans is
// dangerous because an empty/mismatched s3Config makes stack discovery fall
// back to the GLOBAL local Pulumi backend — a bare `-y` there can nuke a
// DIFFERENT project's/scenario's stacks (observed 2026-04-26 batch run #5:
// compose's final-destroy destroyed compose-ha's e2-primary/e2-standby
// mid-deploy). Only an explicit `-orphans` flag may authorize teardown.
//
// This drives destroy.js's real `main()` (via the exported `run()`) through
// its actual orphan-detection branch, mocking only the Pulumi stack listing
// (findOrphanPulumiStacks' `listStacks` dependency) and the actual teardown
// call (destroyOrphanPulumiStack's `destroyK8s` dependency), then asserts
// the teardown is/isn't invoked — exercising the gate itself, not a proxy.

const listStacksMock = vi.fn();
const destroyK8sMock = vi.fn();
const loadProjectConfigMock = vi.fn();
// M3 Task 9g — the orphan path resolves Pulumi-backend credentials
// provider-aware (resolveDestroyS3Config → Provider.
// promptObjectStorageCredentials), same as the tracked-environment destroy
// path. projectConfig has no `.provider` field here, so providerFor
// defaults to Hetzner — mock its resolver to prove the orphan path threads
// the result into destroyK8s's s3Config rather than reading raw env vars.
const hetznerGetS3CredentialsMock = vi.fn();

vi.mock('../../../src/lib/project-guard.js', () => ({
  assertInProjectDir: vi.fn(),
}));

vi.mock('../../../src/lib/config.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    loadProjectConfig: (...a: unknown[]) => loadProjectConfigMock(...a),
  };
});

vi.mock('../../../src/lib/iac/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, listStacks: (...a: unknown[]) => listStacksMock(...a) };
});

vi.mock('../../../src/lib/deploy/k8s/index.js', () => ({
  destroyK8s: (...a: unknown[]) => destroyK8sMock(...a),
}));

vi.mock('../../../src/lib/hetzner-guided-setup.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    getS3Credentials: (...a: unknown[]) => hetznerGetS3CredentialsMock(...a),
  };
});

const { run } = await import('../../../src/destroy.js');
const { isLeakReportLine } = await import('../../../src/lib/destroy/leak-ledger.js');

class ProcessExitError extends Error {
  code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

function mockProcessExit() {
  return vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ProcessExitError(code ?? 0);
  }) as never);
}

function primeUntracked(orphanNames: string[]) {
  // No environments tracked in project config — the exact "interrupted
  // deploy" precondition the orphan branch guards.
  loadProjectConfigMock.mockReturnValue({ environments: {}, projectName: 'proj' });
  listStacksMock.mockResolvedValue(orphanNames);
}

// resolveProviderToken (providers/index.js) is env-only post-A3 — the
// orphan-destroy branch needs HETZNER_API_TOKEN set or it exits 1 before
// ever reaching the gate under test.
const ambientToken = process.env.HETZNER_API_TOKEN;
beforeEach(() => {
  process.env.HETZNER_API_TOKEN = 'test-token';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  if (ambientToken === undefined) delete process.env.HETZNER_API_TOKEN;
  else process.env.HETZNER_API_TOKEN = ambientToken;
});

describe('destroy orphan-gate (never auto-destroy orphan stacks without -orphans)', () => {
  it('finds the orphan stack but does NOT destroy it under -y alone', async () => {
    primeUntracked(['leaked-env']);
    mockProcessExit();

    await expect(run(['-y'])).rejects.toThrow(ProcessExitError);

    expect(listStacksMock).toHaveBeenCalled();
    expect(destroyK8sMock).not.toHaveBeenCalled();
  });

  it('destroys the orphan stack when -y is paired with -orphans', async () => {
    primeUntracked(['leaked-env']);
    destroyK8sMock.mockResolvedValue(undefined);
    mockProcessExit();

    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);

    expect(destroyK8sMock).toHaveBeenCalledTimes(1);
    expect(destroyK8sMock).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'leaked-env' }),
    );
  });

  // The stacks are where the project's state is: the bucket `stateStore`
  // names (.vibecarbon.json, written by the first deploy), on the provider
  // that deployed there. The scan read `projectConfig.s3Config` before, a key
  // nothing writes, so it only ever listed the local backend. The keys come
  // from the provider's own resolver (Task 9g), never a raw HETZNER_* read,
  // and the destroy opens the same backend the scan listed.
  const HETZNER_BACKEND = {
    bucket: 'proj-storage-pulumi-state',
    stateBucket: 'proj-storage-pulumi-state',
    region: 'fsn1',
    endpoint: 'https://fsn1.your-objectstorage.com',
  };
  function primeWithStateStore(provider = 'hetzner', region = 'fsn1') {
    loadProjectConfigMock.mockReturnValue({
      environments: {},
      projectName: 'proj',
      stateStore: { provider, bucket: 'proj-storage-pulumi-state', region },
    });
    listStacksMock.mockResolvedValue(['leaked-env']);
  }

  it("scans the bucket stateStore names with the provider's keys, and destroys from the same backend", async () => {
    primeWithStateStore();
    hetznerGetS3CredentialsMock.mockResolvedValue({ accessKey: 'hz-ak', secretKey: 'hz-sk' });
    destroyK8sMock.mockResolvedValue(undefined);
    mockProcessExit();

    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);

    // The sandboxed runner's stdin is not a TTY, as in the e2e harness.
    expect(hetznerGetS3CredentialsMock).toHaveBeenCalledWith('proj', {
      save: false,
      skipPrompts: true,
    });
    const s3Config = { ...HETZNER_BACKEND, accessKey: 'hz-ak', secretKey: 'hz-sk' };
    expect(listStacksMock).toHaveBeenCalledWith({
      s3Config,
      provider: 'hetzner',
      projectName: 'proj',
    });
    expect(destroyK8sMock).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'leaked-env', provider: 'hetzner', s3Config }),
    );
  });

  it('a stateStore on another provider: its keys, its token and its endpoint, never the Hetzner default', async () => {
    primeWithStateStore('digitalocean', 'sfo3');
    const { DigitalOceanProvider } = await import('../../../src/lib/providers/digitalocean.js');
    const doKeys = vi
      .spyOn(DigitalOceanProvider, 'promptObjectStorageCredentials')
      .mockResolvedValue({ accessKey: 'do-ak', secretKey: 'do-sk' } as never);
    vi.stubEnv('DIGITALOCEAN_API_TOKEN', 'do-token');
    destroyK8sMock.mockResolvedValue(undefined);
    mockProcessExit();

    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);
    vi.unstubAllEnvs();

    expect(doKeys).toHaveBeenCalledTimes(1);
    expect(hetznerGetS3CredentialsMock).not.toHaveBeenCalled();
    const s3Config = {
      bucket: 'proj-storage-pulumi-state',
      stateBucket: 'proj-storage-pulumi-state',
      region: 'sfo3',
      endpoint: 'https://sfo3.digitaloceanspaces.com',
      accessKey: 'do-ak',
      secretKey: 'do-sk',
    };
    expect(listStacksMock).toHaveBeenCalledWith({
      s3Config,
      provider: 'digitalocean',
      projectName: 'proj',
    });
    expect(destroyK8sMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'digitalocean', apiToken: 'do-token', s3Config }),
    );
  });

  it('a stateStore and no storage keys: stops and says the bucket was not checked, never "no orphan stacks"', async () => {
    primeWithStateStore();
    hetznerGetS3CredentialsMock.mockResolvedValue(null);
    const exit = mockProcessExit();
    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    });

    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);

    expect(exit).toHaveBeenCalledWith(1);
    expect(listStacksMock).not.toHaveBeenCalled();
    expect(destroyK8sMock).not.toHaveBeenCalled();
    const out = chunks.join('');
    expect(out).toContain('the bucket proj-storage-pulumi-state');
    expect(out).toContain('HETZNER_ACCESS_KEY and HETZNER_SECRET_KEY');
    expect(out).not.toContain('No orphan stacks found');
  });

  // listStacks answers [] for a bucket it could not read, so an empty answer
  // from a real bucket used to print as "No orphan stacks found". The scan
  // now reads the bucket's own listing of this project's stack files before
  // it says there are none.
  async function emptyScan(listing: () => Promise<string[]>) {
    primeWithStateStore();
    listStacksMock.mockResolvedValue([]);
    hetznerGetS3CredentialsMock.mockResolvedValue({ accessKey: 'hz-ak', secretKey: 'hz-sk' });
    const { S3CompatibleProvider } = await import('../../../src/lib/providers/s3-base.js');
    const list = vi
      .spyOn(S3CompatibleProvider.prototype, 'listObjectKeys')
      .mockImplementation(listing);
    const exit = mockProcessExit();
    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    });
    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);
    const out = chunks
      .join('')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI is the point
      .replace(/\x1b\[[0-9;]*m/g, '');
    return { out, exit, list, verdicts: out.split('\n').filter((l) => isLeakReportLine(l)) };
  }

  it('an empty scan of a bucket that cannot be read: an unverified line and exit 2, never "no orphan stacks"', async () => {
    const { out, exit, list, verdicts } = await emptyScan(async () => {
      throw new Error('getaddrinfo ENOTFOUND fsn1.your-objectstorage.com');
    });

    expect(list).toHaveBeenCalledWith('proj-storage-pulumi-state', '.pulumi/stacks/proj/');
    expect(exit).toHaveBeenCalledWith(2);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatch(/UNVERIFIED\s+bucket\s+proj-storage-pulumi-state/);
    expect(verdicts[0]).toContain(
      'could not be checked for stacks left behind: getaddrinfo ENOTFOUND fsn1.your-objectstorage.com',
    );
    expect(out).toContain('vibecarbon destroy -orphans');
    expect(out).not.toContain('No orphan stacks found');
    expect(out).not.toContain('Nothing to destroy');
    expect(destroyK8sMock).not.toHaveBeenCalled();
  });

  it('an empty scan of a bucket that holds stack files of this project: the listing was not read, so it is not "no orphans"', async () => {
    const { out, exit, verdicts } = await emptyScan(async () => [
      '.pulumi/stacks/proj/prod.json',
      '.pulumi/stacks/proj/prod.json.bak',
    ]);

    expect(exit).toHaveBeenCalledWith(2);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toContain(
      'could not be checked for stacks left behind: it holds 1 stack file that the scan could not list',
    );
    expect(out).not.toContain('No orphan stacks found');
  });

  it('an empty scan of a readable bucket with no stack file of this project: no orphan stacks, as before', async () => {
    const { out, exit, verdicts } = await emptyScan(async () => []);

    expect(exit).toHaveBeenCalledWith(1);
    expect(verdicts).toEqual([]);
    expect(out).toContain('No orphan stacks found');
    expect(out).toContain('Nothing to destroy');
  });

  it('a project with no stateStore scans as before: no bucket, no keys asked for', async () => {
    primeUntracked(['leaked-env']);
    mockProcessExit();

    await expect(run(['-y'])).rejects.toThrow(ProcessExitError);

    expect(hetznerGetS3CredentialsMock).not.toHaveBeenCalled();
    expect(listStacksMock).toHaveBeenCalledWith({
      s3Config: null,
      provider: 'hetzner',
      projectName: 'proj',
    });
  });

  // The provider token deletes the resources, so a missing one stops before
  // any stack is destroyed.
  it('a missing API token stops before any stack is destroyed', async () => {
    delete process.env.HETZNER_API_TOKEN;
    primeWithStateStore();
    hetznerGetS3CredentialsMock.mockResolvedValue({ accessKey: 'hz-ak', secretKey: 'hz-sk' });
    const exit = mockProcessExit();

    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);

    expect(exit).toHaveBeenCalledWith(1);
    expect(destroyK8sMock).not.toHaveBeenCalled();
  });

  // A failed orphan-stack destroy used to print one spinner line and still
  // exit 0, which hid the leak from every scripted caller. It now reports
  // into the same leak ledger as an environment destroy: one UNVERIFIED line
  // per resource left in the stack, the command that finishes, exit 2.
  it('exits 2 and names what a failed orphan-stack destroy left behind', async () => {
    primeUntracked(['leaked-env', 'clean-env']);
    const failure = new Error(
      'pulumi destroy for stack "leaked-env" failed, 1 resource(s) remain in its state: boom',
    ) as Error & { remainingResources?: unknown };
    failure.remainingResources = [
      {
        type: 'hcloud:index/server:Server',
        logicalName: 'master',
        name: 'proj-leaked-env-master',
        id: '42',
        error: 'server delete failed: 500',
      },
    ];
    destroyK8sMock.mockImplementation(async ({ environment }: { environment: string }) => {
      if (environment === 'leaked-env') throw failure;
    });
    const exit = mockProcessExit();
    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    });

    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);

    // Both stacks were attempted: one failure does not stop the rest.
    expect(destroyK8sMock).toHaveBeenCalledTimes(2);
    expect(exit).toHaveBeenCalledWith(2);
    const out = chunks
      .join('')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI is the point
      .replace(/\x1b\[[0-9;]*m/g, '');
    const verdicts = out.split('\n').filter((line) => isLeakReportLine(line));
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatch(/UNVERIFIED\s+server\s+proj-leaked-env-master \(id 42\)/);
    expect(verdicts[0]).toMatch(/server delete failed: 500/);
    expect(out).toMatch(/`vibecarbon destroy -orphans`/);
  });

  it('exits 0 when every orphan stack is destroyed', async () => {
    primeUntracked(['leaked-env']);
    destroyK8sMock.mockResolvedValue(undefined);
    const exit = mockProcessExit();

    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);

    expect(exit).toHaveBeenCalledWith(0);
  });

  it('never calls destroyK8s when there are no orphan stacks at all', async () => {
    primeUntracked([]);
    mockProcessExit();

    // No orphans + no tracked environments falls through to "nothing to
    // destroy" and exits 1 — still must not attempt any teardown.
    await expect(run(['-y', '-orphans'])).rejects.toThrow(ProcessExitError);

    expect(destroyK8sMock).not.toHaveBeenCalled();
  });
});
