/**
 * Unit tests for lib/deploy/prompts.js resolveDeployMode — the decision that
 * routes a deploy into compose / compose-ha / kubernetes / kubernetes-ha. The
 * non-interactive branches are pure;
 * the interactive branch is exercised through a mocked clack select.
 */

import { describe, expect, it, vi } from 'vitest';

const clackMock = await vi.hoisted(async () => {
  const { clackFake } = await import('../../_shared/clack-fake.js');
  return clackFake({
    fns: ['select', 'cancel', 'text', 'confirm', 'password', 'note'],
    log: ['step', 'info', 'warn', 'error', 'success', 'message'],
    spinner: true,
    with: { isCancel: vi.fn((v: unknown) => v === Symbol.for('cancel')) },
  });
});
vi.mock('@clack/prompts', () => clackMock);

import { resolveDeployMode } from '../../../src/lib/deploy/prompts.js';
import { resolveTier } from '../../../src/lib/deploy/tier-registry.js';
import { envIdentityOf, resolveEnvSeed } from '../../../src/lib/env-identity.js';
import { BaseProvider } from '../../../src/lib/providers/base.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { recordedEnv } from '../../_shared/recorded-env.js';

const noFlags = { compose: false, k8s: false, ha: false, yes: false };

describe('resolveDeployMode', () => {
  it('respects an existing environment deployMode without prompting', async () => {
    const result = await resolveDeployMode(noFlags, {
      deployMode: 'compose-ha',
      ha: { enabled: true },
    });
    expect(result).toEqual({ deployMode: 'compose-ha', ha: true });
    expect(clackMock.select).not.toHaveBeenCalled();
  });

  it('defaults ha=false when the saved env has no ha block', async () => {
    const result = await resolveDeployMode(noFlags, { deployMode: 'kubernetes' });
    expect(result).toEqual({ deployMode: 'kubernetes', ha: false });
  });

  it.each([
    [
      { compose: true, ha: true },
      { deployMode: 'compose-ha', ha: true },
    ],
    [{ compose: true }, { deployMode: 'compose', ha: false }],
    [
      { k8s: true, ha: true },
      { deployMode: 'kubernetes', ha: true },
    ],
    [{ k8s: true }, { deployMode: 'kubernetes', ha: false }],
    [{ ha: true }, { deployMode: 'kubernetes', ha: true }],
  ])('maps -mode flag shape %o without prompting', async (flags, expected) => {
    const result = await resolveDeployMode({ ...noFlags, ...flags }, {});
    expect(result).toEqual(expected);
    expect(clackMock.select).not.toHaveBeenCalled();
  });

  it('defaults to single-server compose under -y with no mode flags', async () => {
    const result = await resolveDeployMode({ ...noFlags, yes: true }, {});
    expect(result).toEqual({ deployMode: 'compose', ha: false });
    expect(clackMock.select).not.toHaveBeenCalled();
  });

  it.each([
    ['compose', { deployMode: 'compose', ha: false }],
    ['kubernetes', { deployMode: 'kubernetes', ha: false }],
    ['kubernetes-ha', { deployMode: 'kubernetes', ha: true }],
  ])('maps the interactive selection %s', async (selected, expected) => {
    clackMock.select.mockResolvedValueOnce(selected);
    const result = await resolveDeployMode(noFlags, {});
    expect(result).toEqual(expected);
    expect(clackMock.select).toHaveBeenCalledTimes(1);
    clackMock.select.mockClear();
  });

  it('never offers compose-ha, which is not shipping, on a provider with Kubernetes', async () => {
    // compose-ha stays a working mode (existing environments keep working and
    // the flag below still resolves) but is not offered to a new environment
    // (OFFERED_TIERS in src/lib/deploy/tier-registry.js).
    clackMock.select.mockResolvedValueOnce('compose');
    await resolveDeployMode(noFlags, {}); // no provider -> hetzner, all four tiers

    const options = clackMock.select.mock.calls[0][0].options as { value: string }[];
    expect(options.map((o) => o.value)).toEqual(['compose', 'kubernetes', 'kubernetes-ha']);
    clackMock.select.mockClear();
  });

  it('offers Vultr the three shipping modes, Kubernetes included', async () => {
    clackMock.select.mockResolvedValueOnce('kubernetes-ha');
    const result = await resolveDeployMode(noFlags, { provider: 'vultr' });

    expect(result).toEqual({ deployMode: 'kubernetes', ha: true });
    const options = clackMock.select.mock.calls[0][0].options as { value: string }[];
    expect(options.map((o) => o.value)).toEqual(['compose', 'kubernetes', 'kubernetes-ha']);
    clackMock.select.mockClear();
  });

  it('offers Scaleway the three shipping modes, Kubernetes included', async () => {
    clackMock.select.mockResolvedValueOnce('kubernetes');
    const result = await resolveDeployMode(noFlags, { provider: 'scaleway' });

    expect(result).toEqual({ deployMode: 'kubernetes', ha: false });
    const options = clackMock.select.mock.calls[0][0].options as { value: string }[];
    expect(options.map((o) => o.value)).toEqual(['compose', 'kubernetes', 'kubernetes-ha']);
    clackMock.select.mockClear();
  });

  it('deploys compose without asking on a provider that offers the one mode', async () => {
    // A provider that sells compose and compose-ha only: with compose-ha not
    // offered, a select would have one choice, so the picker says what it
    // picked instead. No registered provider is like this today, so a stub
    // stands in.
    class ComposeOnly extends BaseProvider {
      static NAME = 'Acme Cloud';
      static SUPPORTED_TIERS = ['compose', 'compose-ha'];
    }
    (PROVIDERS as Record<string, unknown>).acme = ComposeOnly;
    try {
      clackMock.log.info.mockClear();
      const result = await resolveDeployMode(noFlags, { provider: 'acme' });

      expect(result).toEqual({ deployMode: 'compose', ha: false });
      expect(clackMock.select).not.toHaveBeenCalled();
      expect(clackMock.log.info).toHaveBeenCalledWith(
        'Deploy mode: Docker Compose (Fast), the one mode Acme Cloud offers',
      );
    } finally {
      delete (PROVIDERS as Record<string, unknown>).acme;
    }
  });

  it('still resolves compose-ha when it is passed explicitly by flag', async () => {
    const result = await resolveDeployMode({ ...noFlags, compose: true, ha: true }, {});
    expect(result).toEqual({ deployMode: 'compose-ha', ha: true });
    expect(clackMock.select).not.toHaveBeenCalled();
  });

  it('labels each picker choice with the benefit it delivers', async () => {
    clackMock.select.mockResolvedValueOnce('compose');
    await resolveDeployMode(noFlags, {});

    const options = clackMock.select.mock.calls[0][0].options as {
      value: string;
      hint: string;
    }[];
    const hintFor = (value: string) => options.find((o) => o.value === value)?.hint ?? '';
    expect(hintFor('compose')).toContain('Go live');
    expect(hintFor('kubernetes')).toContain('Scale on demand');
    expect(hintFor('kubernetes-ha')).toContain('Enterprise resiliency');
    // Tier names are retired from the picker.
    for (const o of options) expect(o.hint).not.toMatch(/Graphite|Graphene|Fullerene/);
    clackMock.select.mockClear();
  });

  it('exits 130 when the interactive prompt is cancelled', async () => {
    clackMock.select.mockResolvedValueOnce(Symbol.for('cancel'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit(130)');
    }) as never);
    await expect(resolveDeployMode(noFlags, {})).rejects.toThrow('process.exit(130)');
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(clackMock.cancel).toHaveBeenCalledWith('Operation cancelled.');
    exitSpy.mockRestore();
  });
});

