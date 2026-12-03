/**
 * BUG A — a killed mid-scale run's `-new` servers survived a GREEN destroy.
 *
 * Live receipt (2026-08-10 all-provider orphan audit): a compose-ha run was
 * killed during `scale`, leaving `<project>-e2-primary-new` and
 * `<project>-e2-standby-new` running. `vibecarbon destroy e2 -y -orphans -purge`
 * then reported "No leaked resources: every targeted resource was confirmed
 * deleted ... every provider listing was read in full" — with both servers
 * present in that listing. The teardown looked up exactly the two names the
 * DEPLOY creates; scale's temporary name was in no list it consulted, and in no
 * Pulumi state either (the replacement is created outside Pulumi, and a killed
 * run checkpoints nothing).
 *
 * The BACKSTOP is pinned here: a label/name sweep after the tier teardown,
 * whose name family holds the `-new` twins, so anything the per-stack name
 * lookups miss is deleted or reported LEAKED, and an unreadable listing
 * reports UNVERIFIED instead of silence. Both compose tiers run it after
 * their one teardown (destroyComposeTier); compose-teardown-stacks.test.ts
 * drives a compose-ha destroy whose `-new` server the sweep reaps.
 */
import { describe, expect, it, vi } from 'vitest';
import { createLeakLedger } from '../../../src/lib/destroy/leak-ledger.js';
import { sweepEnvironmentServers } from '../../../src/lib/destroy/server-sweep.js';
import { LinodeProvider, encodeLabels as linodeLabels } from '../../../src/lib/providers/linode.js';
import { VultrProvider, encodeLabels as vultrLabels } from '../../../src/lib/providers/vultr.js';

function stubProvider(items: object[], { complete = true, deleteServer = vi.fn() } = {}) {
  return {
    listServersDetailed: vi.fn().mockResolvedValue({ items, complete }),
    deleteServer,
    serverLabels: (s: { labels?: Record<string, string> }) => s.labels ?? {},
    serverRegion: (s: { region?: string }) => s.region ?? null,
    // Hetzner's: a server's name is `name`.
    serverName: (s: { name?: string }) => s.name ?? null,
    // Hetzner stores labels verbatim, so a raw name is its own label value.
    labelValue: (_key: string, value: string) => value,
  };
}

const ENV = {
  projectName: 'proj',
  environment: 'e2',
  deployMode: 'compose-ha',
  providerName: 'Hetzner',
};

describe('destroy backstop sweep for environment-owned servers', () => {
  it('deletes a surviving -new server the name lookups missed', async () => {
    const deleteServer = vi.fn().mockResolvedValue(true);
    const provider = stubProvider(
      [
        {
          id: 301,
          name: 'proj-e2-primary-new',
          labels: { 'managed-by': 'vibecarbon', project: 'proj', environment: 'e2' },
        },
      ],
      { deleteServer },
    );
    const leaks = createLeakLedger();

    const result = await sweepEnvironmentServers({ provider, leaks, ...ENV });

    expect(deleteServer).toHaveBeenCalledWith(301, {
      waitUntilGone: true,
      onLeftover: expect.any(Function),
    });
    expect(result.deleted).toEqual(['proj-e2-primary-new']);
    expect(leaks.isClean()).toBe(true);
  });

  it('matches by NAME when the provider row carries no labels', async () => {
    const deleteServer = vi.fn().mockResolvedValue(true);
    const provider = stubProvider([{ id: 302, name: 'proj-e2-standby-new' }], { deleteServer });
    const leaks = createLeakLedger();

    await sweepEnvironmentServers({ provider, leaks, ...ENV });

    expect(deleteServer).toHaveBeenCalledWith(302, {
      waitUntilGone: true,
      onLeftover: expect.any(Function),
    });
  });

  it('matches compose-ha’s per-stack environment label, not just the plain env', async () => {
    // Pulumi labels compose-ha nodes with the STACK env (`e2-primary`); scale's
    // replacement is labelled with the plain env. Both are this environment's.
    const deleteServer = vi.fn().mockResolvedValue(true);
    const provider = stubProvider(
      [
        {
          id: 303,
          name: 'renamed-by-hand',
          labels: { 'managed-by': 'vibecarbon', project: 'proj', environment: 'e2-standby' },
        },
      ],
      { deleteServer },
    );

    await sweepEnvironmentServers({ provider, leaks: createLeakLedger(), ...ENV });

    expect(deleteServer).toHaveBeenCalledWith(303, {
      waitUntilGone: true,
      onLeftover: expect.any(Function),
    });
  });

  it('records a LEAK when the delete fails — never a silent pass', async () => {
    const deleteServer = vi.fn().mockRejectedValue(new Error('locked'));
    const provider = stubProvider([{ id: 304, name: 'proj-e2-new', region: 'nbg1' }], {
      deleteServer,
    });
    const leaks = createLeakLedger();

    await sweepEnvironmentServers({ provider, leaks, ...ENV });

    expect(leaks.counts().leak).toBe(1);
    expect(leaks.entries[0].resource).toContain('proj-e2-new');
    expect(leaks.exitCode()).toBe(2);
  });

  it('records UNVERIFIED when the listing came back incomplete', async () => {
    const provider = stubProvider([], { complete: false });
    const leaks = createLeakLedger();

    await sweepEnvironmentServers({ provider, leaks, ...ENV });

    expect(leaks.counts().unverified).toBe(1);
    expect(leaks.exitCode()).toBe(2);
  });

  it('records UNVERIFIED when the listing throws', async () => {
    const provider = {
      listServersDetailed: vi.fn().mockRejectedValue(new Error('429 rate limited')),
      deleteServer: vi.fn(),
      serverLabels: () => ({}),
      serverRegion: () => null,
    };
    const leaks = createLeakLedger();

    await sweepEnvironmentServers({ provider, leaks, ...ENV });

    expect(leaks.counts().unverified).toBe(1);
  });

  it('leaves another environment’s and another project’s servers alone', async () => {
    const deleteServer = vi.fn();
    const provider = stubProvider(
      [
        {
          id: 401,
          name: 'proj-e3-primary-new',
          labels: { 'managed-by': 'vibecarbon', project: 'proj', environment: 'e3' },
        },
        {
          id: 402,
          name: 'other-e2-primary-new',
          labels: { 'managed-by': 'vibecarbon', project: 'other', environment: 'e2' },
        },
      ],
      { deleteServer },
    );
    const leaks = createLeakLedger();

    const result = await sweepEnvironmentServers({ provider, leaks, ...ENV });

    expect(deleteServer).not.toHaveBeenCalled();
    expect(result.deleted).toEqual([]);
    expect(leaks.isClean()).toBe(true);
  });

  it('skips servers this destroy already deleted (no double-delete, no false leak)', async () => {
    const deleteServer = vi.fn().mockResolvedValue(true);
    const provider = stubProvider([{ id: 101, name: 'proj-e2-primary' }], { deleteServer });

    const result = await sweepEnvironmentServers({
      provider,
      leaks: createLeakLedger(),
      ...ENV,
      alreadyHandledIds: [101],
    });

    expect(deleteServer).not.toHaveBeenCalled();
    expect(result.deleted).toEqual([]);
  });
});

