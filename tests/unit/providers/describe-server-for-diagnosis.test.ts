/**
 * describeServerForDiagnosis: what each provider says about a server that
 * never joined its cluster, for the failure log (node-join.js). Read-only
 * GETs, one attempt each under a 5 s abort, never fetchWithRetry: a failure
 * report must not hang on the API it describes, nor write to it.
 *
 * perf run 45922250720: the rig was destroyed before anyone read Hetzner's
 * status and actions for the database server that never came up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', () => ({
  fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
}));

import { BaseProvider, SERVER_VIEW_EVENTS } from '../../../src/lib/providers/base.js';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';

type Answer = { status?: number; body?: unknown };
const ok = (body: unknown): Answer => ({ status: 200, body });

let fetchSpy: ReturnType<typeof vi.spyOn>;
let timeoutSpy: ReturnType<typeof vi.spyOn>;

/** Answer each request by its URL (path and query, under API_BASE). */
function answer(base: string, routes: Record<string, Answer | (() => Answer)>) {
  fetchSpy.mockImplementation(async (url: string | URL) => {
    const key = String(url).slice(base.length);
    const route = routes[key];
    if (!route) throw new Error(`unexpected request ${key}`);
    const a = typeof route === 'function' ? route() : route;
    return {
      ok: (a.status ?? 200) < 400,
      status: a.status ?? 200,
      json: async () => a.body,
    } as Response;
  });
}

/** Every request was a GET (no method, no body) under the 5 s abort, never retried. */
function expectReadOnly(calls: number) {
  expect(fetchSpy).toHaveBeenCalledTimes(calls);
  for (const [, init] of fetchSpy.mock.calls) {
    const opts = (init ?? {}) as RequestInit;
    expect(opts.method ?? 'GET').toBe('GET');
    expect(opts.body).toBeUndefined();
    expect(opts.signal).toBeDefined();
  }
  expect(timeoutSpy).toHaveBeenCalledWith(5000);
  expect(fetchWithRetryMock).not.toHaveBeenCalled();
}

beforeEach(() => {
  fetchSpy = vi.spyOn(global, 'fetch');
  timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
  fetchWithRetryMock.mockClear();
});

afterEach(() => {
  fetchSpy.mockRestore();
  timeoutSpy.mockRestore();
});

