/**
 * A lookup or a delete by name never mistakes an error for "gone" or "not
 * found", on every provider.
 *
 * Before: findFirewallByName answered null for an error status on Hetzner,
 * DigitalOcean, Linode and Vultr (a short listing read as "no such firewall"),
 * so destroy skipped a live firewall and an operator push skipped an env it
 * thought undeployed. deleteFirewallByName counted a refused DELETE (403, 409,
 * 500) as "not found", and deleteSSHKeyByName answered false for an unreadable
 * listing or a refused DELETE, which destroy printed as "SSH key not found".
 * Now an unreadable listing throws and a refused DELETE surfaces (apiError on
 * the firewall, a throw on the key). Only a 404 or a 2xx means gone.
 *
 * Each provider is driven against a fake API by a table row; the census at
 * the bottom walks every provider class and fails on a find or a delete by
 * name that has no row (or, for the ones tested elsewhere, no named test).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => ({
  ...((await orig()) as object),
  fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
}));

import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import {
  inTestProject,
  SCALEWAY_TEST_PROJECT,
  stubScalewayProject,
} from '../../_shared/scaleway-project.js';

const FW = 'proj-prod-firewall';
const KEY = 'proj-prod-key';

const json = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});
const fail = (status: number) => json({}, status);

/** What a fake account does on one request: a response, or undefined for "not mine". */
type Route = (url: string, method: string) => ReturnType<typeof json> | undefined;

type World = {
  /** The firewall listing: 'ok' lists the firewall; a number fails it with that status. */
  firewalls: 'ok' | number;
  /** The SSH key listing, likewise. */
  keys: 'ok' | number;
  /** The listing's second page fails with this status (providers that page by name only: none). */
  secondPageFails?: number;
  /** What a DELETE of the firewall or the key answers. */
  deleteStatus: number;
};

type Row = {
  name: string;
  make: () => {
    findFirewallByName: (n: string) => Promise<unknown>;
    deleteFirewallByName: (n: string) => Promise<{
      deleted: boolean;
      everExisted: boolean;
      apiError: Error | null;
    }>;
    deleteSSHKeyByName: (n: string) => Promise<boolean>;
  };
  /** Whether a listing page can be followed by a failing second page. */
  pages: boolean;
  route: (w: World) => Route;
  /** Hetzner retries a delete for 30 s before it gives up. */
  polls?: boolean;
};

const listAnswer = (state: 'ok' | number, body: unknown) =>
  state === 'ok' ? json(body) : fail(state);