// Vultr and Linode keep a server's name in `label` and have no `name`, so
// the sweep names a server through provider.serverName. Read from `name`,
// it printed and recorded an id, and the k8s sweep printed "undefined"
// (e2e run 46477456182).
describe('the sweep names a Vultr or Linode server by its label', () => {
  it.each([
    ['Vultr', () => new VultrProvider('t'), vultrLabels, 'ewr'],
    ['Linode', () => new LinodeProvider('t'), linodeLabels, 'us-iad'],
  ] as const)('%s', async (_, make, encode, region) => {
    const provider = make();
    const row = (id: string, role: string) => ({
      id,
      label: `proj-e2-${role}`,
      region,
      tags: encode({ 'managed-by': 'vibecarbon', project: 'proj', environment: 'e2' }),
    });
    vi.spyOn(provider, 'listServersDetailed').mockResolvedValue({
      items: [row('s-1', 'primary-new'), row('s-2', 'standby-new')],
      complete: true,
    });
    vi.spyOn(provider, 'deleteServer').mockImplementation(async (id: unknown) => {
      if (id === 's-2') throw new Error('server is locked');
      return true;
    });
    const progress: string[] = [];
    const leaks = createLeakLedger();

    const result = await sweepEnvironmentServers({
      provider,
      leaks,
      ...ENV,
      onProgress: (message) => progress.push(message),
    });

    expect(progress).toEqual([
      'Deleting surviving server: proj-e2-primary-new',
      'Deleting surviving server: proj-e2-standby-new',
    ]);
    expect(result.deleted).toEqual(['proj-e2-primary-new']);
    expect(leaks.entries.map((e) => e.resource)).toEqual([
      `proj-e2-standby-new (id s-2, ${region})`,
    ]);
  });

  it("a server named like this environment's is ours by its label, as on Hetzner", async () => {
    const provider = new VultrProvider('t');
    vi.spyOn(provider, 'listServersDetailed').mockResolvedValue({
      items: [
        { id: 's-3', label: 'proj-e2-primary-new', region: 'ewr', tags: [] },
        { id: 's-4', label: 'proj-e3-primary-new', region: 'ewr', tags: [] },
      ],
      complete: true,
    });
    const deleteServer = vi.spyOn(provider, 'deleteServer').mockResolvedValue(true);

    await sweepEnvironmentServers({ provider, leaks: createLeakLedger(), ...ENV });

    expect(deleteServer).toHaveBeenCalledExactlyOnceWith('s-3', {
      waitUntilGone: true,
      onLeftover: expect.any(Function),
    });
  });
});