describe('HetznerProvider.describeServerForDiagnosis', () => {
  const base = HetznerProvider.API_BASE;
  const server = {
    id: 4242,
    name: 'proj-ci4-db',
    status: 'running',
    created: '2026-11-27T02:32:10+00:00',
    datacenter: { name: 'nbg1-dc3', location: { name: 'nbg1' } },
    server_type: { id: 109, name: 'cx33', cores: 4, memory: 8, disk: 80 },
    public_net: {
      ipv4: { id: 51, ip: '167.233.172.157', blocked: false, dns_ptr: 'static.example' },
      ipv6: { id: 52, ip: '2a01:4f8:1c1e::/64', blocked: false, dns_ptr: [] },
      floating_ips: [],
      firewalls: [{ id: 7, status: 'applied' }],
    },
    private_net: [
      { network: 4711, ip: '10.0.1.2', alias_ips: [], mac_address: '86:00:00:2a:7d:e0' },
    ],
  };

  it('the server, and its actions newest first with their errors', async () => {
    answer(base, {
      '/servers/4242': ok({ server }),
      [`/servers/4242/actions?sort=started:desc&per_page=${SERVER_VIEW_EVENTS}`]: ok({
        actions: [
          {
            command: 'create_server',
            status: 'success',
            started: '2026-11-27T02:32:10+00:00',
            finished: '2026-11-27T02:32:42+00:00',
            error: null,
          },
          {
            command: 'start_server',
            status: 'error',
            started: '2026-11-27T02:32:43+00:00',
            finished: '2026-11-27T02:33:00+00:00',
            error: { code: 'server_error', message: 'boot failed' },
          },
        ],
      }),
    });
    const view = await new HetznerProvider('t').describeServerForDiagnosis(4242);
    expect(view).toEqual({
      id: 4242,
      name: 'proj-ci4-db',
      status: 'running',
      created: '2026-11-27T02:32:10+00:00',
      location: 'nbg1-dc3',
      plan: 'cx33',
      publicIp: '167.233.172.157',
      privateIp: '10.0.1.2',
      events: [
        {
          action: 'start_server',
          status: 'error',
          started: '2026-11-27T02:32:43+00:00',
          finished: '2026-11-27T02:33:00+00:00',
          error: 'server_error: boot failed',
        },
        {
          action: 'create_server',
          status: 'success',
          started: '2026-11-27T02:32:10+00:00',
          finished: '2026-11-27T02:32:42+00:00',
          error: null,
        },
      ],
    });
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ headers: { Authorization: 'Bearer t' } });
    expectReadOnly(2);
  });

  it('a server on no private network has no private address, and no public one is null too', async () => {
    answer(base, {
      '/servers/4242': ok({
        server: { ...server, public_net: { ipv4: null, ipv6: null }, private_net: [] },
      }),
      [`/servers/4242/actions?sort=started:desc&per_page=${SERVER_VIEW_EVENTS}`]: ok({
        actions: [],
      }),
    });
    const view = await new HetznerProvider('t').describeServerForDiagnosis(4242);
    expect(view).toMatchObject({ publicIp: null, privateIp: null });
    expectReadOnly(2);
  });

  it('actions it cannot read leave the status, with the reason', async () => {
    answer(base, {
      '/servers/4242': ok({ server }),
      [`/servers/4242/actions?sort=started:desc&per_page=${SERVER_VIEW_EVENTS}`]: { status: 403 },
    });
    const view = await new HetznerProvider('t').describeServerForDiagnosis(4242);
    expect(view.status).toBe('running');
    expect(view.events).toEqual([]);
    expect(view.eventsError).toBe('Hetzner Cloud answered HTTP 403 for /servers/4242/actions');
  });

  it('a server it cannot read throws, with the status code', async () => {
    answer(base, {
      '/servers/4242': { status: 404 },
      [`/servers/4242/actions?sort=started:desc&per_page=${SERVER_VIEW_EVENTS}`]: ok({
        actions: [],
      }),
    });
    await expect(new HetznerProvider('t').describeServerForDiagnosis(4242)).rejects.toMatchObject({
      status: 404,
      message: 'Hetzner Cloud answered HTTP 404 for /servers/4242',
    });
  });
});

describe('DigitalOceanProvider.describeServerForDiagnosis', () => {
  it('the droplet, and its actions', async () => {
    answer(DigitalOceanProvider.API_BASE, {
      '/droplets/77': ok({
        droplet: {
          id: 77,
          name: 'proj-ci4-db',
          status: 'new',
          created_at: '2026-11-27T02:32:10Z',
          region: { slug: 'nyc3' },
          size_slug: 's-2vcpu-4gb',
          // DigitalOcean lists the VPC address first as often as not.
          networks: {
            v4: [
              { ip_address: '10.116.0.3', netmask: '255.255.240.0', gateway: '', type: 'private' },
              {
                ip_address: '159.89.40.7',
                netmask: '255.255.240.0',
                gateway: '159.89.32.1',
                type: 'public',
              },
            ],
            v6: [],
          },
        },
      }),
      [`/droplets/77/actions?per_page=${SERVER_VIEW_EVENTS}`]: ok({
        actions: [
          {
            type: 'create',
            status: 'errored',
            started_at: '2026-11-27T02:32:10Z',
            completed_at: '2026-11-27T02:35:10Z',
          },
        ],
      }),
    });
    const view = await new DigitalOceanProvider('t').describeServerForDiagnosis(77);
    expect(view).toEqual({
      id: 77,
      name: 'proj-ci4-db',
      status: 'new',
      created: '2026-11-27T02:32:10Z',
      location: 'nyc3',
      plan: 's-2vcpu-4gb',
      publicIp: '159.89.40.7',
      privateIp: '10.116.0.3',
      events: [
        {
          action: 'create',
          status: 'errored',
          started: '2026-11-27T02:32:10Z',
          finished: '2026-11-27T02:35:10Z',
          error: 'the action errored',
        },
      ],
    });
    expectReadOnly(2);
  });
});