const rows: Row[] = [
  {
    name: 'Hetzner',
    make: () => new HetznerProvider('tok'),
    pages: false,
    polls: true,
    route: (w) => (url, method) => {
      if (/\/firewalls\/7$/.test(url) && method === 'DELETE') return fail(w.deleteStatus);
      // Hetzner filters by name itself.
      if (/\/firewalls\?name=/.test(url)) {
        const asked = new URL(url).searchParams.get('name');
        const listed = asked === FW ? [{ id: 7, name: FW, applied_to: [] }] : [];
        return listAnswer(w.firewalls, { firewalls: listed });
      }
      if (/\/ssh_keys\/9$/.test(url) && method === 'DELETE') return fail(w.deleteStatus);
      if (/\/ssh_keys\?name=/.test(url)) {
        const asked = new URL(url).searchParams.get('name');
        return listAnswer(w.keys, { ssh_keys: asked === KEY ? [{ id: 9, name: KEY }] : [] });
      }
    },
  },
  {
    name: 'DigitalOcean',
    make: () => new DigitalOceanProvider('tok'),
    pages: true,
    route: (w) => (url, method) => {
      const page = Number(new URL(url).searchParams.get('page'));
      const next = w.secondPageFails && page === 1 ? { pages: { next: 'x' } } : {};
      if (w.secondPageFails && page === 2) return fail(w.secondPageFails);
      if (/\/firewalls\/7$/.test(url) && method === 'DELETE') return fail(w.deleteStatus);
      if (/\/firewalls\?/.test(url)) {
        const rowsOnPage = w.secondPageFails ? [] : [{ id: 7, name: FW }];
        return listAnswer(w.firewalls, { firewalls: rowsOnPage, links: next });
      }
      if (/\/account\/keys\/9$/.test(url)) {
        return method === 'DELETE' ? fail(w.deleteStatus) : fail(404);
      }
      if (/\/account\/keys\?/.test(url)) {
        const rowsOnPage = w.secondPageFails ? [] : [{ id: 9, name: KEY }];
        return listAnswer(w.keys, { ssh_keys: rowsOnPage, links: next });
      }
    },
  },
  {
    name: 'Linode',
    make: () => new LinodeProvider('tok'),
    pages: true,
    route: (w) => (url, method) => {
      const page = Number(new URL(url).searchParams.get('page'));
      const pages = w.secondPageFails ? 2 : 1;
      if (w.secondPageFails && page === 2) return fail(w.secondPageFails);
      if (/\/networking\/firewalls\/7$/.test(url) && method === 'DELETE') {
        return fail(w.deleteStatus);
      }
      if (/\/networking\/firewalls\?/.test(url)) {
        const data = w.secondPageFails ? [] : [{ id: 7, label: FW }];
        return listAnswer(w.firewalls, { data, page, pages });
      }
      if (/\/profile\/sshkeys\/9$/.test(url) && method === 'DELETE') return fail(w.deleteStatus);
      if (/\/profile\/sshkeys\?/.test(url)) {
        const data = w.secondPageFails ? [] : [{ id: 9, label: KEY }];
        return listAnswer(w.keys, { data, page, pages });
      }
    },
  },
  {
    name: 'Vultr',
    make: () => new VultrProvider('tok'),
    pages: true,
    route: (w) => (url, method) => {
      const second = new URL(url).searchParams.has('cursor');
      const next = w.secondPageFails && !second ? 'c2' : '';
      if (w.secondPageFails && second) return fail(w.secondPageFails);
      if (/\/firewalls\/g1\/rules/.test(url)) {
        return json({ firewall_rules: [], meta: { links: { next: '' } } });
      }
      if (/\/firewalls\/g1$/.test(url) && method === 'DELETE') return fail(w.deleteStatus);
      if (/\/firewalls\?/.test(url)) {
        const groups = w.secondPageFails ? [] : [{ id: 'g1', description: FW }];
        return listAnswer(w.firewalls, { firewall_groups: groups, meta: { links: { next } } });
      }
      if (/\/ssh-keys\/k1$/.test(url) && method === 'DELETE') return fail(w.deleteStatus);
      if (/\/ssh-keys\?/.test(url)) {
        const keys = w.secondPageFails ? [] : [{ id: 'k1', name: KEY }];
        return listAnswer(w.keys, { ssh_keys: keys, meta: { links: { next } } });
      }
    },
  },
  {
    name: 'Scaleway',
    make: () => new ScalewayProvider('tok'),
    pages: false,
    route: (w) => (url, method) => {
      if (/\/security_groups\/sg-1$/.test(url) && method === 'DELETE') return fail(w.deleteStatus);
      if (/\/security_groups\/sg-1\/rules/.test(url)) return json({ rules: [] });
      if (/\/security_groups\?name=/.test(url)) {
        const inParis = /zones\/fr-par-1\//.test(url);
        if (w.firewalls !== 'ok') return fail(w.firewalls);
        return json({
          security_groups: inParis ? inTestProject([{ id: 'sg-1', name: FW }]) : [],
        });
      }
      if (/\/iam\/v1alpha1\/ssh-keys\/k1$/.test(url) && method === 'DELETE') {
        return fail(w.deleteStatus);
      }
      if (/\/iam\/v1alpha1\/ssh-keys\?/.test(url)) {
        return listAnswer(w.keys, {
          ssh_keys: [{ id: 'k1', name: KEY, project_id: SCALEWAY_TEST_PROJECT }],
        });
      }
    },
  },
];

function api(row: Row, world: Partial<World>) {
  const w: World = { firewalls: 'ok', keys: 'ok', deleteStatus: 204, ...world };
  const route = row.route(w);
  const calls: { method: string; url: string }[] = [];
  fetchWithRetryMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, url });
    const answer = route(url, method);
    if (!answer) throw new Error(`unexpected ${method} ${url}`);
    return answer;
  });
  return { deletes: () => calls.filter((c) => c.method === 'DELETE').map((c) => c.url) };
}

/** Run a delete that may poll (Hetzner) to its end on a fake clock. */
async function settle<T>(row: Row, run: Promise<T>): Promise<T> {
  if (row.polls) await vi.advanceTimersByTimeAsync(60_000);
  return run;
}