describe('resolveDeployMode: a recorded mode and an explicit -mode', () => {
  class Exit extends Error {}
  const run = async (flags: Record<string, boolean>, env: object, seeded = false) => {
    clackMock.log.error.mockClear();
    clackMock.log.info.mockClear();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Exit();
    }) as never);
    try {
      return await resolveDeployMode({ ...noFlags, ...flags }, env, {
        seeded,
        environment: 'prod',
      });
    } finally {
      exit.mockRestore();
    }
  };
  const said = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.map((c) => String(c[0]));

  it('the record wins with no -mode, its HA bit read as the tier registry reads it', async () => {
    expect(await run({}, recordedEnv('k8s-ha'))).toEqual({ deployMode: 'kubernetes', ha: true });
    // A hand-written boolean is HA to every reader, and so here.
    expect(await run({}, { deployMode: 'kubernetes', ha: true })).toEqual({
      deployMode: 'kubernetes',
      ha: true,
    });
  });

  it('-mode naming the tier on record deploys it', async () => {
    expect(await run({ k8s: true, ha: true }, recordedEnv('k8s-ha'))).toEqual({
      deployMode: 'kubernetes',
      ha: true,
    });
    expect(await run({ k8s: true }, recordedEnv('k8s'))).toEqual({
      deployMode: 'kubernetes',
      ha: false,
    });
  });

  it('-mode naming another tier on a live environment refuses, with the rebuild, before anything is asked', async () => {
    await expect(run({ k8s: true, ha: true }, recordedEnv('k8s'))).rejects.toBeInstanceOf(Exit);
    expect(said(clackMock.log.error)).toEqual([
      [
        "prod runs k8s, and a deploy keeps a running environment's mode, so -mode k8s-ha would " +
          'deploy k8s again. to rebuild it as k8s-ha, back it up, destroy it, then deploy it ' +
          'with the new mode and its data from that backup:',
        // One shot: the bare command asks which action.
        'vibecarbon backup prod -action create',
        'vibecarbon destroy prod',
        'vibecarbon deploy prod -mode k8s-ha -restore latest',
      ].join('\n'),
    ]);
    expect(clackMock.select).not.toHaveBeenCalled();
    // To compose, the data comes back with restore (deploy -restore is k8s
    // only), which then finds the new database's backups beside the old
    // one's and asks which: the line says to pick the old one.
    await expect(run({ compose: true }, recordedEnv('k8s-ha'))).rejects.toBeInstanceOf(Exit);
    expect(said(clackMock.log.error)[0].split('\n').slice(-3)).toEqual([
      'vibecarbon deploy prod -mode compose',
      'vibecarbon restore prod -source latest',
      'since the new database keeps backups too, restore asks which lineage to restore and ' +
        "prints a command for each: run the one for the old database's lineage, not the one " +
        'recorded for this environment.',
    ]);
  });

  it('-mode naming another tier on a first deploy that never finished: destroy, then deploy, with nothing to back up', async () => {
    // The skeleton a first deploy saves before any remote work: no database yet.
    const skeleton = recordedEnv('k8s', { status: 'deploying' });
    await expect(run({ k8s: true, ha: true }, skeleton)).rejects.toBeInstanceOf(Exit);
    expect(said(clackMock.log.error)).toEqual([
      [
        "prod's first deploy as k8s stopped before it finished, and a deploy keeps the mode on " +
          'record, so -mode k8s-ha would deploy k8s again. it has no data to keep yet, so to ' +
          'start it over as k8s-ha, destroy what that deploy made, then deploy it with the new mode:',
        'vibecarbon destroy prod',
        'vibecarbon deploy prod -mode k8s-ha',
      ].join('\n'),
    ]);
    // A redeploy that stopped part way keeps the last finished deploy's
    // deployedAt (the skeleton spreads the record): it has data, so the backup stays.
    clackMock.log.error.mockClear();
    const redeploy = recordedEnv('k8s', {
      status: 'deploying',
      deployedAt: '2026-11-30T00:00:00Z',
    });
    await expect(run({ k8s: true, ha: true }, redeploy)).rejects.toBeInstanceOf(Exit);
    expect(said(clackMock.log.error)[0]).toContain('\nvibecarbon backup prod -action create\n');
  });

  it('-mode on the record a destroy left wins, said in one line', async () => {
    expect(await run({ k8s: true, ha: true }, recordedEnv('k8s'), true)).toEqual({
      deployMode: 'kubernetes',
      ha: true,
    });
    expect(said(clackMock.log.info)).toEqual([
      '-mode k8s-ha replaces the k8s the destroyed prod ran.',
    ]);
    expect(clackMock.log.error).not.toHaveBeenCalled();
  });
});