describe('LinodeProvider.describeServerForDiagnosis', () => {
  // GET /linode/instances/{id} lists the public IPv4 first in `ipv4`; a VPC
  // address is not in it. GET /linode/instances/{id}/ips lists it under
  // `ipv4.vpc` (Linode API, get-linode-ips; linodego InstanceIPv4Response.VPC).
  const instance = {
    id: 9001,
    label: 'proj-ci4-db',
    status: 'provisioning',
    created: '2026-11-27T02:32:10',
    region: 'us-ord',
    type: 'g6-standard-2',
    ipv4: ['172.105.12.34'],
    ipv6: '2600:3c06::f03c:95ff:fe12:3456/128',
  };
  const ips = {
    ipv4: {
      public: [{ address: '172.105.12.34', type: 'ipv4', public: true, linode_id: 9001 }],
      private: [],
      shared: [],
      reserved: [],
      vpc: [
        {
          address: '10.0.1.3',
          address_range: null,
          vpc_id: 123,
          subnet_id: 456,
          config_id: 789,
          interface_id: 1011,
          linode_id: 9001,
          active: true,
          nat_1_1: null,
          gateway: '10.0.1.1',
          prefix: 24,
          subnet_mask: '255.255.255.0',
          region: 'us-ord',
        },
      ],
    },
    ipv6: { slaac: null, link_local: null, global: [] },
  };

  it("the instance, its VPC address, and the account's events for it", async () => {
    answer(LinodeProvider.API_BASE, {
      '/linode/instances/9001': ok(instance),
      '/linode/instances/9001/ips': ok(ips),
      '/account/events?page_size=25': ok({
        data: [
          {
            action: 'linode_boot',
            status: 'failed',
            created: '2026-11-27T02:33:10',
            message: 'host unavailable',
          },
          { action: 'linode_create', status: 'finished', created: '2026-11-27T02:32:10' },
        ],
      }),
    });
    const view = await new LinodeProvider('t').describeServerForDiagnosis('9001');
    expect(view).toMatchObject({
      id: 9001,
      name: 'proj-ci4-db',
      status: 'provisioning',
      location: 'us-ord',
      plan: 'g6-standard-2',
      publicIp: '172.105.12.34',
      privateIp: '10.0.1.3',
      events: [
        { action: 'linode_boot', status: 'failed', error: 'host unavailable' },
        { action: 'linode_create', status: 'finished', error: null },
      ],
    });
    expect(view.privateIpNote).toBeUndefined();
    // The events are filtered to this instance, newest first.
    const eventsCall = fetchSpy.mock.calls.find(([u]) => String(u).includes('/account/events'));
    expect(eventsCall).toBeDefined();
    const init = (eventsCall as [string, RequestInit])[1];
    const filter = JSON.parse((init.headers as Record<string, string>)['X-Filter']);
    expect(filter).toEqual({
      'entity.id': 9001,
      'entity.type': 'linode',
      '+order_by': 'created',
      '+order': 'desc',
    });
    expectReadOnly(3);
  });

  it('a token without the events scope still gets the status', async () => {
    answer(LinodeProvider.API_BASE, {
      '/linode/instances/9001': ok({ id: 9001, label: 'x', status: 'running' }),
      '/linode/instances/9001/ips': ok(ips),
      '/account/events?page_size=25': { status: 401 },
    });
    const view = await new LinodeProvider('t').describeServerForDiagnosis('9001');
    expect(view.status).toBe('running');
    expect(view.eventsError).toBe('Linode answered HTTP 401 for /account/events');
  });

  it('addresses it cannot read leave the status, with the reason', async () => {
    answer(LinodeProvider.API_BASE, {
      '/linode/instances/9001': ok(instance),
      '/linode/instances/9001/ips': { status: 403 },
      '/account/events?page_size=25': ok({ data: [] }),
    });
    const view = await new LinodeProvider('t').describeServerForDiagnosis('9001');
    expect(view).toMatchObject({ status: 'provisioning', publicIp: '172.105.12.34' });
    expect(view.privateIp).toBeNull();
    expect(view.privateIpNote).toBe('Linode answered HTTP 403 for /linode/instances/9001/ips');
  });

  it('an instance on no VPC has no private address', async () => {
    answer(LinodeProvider.API_BASE, {
      '/linode/instances/9001': ok(instance),
      '/linode/instances/9001/ips': ok({ ipv4: { ...ips.ipv4, vpc: [] } }),
      '/account/events?page_size=25': ok({ data: [] }),
    });
    const view = await new LinodeProvider('t').describeServerForDiagnosis('9001');
    expect(view.privateIp).toBeNull();
    expect(view.privateIpNote).toBeUndefined();
  });
});