beforeEach(() => {
  fetchWithRetryMock.mockReset();
  stubScalewayProject();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe.each(rows)('$name: lookups and deletes by name', (row) => {
  describe('findFirewallByName', () => {
    it('finds the firewall on a whole listing, and answers null for a whole listing without it', async () => {
      api(row, {});
      expect(await row.make().findFirewallByName(FW)).toMatchObject({});
      api(row, {});
      expect(await row.make().findFirewallByName('someone-elses-firewall')).toBeNull();
    });

    it.each([403, 500])('throws, not null, when the listing answers %i', async (status) => {
      api(row, { firewalls: status });
      await expect(row.make().findFirewallByName(FW)).rejects.toThrow();
    });

    it.runIf(row.pages)('throws, not null, when a later page of the walk fails', async () => {
      api(row, { secondPageFails: 500 });
      await expect(row.make().findFirewallByName(FW)).rejects.toThrow();
    });
  });

  describe('deleteFirewallByName', () => {
    it('deletes it, and a 404 on the DELETE is gone too', async () => {
      for (const deleteStatus of [204, 404]) {
        const { deletes } = api(row, { deleteStatus });
        const result = await settle(row, row.make().deleteFirewallByName(FW));
        expect(result).toEqual({ deleted: true, everExisted: true, apiError: null });
        expect(deletes()).toHaveLength(1);
      }
    });

    it.each([403, 409, 500])(
      'reports a DELETE the provider answers %i as apiError, never "not found"',
      async (deleteStatus) => {
        // Hetzner reads a 409 as "still attached" and retries until its budget.
        api(row, { deleteStatus });
        const result = await settle(row, row.make().deleteFirewallByName(FW));
        expect(result.deleted).toBe(false);
        expect(result.everExisted).toBe(true);
        expect(result.apiError).toBeInstanceOf(Error);
      },
    );

    it('reports an unreadable listing as apiError, never "not found"', async () => {
      api(row, { firewalls: 500 });
      const result = await settle(row, row.make().deleteFirewallByName(FW));
      expect(result.deleted).toBe(false);
      expect(result.apiError).toBeInstanceOf(Error);
    });
  });

  describe('deleteSSHKeyByName', () => {
    it('deletes it, and a 404 on the DELETE is gone too', async () => {
      for (const deleteStatus of [204, 404]) {
        api(row, { deleteStatus });
        expect(await row.make().deleteSSHKeyByName(KEY)).toBe(true);
      }
    });

    it('answers false only for a whole listing without the key', async () => {
      api(row, {});
      expect(await row.make().deleteSSHKeyByName('someone-elses-key')).toBe(false);
    });

    it.each([403, 500])('throws, not false, when the listing answers %i', async (status) => {
      const { deletes } = api(row, { keys: status });
      await expect(row.make().deleteSSHKeyByName(KEY)).rejects.toThrow();
      expect(deletes()).toEqual([]);
    });

    it.runIf(row.pages)('throws, not false, when a later page of the walk fails', async () => {
      api(row, { secondPageFails: 500 });
      await expect(row.make().deleteSSHKeyByName(KEY)).rejects.toThrow();
    });

    it.each([403, 409, 500])(
      'throws, not true or false, when the provider answers the DELETE %i',
      async (deleteStatus) => {
        api(row, { deleteStatus });
        // DigitalOcean retries a 404 only; its other refusals are 'stuck' at once.
        await expect(row.make().deleteSSHKeyByName(KEY)).rejects.toThrow();
      },
    );
  });
});

/**
 * The census: every find and delete by name on every provider class has an
 * error-case test. The rows above cover findFirewallByName,
 * deleteFirewallByName and deleteSSHKeyByName for all five providers; the
 * others name the file that covers them, which must exist and mention the
 * method.
 */
describe('census: every find or delete by name has an error case', () => {
  const COVERED_ABOVE = ['findFirewallByName', 'deleteFirewallByName', 'deleteSSHKeyByName'];
  const ELSEWHERE: Record<string, string> = {
    findServersByName: 'tests/unit/providers/find-servers-strict.test.ts',
    deleteNetworkByName: 'tests/unit/providers/vpc-delete-partial-listing.test.ts',
  };

  const byName = /^(find\w*ByName|delete\w*ByName)$/;
  const methodsOf = (Provider: { prototype: object }) =>
    Object.getOwnPropertyNames(Provider.prototype).filter((m) => byName.test(m));

  it('the table has a row for every provider class', () => {
    const named = (P: unknown) => (P as { NAME: string }).NAME;
    expect(rows.map((r) => named(r.make().constructor)).sort()).toEqual(
      Object.values(PROVIDERS).map(named).sort(),
    );
  });

  it.each(Object.entries(PROVIDERS))('%s: no find or delete by name lacks a test', (_id, P) => {
    for (const method of methodsOf(P)) {
      if (COVERED_ABOVE.includes(method)) continue;
      const file = ELSEWHERE[method];
      expect(file, `${method} has no error-case test registered`).toBeDefined();
      expect(readFileSync(join(process.cwd(), file), 'utf8')).toContain(method);
    }
  });
});