describe('a destroyed k8s-ha environment comes back as k8s-ha (envIdentityOf, resolveEnvSeed)', () => {
  const live = {
    ...recordedEnv('k8s-ha'),
    provider: 'hetzner',
    region: 'nbg1',
    secondaryRegion: 'hel1',
    ha: {
      enabled: true,
      failoverRegion: 'hel1',
      primary: { stack: 'prod-primary', region: 'nbg1' },
      standby: { stack: 'prod-standby', region: 'hel1' },
    },
  };
  const destroyed = (identity: object) => ({
    environments: {},
    destroyedEnvironments: { prod: { ...identity, destroyedAt: '2026-11-30T00:00:00Z' } },
  });

  it('the identity keeps the HA bit and no topology, and the seed deploys k8s-ha again', async () => {
    const identity = envIdentityOf(live);
    expect(identity.ha).toEqual({ enabled: true });
    const seed = resolveEnvSeed(destroyed(identity), 'prod');
    expect(seed.fromDestroyed).not.toBeNull();
    const mode = await resolveDeployMode(noFlags, seed.envConfig, {
      seeded: true,
      environment: 'prod',
    });
    expect(resolveTier(mode)).toBe('k8s-ha');
  });

  it('a record an earlier version wrote, without the bit, is a pair by its standby region', async () => {
    const { ha: _bit, ...legacy } = envIdentityOf(live);
    expect(legacy.secondaryRegion).toBe('hel1');
    expect(resolveTier(legacy)).toBe('k8s');
    const seed = resolveEnvSeed(destroyed(legacy), 'prod');
    expect(resolveTier(await resolveDeployMode(noFlags, seed.envConfig, { seeded: true }))).toBe(
      'k8s-ha',
    );
  });

  it('single k8s and compose come back as they were', async () => {
    for (const tier of ['k8s', 'compose'] as const) {
      const identity = envIdentityOf({ ...recordedEnv(tier), provider: 'hetzner', region: 'nbg1' });
      expect(identity).not.toHaveProperty('ha');
      const seed = resolveEnvSeed(destroyed(identity), 'prod');
      expect(resolveTier(await resolveDeployMode(noFlags, seed.envConfig, { seeded: true }))).toBe(
        tier,
      );
    }
  });
});