describe('VultrProvider.describeServerForDiagnosis', () => {
  it('the instance only: its API keeps no event history', async () => {
    answer(VultrProvider.API_BASE, {
      '/instances/abc-123': ok({
        instance: {
          id: 'abc-123',
          label: 'proj-ci4-db',
          status: 'active',
          power_status: 'running',
          server_status: 'installingbooting',
          date_created: '2026-11-27T02:32:10+00:00',
          region: 'ewr',
          plan: 'vc2-4c-8gb',
          main_ip: '137.220.58.74',
          internal_ip: '10.1.96.4',
          v6_main_ip: '2001:19f0:5c01:1234:5400:05ff:fe12:3456',
          vpc_id: '',
          // Never part of the view, and so never logged.
          default_password: 'Zq9-not-a-real-password',
          kvm: 'https://my.vultr.com/subs/vps/novnc/api.php?data=kvm-token-not-real',
        },
      }),
    });
    const view = await new VultrProvider('t').describeServerForDiagnosis('abc-123');
    expect(view).toEqual({
      id: 'abc-123',
      name: 'proj-ci4-db',
      status: 'installingbooting',
      detail: 'power running, subscription active',
      created: '2026-11-27T02:32:10+00:00',
      location: 'ewr',
      plan: 'vc2-4c-8gb',
      publicIp: '137.220.58.74',
      privateIp: '10.1.96.4',
      events: [],
      eventsNote: "Vultr's API keeps no event history for an instance",
    });
    expect(JSON.stringify(view)).not.toMatch(/Zq9-not-a-real-password|kvm-token-not-real/);
    expectReadOnly(1);
  });

  it('an address Vultr has not assigned yet reads as none: its 0.0.0.0 placeholder and an empty internal_ip', async () => {
    answer(VultrProvider.API_BASE, {
      '/instances/abc-123': ok({
        instance: {
          id: 'abc-123',
          label: 'proj-ci4-db',
          status: 'pending',
          power_status: 'stopped',
          server_status: 'none',
          main_ip: '0.0.0.0',
          internal_ip: '',
        },
      }),
    });
    const view = await new VultrProvider('t').describeServerForDiagnosis('abc-123');
    expect(view).toMatchObject({ publicIp: null, privateIp: null });
  });
});

