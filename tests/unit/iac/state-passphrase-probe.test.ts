/**
 * The first open of a stack in a process reads its state once with the
 * project's passphrase (getOrCreateStack's probe).
 *
 * The probe is a full export: `stack output` and a plain export succeed under
 * a wrong passphrase. A passphrase Pulumi refuses is the typed
 * StateUndecryptableError, at the open; any other failure is thrown as it is.
 * The probe's export is then what the up path reads instead of exporting
 * again.
 *
 * The iac layer runs for real over the shared fake Pulumi workspace. The real
 * engine's answer is tests/integration/iac/state-passphrase.test.ts.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakePulumi } from '../../_shared/fake-pulumi-workspace.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { STATE_ERROR_CORPUS } from './fixtures/state-error-corpus.js';

vi.mock('@pulumi/pulumi/automation/index.js', async () =>
  (await import('../../_shared/fake-pulumi-workspace.js')).fakeAutomationModule(),
);
const infos: string[] = [];
vi.mock('@clack/prompts', async (orig) => {
  const actual = await orig<typeof import('@clack/prompts')>();
  return { ...actual, log: { ...actual.log, info: (m: string) => infos.push(m) } };
});

// The perf spans each step opens, in order.
const spans: string[] = [];
vi.mock('../../../src/lib/perf.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/lib/perf.js')>();
  return {
    ...actual,
    perfAsync: (name: string, fn: () => unknown) => {
      spans.push(name);
      return actual.perfAsync(name, fn as () => Promise<unknown>);
    },
  };
});

const PASSPHRASE = 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5';
const refusal = (id: string) => () => {
  const found = STATE_ERROR_CORPUS.find((c) => c.id === id);
  if (!found) throw new Error(`no corpus entry '${id}'`);
  return new Error(found.message);
};
const exportRefusal = refusal('passphrase-incorrect-on-export');

const { __resetStateProbesForTests, getOrCreateStack, getStackOutputs, removeStackState, upStack } =
  await import('../../../src/lib/iac/index.js');
const { StateUndecryptableError } = await import('../../../src/lib/iac/state-error.js');
const { __resetStatePassphraseForTests, statePassphraseFingerprint } = await import(
  '../../../src/lib/state-passphrase.js'
);

const S3 = {
  bucket: 'proj-storage',
  stateBucket: 'proj-state',
  region: 'fsn1',
  endpoint: 'https://fsn1.your-objectstorage.com',
  accessKey: 'AKIASTATE',
  secretKey: 'state-secret',
};
const BASE = { projectName: 'proj', s3Config: S3 };

/** A server in the state, so the up path's refresh has something to reconcile. */
const POPULATED = {
  deployment: {
    resources: [
      { urn: 'urn:pulumi:e1::proj::pulumi:pulumi:Stack::proj-e1', type: 'pulumi:pulumi:Stack' },
      {
        urn: 'urn:pulumi:e1::proj::hcloud:index/server:Server::master',
        type: 'hcloud:index/server:Server',
        id: '21',
      },
    ],
  },
};

let logged: string[];

