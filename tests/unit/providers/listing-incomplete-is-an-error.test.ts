import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A key or size lookup that did not read its whole listing is an error,
 * never "not found".
 *
 * Each provider's page walk answers `complete: false` when a page failed or
 * the walk reached its page guard. The lookups below used to read that short
 * list as the whole account. createSSHKey on Linode, Vultr and Scaleway then
 * created the key again: those APIs take the same key material twice, so the
 * account kept a second key that destroy never derives (the leak Linode's
 * material dedupe was written for). The resolvers said the key or the size
 * did not exist when it was on a page they never read.
 *
 * Hetzner is not in the table: its API refuses a second key with the same
 * name or the same material, so a create off a short list fails there with
 * that refusal and leaves nothing behind.
 */

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
  };
});

import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';

const MATERIAL = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBody';
const PROJECT_ID = '11111111-2222-3333-4444-555555555555';
const json = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** Serve `page` for every GET and record each request as "METHOD url". */
function serve(page: () => unknown) {
  const calls: string[] = [];
  fetchWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (method !== 'GET') return json({ id: 99, ssh_key: { id: 99 } });
    return page();
  });
  return { calls, writes: () => calls.filter((c) => !c.startsWith('GET')) };
}

beforeEach(() => {
  fetchWithRetryMock.mockReset();
  vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', PROJECT_ID);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** One page of other people's keys that says another page follows, per wire shape. */
const dedupers: Record<
  string,
  { make: () => { createSSHKey: (n: string, k: string) => Promise<unknown> }; more: () => unknown }
> = {
  linode: {
    make: () => new LinodeProvider('tok'),
    more: () => ({ data: [{ id: 1, label: 'other', ssh_key: 'ssh-ed25519 Other' }], pages: 999 }),
  },
  vultr: {
    make: () => new VultrProvider('tok'),
    more: () => ({
      ssh_keys: [{ id: 'a', name: 'other', ssh_key: 'ssh-ed25519 Other' }],
      meta: { links: { next: 'cursor' } },
    }),
  },
  scaleway: {
    make: () => new ScalewayProvider('tok'),
    // Scaleway's walk goes on while pages come back full.
    more: () => ({
      ssh_keys: Array.from({ length: 100 }, (_, i) => ({
        id: `k${i}`,
        name: 'other',
        public_key: 'ssh-ed25519 Other',
        project_id: PROJECT_ID,
      })),
    }),
  },
};

describe('createSSHKey creates nothing off a key listing it did not read whole', () => {
  for (const [id, { make, more }] of Object.entries(dedupers)) {
    it(`${id}: a failed listing is an error, and no key is created`, async () => {
      const { writes } = serve(() => json({}, 503));
      await expect(make().createSSHKey('scale-key', MATERIAL)).rejects.toThrow(
        /SSH key listing could not be read whole \(HTTP 503\)/,
      );
      expect(writes()).toEqual([]);
    });

    it(`${id}: a listing longer than the page guard is an error, and no key is created`, async () => {
      const { calls, writes } = serve(() => json(more()));
      await expect(make().createSSHKey('scale-key', MATERIAL)).rejects.toThrow(
        /SSH key listing could not be read whole \(it stopped early\)/,
      );
      expect(calls).toHaveLength(20);
      expect(writes()).toEqual([]);
    });
  }
});

describe('a lookup that reached its page guard does not answer "not found"', () => {
  it('linode: resolving a key label to its material', async () => {
    serve(() => json(dedupers.linode.more()));
    const failed = await new LinodeProvider('tok')
      ._resolveSshKeyMaterial('deploy-key')
      .catch((err: Error) => err);
    expect(failed.message).toBe(
      'Linode ssh key listing incomplete while resolving "deploy-key" to key material',
    );
  });

  it('digitalocean: resolving a key name to its id', async () => {
    serve(() => json({ ssh_keys: [{ id: 1, name: 'other' }], links: { pages: { next: 'more' } } }));
    const failed = await new DigitalOceanProvider('tok')
      ._resolveSshKeyId('deploy-key')
      .catch((err: Error) => err);
    expect(failed.message).toBe(
      'DigitalOcean ssh key listing incomplete while resolving "deploy-key" to an ID',
    );
  });

  it('digitalocean: reading a size', async () => {
    serve(() => json({ sizes: [{ slug: 'other' }], links: { pages: { next: 'more' } } }));
    await expect(new DigitalOceanProvider('tok').getServerType('s-2vcpu-4gb')).rejects.toThrow(
      'Failed to fetch server type "s-2vcpu-4gb": listing incomplete',
    );
  });
});