describe('ScalewayProvider.describeServerForDiagnosis', () => {
  const server = {
    id: 'srv-1',
    name: 'proj-ci4-db',
    state: 'starting',
    state_detail: 'provisioning node',
    creation_date: '2026-11-27T02:32:10Z',
    zone: 'nl-ams-1',
    commercial_type: 'DEV1-M',
    // Routed-IP era: the flexible IPs, and the Private Network NIC, which
    // carries no address (IPAM holds it: ipam_ip_ids).
    public_ip: null,
    public_ips: [
      { id: 'ip-6', address: '2001:bc8:1640::1', family: 'inet6', dynamic: false },
      { id: 'ip-4', address: '51.15.200.7', family: 'inet', dynamic: false },
    ],
    private_nics: [
      {
        id: 'nic-1',
        private_network_id: 'pn-1',
        server_id: 'srv-1',
        mac_address: '02:00:00:12:34:56',
        state: 'available',
        zone: 'nl-ams-1',
        ipam_ip_ids: ['ipam-1', 'ipam-2'],
      },
    ],
  };

  it('finds the zone that has the server, one read per zone', async () => {
    answer(ScalewayProvider.API_BASE, {
      '/instance/v1/zones/fr-par-1/servers/srv-1': { status: 404 },
      '/instance/v1/zones/fr-par-2/servers/srv-1': { status: 404 },
      '/instance/v1/zones/nl-ams-1/servers/srv-1': ok({ server }),
      '/instance/v1/zones/nl-ams-2/servers/srv-1': { status: 404 },
    });
    const provider = new ScalewayProvider('t');
    const view = await provider.describeServerForDiagnosis('srv-1');
    expect(view).toEqual({
      id: 'srv-1',
      name: 'proj-ci4-db',
      status: 'starting',
      detail: 'provisioning node',
      created: '2026-11-27T02:32:10Z',
      location: 'nl-ams-1',
      plan: 'DEV1-M',
      publicIp: '51.15.200.7',
      privateIp: null,
      privateIpNote: "Scaleway's server read carries no private address; its IPAM API holds it",
      events: [],
      eventsNote: "Scaleway's Instance API keeps no event history for a server",
    });
    expectReadOnly(3);
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ headers: { 'X-Auth-Token': 't' } });
    // The zone is remembered: a second read goes straight there.
    fetchSpy.mockClear();
    await provider.describeServerForDiagnosis('srv-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('a refusal that is not a 404 stops the walk and is reported', async () => {
    answer(ScalewayProvider.API_BASE, {
      '/instance/v1/zones/fr-par-1/servers/srv-1': { status: 403 },
    });
    await expect(new ScalewayProvider('t').describeServerForDiagnosis('srv-1')).rejects.toThrow(
      /HTTP 403/,
    );
  });

  it('no zone has it', async () => {
    answer(
      ScalewayProvider.API_BASE,
      Object.fromEntries(
        ScalewayProvider._zones().map((z) => [
          `/instance/v1/zones/${z}/servers/srv-1`,
          { status: 404 },
        ]),
      ),
    );
    await expect(new ScalewayProvider('t').describeServerForDiagnosis('srv-1')).rejects.toThrow(
      'no Scaleway zone has the server srv-1',
    );
  });
});