beforeEach(() => {
  fakePulumi.reset();
  infos.length = 0;
  spans.length = 0;
  __resetStatePassphraseForTests();
  __resetStateProbesForTests();
  const dir = createTempDir('state-passphrase-probe-');
  // A project that already records its passphrase's fingerprint: opening a
  // stack has nothing to record and nothing to say about it.
  writeFileSync(
    join(dir, '.vibecarbon.json'),
    `${JSON.stringify({ stateEncryption: { fingerprint: statePassphraseFingerprint(PASSPHRASE) } })}\n`,
  );
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.stubEnv('VIBECARBON_STATE_PASSPHRASE', PASSPHRASE);
  // A shell export for another project: Pulumi must see neither.
  vi.stubEnv('PULUMI_CONFIG_PASSPHRASE', 'another-projects-passphrase');
  vi.stubEnv('PULUMI_CONFIG_PASSPHRASE_FILE', '/home/someone/other-passphrase');
  // progressLog's line when no spinner is running.
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(args.join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('first open of a stack: one full export', () => {
  it('a state the project passphrase reads: one export, nothing said', async () => {
    await getStackOutputs('e1', async () => ({}), BASE);

    expect(fakePulumi.calls).toEqual(['select:e1', 'exportStack', 'outputs']);
    expect(spans).toEqual(['state.passphraseProbe']);
    expect(infos).toEqual([]);
  });

  it('once per process per stack: a second open reads nothing first', async () => {
    await getStackOutputs('e1', async () => ({}), BASE);
    fakePulumi.calls.length = 0;

    await getStackOutputs('e1', async () => ({}), BASE);

    expect(fakePulumi.calls).toEqual(['select:e1', 'outputs']);
  });

  it('the memo is per stack and per backend: another stack, or the same name elsewhere, is probed', async () => {
    await getStackOutputs('e1', async () => ({}), BASE);
    await getStackOutputs('e2', async () => ({}), BASE);
    await getStackOutputs('e1', async () => ({}), {
      ...BASE,
      s3Config: { ...S3, stateBucket: 'other-state' },
    });
    await getStackOutputs('e1', async () => ({}), { ...BASE, projectName: 'other' });

    expect(fakePulumi.calls.filter((c) => c === 'exportStack')).toHaveLength(4);
  });

  it('first opens at the same time share one probe', async () => {
    await Promise.all([
      getStackOutputs('e1', async () => ({}), BASE),
      getStackOutputs('e1', async () => ({}), BASE),
    ]);

    expect(fakePulumi.calls.filter((c) => c === 'exportStack')).toHaveLength(1);
  });

  it("a passphrase Pulumi refuses: the typed error, Pulumi's line logged once, and the next open tries again", async () => {
    const raw = exportRefusal();
    fakePulumi.behaviour.exportStack = () => {
      throw raw;
    };

    const err = await getStackOutputs('e1', async () => ({}), BASE).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StateUndecryptableError);
    expect((err as Error).message).toContain("can't decrypt the Pulumi state for e1");
    expect((err as Error).message).toContain('`vibecarbon destroy e1`');
    // The refusal of the project's own passphrase is what the error is about.
    expect((err as Error & { cause?: unknown }).cause).toBe(raw);
    // One read, and nothing after it.
    expect(fakePulumi.calls).toEqual(['select:e1', 'exportStack']);
    expect(logged.filter((l) => l.includes('refused the state passphrase'))).toHaveLength(1);
    expect(logged.join('\n')).toContain('could not deserialize deployment');
    expect(logged.join('\n')).not.toContain(PASSPHRASE);
    expect(infos).toEqual([]);

    // A failure is not remembered: a later open asks again.
    fakePulumi.calls.length = 0;
    await getStackOutputs('e1', async () => ({}), BASE).catch(() => {});
    expect(fakePulumi.calls.slice(0, 2)).toEqual(['select:e1', 'exportStack']);
  });

  it("a passphrase this open made, refused: the typed error says how to bring in the project's", async () => {
    vi.stubEnv('VIBECARBON_STATE_PASSPHRASE', undefined);
    delete process.env.VIBECARBON_STATE_PASSPHRASE;
    // A clone with neither the passphrase nor its fingerprint.
    writeFileSync(join(process.cwd(), '.vibecarbon.json'), '{}\n');
    fakePulumi.behaviour.exportStack = () => {
      throw exportRefusal();
    };

    const err = await getStackOutputs('e1', async () => ({}), BASE).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StateUndecryptableError);
    expect((err as Error).message).toContain(
      "vibecarbon made this project's state passphrase during this run, because this clone had neither the passphrase nor its fingerprint, and that new passphrase can't read the Pulumi state for e1.",
    );
    expect((err as Error).message).not.toContain('If a teammate deployed this project');
  });

  it('any other read failure is not a passphrase question: thrown as it is', async () => {
    const other = new Error('error: could not read bucket: blob (code=Unknown): connection reset');
    fakePulumi.behaviour.exportStack = () => {
      throw other;
    };

    await expect(getStackOutputs('e1', async () => ({}), BASE)).rejects.toBe(other);
    expect(fakePulumi.calls).not.toContain('outputs');
  });

  it('a caller that decrypts nothing never probes: removing a record needs no passphrase', async () => {
    fakePulumi.refuseReads(exportRefusal);

    await removeStackState('e1', BASE);

    expect(fakePulumi.calls).toEqual(['select:e1', 'removeStack:e1:{"force":true}']);
  });

  it('every opener goes through it, getOrCreateStack itself included', async () => {
    await getOrCreateStack('e1', async () => ({}), { ...BASE, requireExisting: true });

    expect(fakePulumi.calls).toEqual(['select:e1', 'exportStack']);
  });
});

describe('upStack and prepareStackForUp: a refused passphrase is the typed error, never raw text', () => {
  it('an unreadable stack stops at the open: no refresh, no up', async () => {
    fakePulumi.refuseReads(exportRefusal);

    const err = await upStack('e1', async () => ({}), BASE).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StateUndecryptableError);
    expect(fakePulumi.calls).toEqual(['select:e1', 'exportStack']);
  });

  it('a refresh that refuses it stops the up with the typed error', async () => {
    fakePulumi.behaviour.exportStack = () => structuredClone(POPULATED);
    fakePulumi.behaviour.refresh = () => {
      throw refusal('passphrase-incorrect-on-refresh')();
    };

    const err = await upStack('e1', async () => ({}), BASE).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StateUndecryptableError);
    expect(fakePulumi.calls).not.toContain('up');
    expect(logged.filter((l) => l.includes('refused the state passphrase'))).toHaveLength(1);
  });

  it('an up that refuses it is the typed error', async () => {
    fakePulumi.behaviour.up = () => {
      throw refusal('passphrase-incorrect-on-up')();
    };

    const err = await upStack('e1', async () => ({}), BASE).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StateUndecryptableError);
    expect((err as Error).message).toContain('Pulumi state for e1');
  });
});

describe("the probe's export is the up path's read", () => {
  it('Hetzner: the refresh check reads the probe, no second export', async () => {
    fakePulumi.behaviour.exportStack = () => structuredClone(POPULATED);

    await upStack('e1', async () => ({}), { ...BASE, provider: 'hetzner', providerToken: 't' });

    const beforeRefresh = fakePulumi.calls.slice(0, fakePulumi.calls.indexOf('refresh'));
    expect(beforeRefresh).toEqual(['select:e1', 'exportStack']);
  });

  it('DigitalOcean: one export serves the probe, the retired-resource surgery and the refresh check', async () => {
    const urn = (type: string, name: string) => `urn:pulumi:e1::proj::${type}::${name}`;
    fakePulumi.behaviour.exportStack = () => ({
      deployment: {
        resources: [
          ...POPULATED.deployment.resources,
          {
            urn: urn('digitalocean:index/reservedIp:ReservedIp', 'ingress'),
            type: 'digitalocean:index/reservedIp:ReservedIp',
            id: '203.0.113.9',
            outputs: { ipAddress: '203.0.113.9' },
          },
        ],
      },
    });

    await upStack('e1', async () => ({}), {
      ...BASE,
      provider: 'digitalocean',
      providerToken: 't',
    });

    const beforeRefresh = fakePulumi.calls.slice(0, fakePulumi.calls.indexOf('refresh'));
    expect(beforeRefresh).toEqual(['select:e1', 'exportStack', 'importStack']);
  });

  it('only the open that probed reuses it: a later up in the process reads the state afresh', async () => {
    fakePulumi.behaviour.exportStack = () => structuredClone(POPULATED);
    await upStack('e1', async () => ({}), BASE);
    fakePulumi.calls.length = 0;

    await upStack('e1', async () => ({}), BASE);

    // No probe this time (memo), so the refresh check exports for itself.
    const beforeRefresh = fakePulumi.calls.slice(0, fakePulumi.calls.indexOf('refresh'));
    expect(beforeRefresh).toEqual(['select:e1', 'exportStack']);
    expect(spans.filter((s) => s === 'state.passphraseProbe')).toHaveLength(1);
  });
});