describe('BaseProvider.describeServerForDiagnosis', () => {
  it('a provider without it says so, and reads nothing', async () => {
    class NoView extends BaseProvider {
      static NAME = 'Example Cloud';
    }
    await expect(new NoView('t').describeServerForDiagnosis(1)).rejects.toThrow(
      /Example Cloud has no read of a server's own status/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// describeVolumeForDiagnosis: the provider's view of the db volume, read only
// when the provider refused to attach it (VolumeAttachRefusedError; Vultr
// runs 45940611622 and 45966805225)
// ---------------------------------------------------------------------------

describe('VultrProvider.describeVolumeForDiagnosis', () => {
  // GET /v2/blocks/{block-id}, the API reference's response shape.
  const block = {
    id: 'cb676a46-66fd-4dfb-b839-443f2e6c0b60',
    date_created: '2026-11-27T09:19:02+00:00',
    cost: 1,
    pending_charges: 0.02,
    status: 'active',
    size_gb: 10,
    region: 'ewr',
    attached_to_instance: '',
    attached_to_instance_ip: '',
    attached_to_instance_label: '',
    attached_to_instance_as_bd: false,
    label: 'pvc-d77e8ece45b54f59',
    mount_id: 'ewr-2f7a0c1d3e4b5a69',
    block_type: 'high_perf',
    os_id: 0,
    snapshot_id: '',
    bootable: false,
  };

  it('one read of the block, only its named fields', async () => {
    answer(VultrProvider.API_BASE, { [`/blocks/${block.id}`]: ok({ block }) });
    const view = await new VultrProvider('t').describeVolumeForDiagnosis(block.id);
    expect(view).toEqual({
      id: block.id,
      label: 'pvc-d77e8ece45b54f59',
      blockType: 'high_perf',
      region: 'ewr',
      sizeGb: 10,
      status: 'active',
      attachedToInstance: null,
      created: '2026-11-27T09:19:02+00:00',
    });
    expectReadOnly(1);
  });

  it('a block attached to an instance names it', async () => {
    answer(VultrProvider.API_BASE, {
      [`/blocks/${block.id}`]: ok({ block: { ...block, attached_to_instance: 'inst-9' } }),
    });
    const view = await new VultrProvider('t').describeVolumeForDiagnosis(block.id);
    expect(view?.attachedToInstance).toBe('inst-9');
  });

  it('a block it cannot read throws, with the status code', async () => {
    answer(VultrProvider.API_BASE, { [`/blocks/${block.id}`]: { status: 404 } });
    await expect(new VultrProvider('t').describeVolumeForDiagnosis(block.id)).rejects.toMatchObject(
      {
        status: 404,
        message: `Vultr answered HTTP 404 for /blocks/${block.id}`,
      },
    );
  });

  it('an id that is not a block id is never put in a path', async () => {
    await expect(
      new VultrProvider('t').describeVolumeForDiagnosis('../instances/x'),
    ).rejects.toThrow(/not a Vultr block storage id/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('BaseProvider.describeVolumeForDiagnosis', () => {
  it('null: not read, and nothing is fetched', async () => {
    class NoVolumeView extends BaseProvider {
      static NAME = 'Example Cloud';
    }
    await expect(new NoVolumeView('t').describeVolumeForDiagnosis('v-1')).resolves.toBeNull();
    for (const Class of [HetznerProvider, DigitalOceanProvider, LinodeProvider, ScalewayProvider]) {
      await expect(new Class('t').describeVolumeForDiagnosis('v-1')).resolves.toBeNull();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// The stall watch's read of a resizing instance (lib/iac/resize-stall.js):
// the same bounded GET, and only power and plan. The instance from run
// 46026681963 at 17:27Z: `power stopped`, still on vc2-1c-2gb.
describe('VultrProvider.readResizeState', () => {
  const id = 'bea05fc1-e5e1-4df9-ac87-1bfe8ea886c3';
  const instance = {
    id,
    label: 'proj-civ3-db',
    status: 'active',
    power_status: 'stopped',
    server_status: 'ok',
    region: 'ewr',
    plan: 'vc2-1c-2gb',
    main_ip: '144.202.9.194',
    default_password: 'Zq9-not-a-real-password',
    kvm: 'https://my.vultr.com/subs/vps/novnc/api.php?data=kvm-token-not-real',
  };

  it('a stopped instance reads as off, on the plan Vultr reports, in its own words', async () => {
    answer(VultrProvider.API_BASE, { [`/instances/${id}`]: ok({ instance }) });
    const state = await new VultrProvider('t').readResizeState(id);
    // Run 46026681963's stalled database server, field for field.
    expect(state).toEqual({
      poweredOn: false,
      plan: 'vc2-1c-2gb',
      detail: 'power_status stopped, status active, server_status ok',
    });
    expectReadOnly(1);
  });

  // Since run 46515843791 a running instance is also probed on its SSH port
  // (lib/tcp-answers.js; the seam stands in for the network here), so this
  // read gained `reachable` beside what it pinned before.
  it('`running` is powered on, and probed on its SSH port at its public address', async () => {
    answer(VultrProvider.API_BASE, {
      [`/instances/${id}`]: ok({
        instance: { ...instance, power_status: 'running', plan: 'vc2-4c-8gb' },
      }),
    });
    const answers = vi.fn(async () => true);
    await expect(new VultrProvider('t').readResizeState(id, { answers })).resolves.toEqual({
      poweredOn: true,
      plan: 'vc2-4c-8gb',
      detail: 'power_status running, status active, server_status ok',
      reachable: true,
    });
    expect(answers).toHaveBeenCalledExactlyOnceWith('144.202.9.194', 22);
    expectReadOnly(1);
  });

  it('a running instance that does not answer reads as unreachable (run 46515843791)', async () => {
    // The db at 22:43Z: running on its old plan, its SSH port timing out.
    answer(VultrProvider.API_BASE, {
      [`/instances/${id}`]: ok({
        instance: {
          ...instance,
          main_ip: '140.82.17.173',
          power_status: 'running',
          server_status: 'ok',
          plan: 'vc2-1c-2gb',
        },
      }),
    });
    const state = await new VultrProvider('t').readResizeState(id, { answers: async () => false });
    expect(state).toEqual({
      poweredOn: true,
      plan: 'vc2-1c-2gb',
      detail: 'power_status running, status active, server_status ok',
      reachable: false,
    });
  });

  it('a running instance with no public address is not probed: reachable is unknown', async () => {
    answer(VultrProvider.API_BASE, {
      [`/instances/${id}`]: ok({
        instance: { ...instance, power_status: 'running', main_ip: '0.0.0.0' },
      }),
    });
    const answers = vi.fn(async () => true);
    const state = await new VultrProvider('t').readResizeState(id, { answers });
    expect(state.reachable).toBeNull();
    expect(answers).not.toHaveBeenCalled();
  });

  it('a stopped or unknown instance is never probed', async () => {
    const answers = vi.fn(async () => true);
    for (const power_status of ['stopped', 'starting']) {
      answer(VultrProvider.API_BASE, {
        [`/instances/${id}`]: ok({ instance: { ...instance, power_status } }),
      });
      const state = await new VultrProvider('t').readResizeState(id, { answers });
      expect(state).not.toHaveProperty('reachable');
    }
    expect(answers).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['some other word', 'starting'],
  ])('a power state that is %s is unknown, not off', async (_label, power_status) => {
    answer(VultrProvider.API_BASE, {
      [`/instances/${id}`]: ok({
        instance: { ...instance, power_status, status: 'resizing', server_status: 'locked' },
      }),
    });
    const state = await new VultrProvider('t').readResizeState(id);
    expect(state.poweredOn).toBeNull();
    expect(state.plan).toBe('vc2-1c-2gb');
    expect(state.detail).toBe(
      typeof power_status === 'string' && power_status
        ? `power_status ${power_status}, status resizing, server_status locked`
        : 'status resizing, server_status locked',
    );
  });

  it('a plan that is not a string is no plan', async () => {
    answer(VultrProvider.API_BASE, {
      [`/instances/${id}`]: ok({ instance: { ...instance, plan: undefined } }),
    });
    await expect(new VultrProvider('t').readResizeState(id)).resolves.toMatchObject({
      poweredOn: false,
      plan: null,
    });
  });

  it('a read Vultr refuses throws, with the status code, for the watch to ignore', async () => {
    answer(VultrProvider.API_BASE, { [`/instances/${id}`]: { status: 500 } });
    await expect(new VultrProvider('t').readResizeState(id)).rejects.toMatchObject({
      status: 500,
    });
    expectReadOnly(1);
  });

  it('an id that is not an instance id is never put in a path', async () => {
    await expect(new VultrProvider('t').readResizeState('../blocks/x')).rejects.toThrow(
      /not a Vultr instance id/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a provider that does not watch resizes never reads one', async () => {
    for (const Class of [HetznerProvider, DigitalOceanProvider, LinodeProvider, ScalewayProvider]) {
      await expect(new Class('t').readResizeState('1')).rejects.toThrow(/does not watch resizes/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
