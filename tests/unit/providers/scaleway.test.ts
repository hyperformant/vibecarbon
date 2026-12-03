import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ScalewayProvider unit suite (2026-08 expansion PR 3). Provider-specific
 * behavior only — the generic contract (statics shapes, EXPECTED values,
 * abstract-surface completeness, buildIacEnv generic assertions) lives in
 * provider-contract.test.ts. This file pins:
 *   - the operator-facing (SCALEWAY_*) vs plugin-native (SCW_*) name split
 *     and the buildIacEnv triple/throw + SCW_* EMIT (the multi-cred seam);
 *   - the plain-text-wire ASCII guard (no base64 leg exists on Scaleway);
 *   - label round-trips;
 *   - routed-IP extraction (public_ips[] family axis + legacy fallback);
 *   - the ATOMIC whole-ruleset replace (one PUT — never Vultr's
 *     delete-then-recreate) and applyOperatorCidrs' per-CIDR expansion;
 *   - the billing-leak census: deleteServer's terminate → wait-gone →
 *     delete-detached-SBS → release-flexible-IP chain, in BOTH modes
 *     (terminate only DETACHES sbs_volume — SDK verbatim, audit).
 */

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
  };
});

import {
  assertAsciiCloudInit,
  decodeLabels,
  encodeLabel,
  encodeLabels,
  ScalewayProvider,
} from '../../../src/lib/providers/scaleway.js';
import {
  inTestProject,
  SCALEWAY_OTHER_PROJECT,
  SCALEWAY_TEST_PROJECT,
  stubScalewayProject,
} from '../../_shared/scaleway-project.js';

const jsonResp = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

beforeEach(() => {
  fetchWithRetryMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('ScalewayProvider statics', () => {
  it('splits operator-facing SCALEWAY_SECRET_KEY from the plugin-native SCW_SECRET_KEY', () => {
    // Same operator-vs-plugin convention as every sibling
    // (HETZNER_API_TOKEN→HCLOUD_TOKEN, VULTR_API_TOKEN→VULTR_API_KEY): the
    // operator sets the spelled-out name; the Pulumi plugin reads SCW_*.
    // buildIacEnv emits the SCW_* names for the plugin, k8sCloudSecrets for
    // the cluster's CSI controller.
    expect(ScalewayProvider.TOKEN_ENV).toBe('SCALEWAY_SECRET_KEY');
    expect(ScalewayProvider.CLI_TOKEN_ENV).toBe('SCW_SECRET_KEY');
    expect(ScalewayProvider.TOKEN_ENV).not.toBe(ScalewayProvider.CLI_TOKEN_ENV);
  });

  it('OBJECT_STORAGE_ENV is the SAME IAM pair as compute — no separate storage keys exist', () => {
    expect(ScalewayProvider.OBJECT_STORAGE_ENV).toEqual([
      'SCALEWAY_ACCESS_KEY',
      'SCALEWAY_SECRET_KEY',
    ]);
  });

  it('REGIONS are keyed on ZONES (3-part) — the audited BASIC3+DEV1-M set', () => {
    expect(Object.keys(ScalewayProvider.REGIONS)).toEqual([
      'fr-par-1',
      'fr-par-2',
      'nl-ams-1',
      'nl-ams-2',
    ]);
    for (const zone of Object.keys(ScalewayProvider.REGIONS)) {
      expect(zone).toMatch(/^[a-z]{2}-[a-z]{3,7}-[0-9]{1,2}$/); // SDK zone regex
    }
  });

  it('pins the compose image as the marketplace LABEL, never a UUID (per-zone/per-volume-type UUIDs)', () => {
    expect(ScalewayProvider.OS_IMAGE).toBe('ubuntu_resolute');
    expect(ScalewayProvider.OS_IMAGE).not.toMatch(/^[0-9a-f-]{36}$/);
  });

  it('the Pulumi program reads COMPOSE_ROOT_VOLUME_GB, so the REST path cannot drift from it', async () => {
    const { readFileSync } = await import('node:fs');
    const program = readFileSync('src/lib/iac/programs/scaleway-compose.js', 'utf-8');
    expect(program).toContain('const ROOT_VOLUME_GB = ScalewayProvider.COMPOSE_ROOT_VOLUME_GB;');
  });

  it('getDefaultStandbyRegion pairs cross-country with matching AZ ordinals', () => {
    expect(ScalewayProvider.getDefaultStandbyRegion('fr-par-1')).toBe('nl-ams-1');
    expect(ScalewayProvider.getDefaultStandbyRegion('nl-ams-2')).toBe('fr-par-2');
  });

  it('destroy never deletes a detached CSI volume on a region-wide guess: they carry no tags', () => {
    // scaleway-csi creates Block volumes with a name and nothing else, so
    // only a captured id says whose one is (BaseProvider.ORPHAN_VOLUME_REGION_GUESS).
    expect(ScalewayProvider.ORPHAN_VOLUME_REGION_GUESS).toBe(false);
  });
});

describe('getServer: a refusal carries its status, for the token check', () => {
  // assertTokenSeesCluster reads a 401, 403 or 404 as a token that can't see
  // the master, and anything else as a check that could not run. getServer
  // finds the zone first, one probe per zone, so the probe's answer is the
  // refusal's status.
  const ZONES = Object.keys(ScalewayProvider.REGIONS);
  const probe = (zone: string) => `/instance/v1/zones/${zone}/servers/srv-1`;
  const answer = (byZone: Record<string, number>) =>
    fetchWithRetryMock.mockImplementation(async (url: string) => {
      const zone = ZONES.find((z) => url.endsWith(probe(z)));
      const status = zone ? (byZone[zone] ?? 404) : 404;
      return jsonResp(status === 200 ? { server: { id: 'srv-1' } } : { message: 'nope' }, status);
    });
  const urls = () => fetchWithRetryMock.mock.calls.map((c: unknown[]) => String(c[0]));

  it('a master in no zone throws status 404, after every zone', async () => {
    answer({});
    const err = await new ScalewayProvider('tok').getServer('srv-1').catch((e: Error) => e);
    expect(err).toMatchObject({
      status: 404,
      message: 'Failed to get server: server srv-1 not found in any zone',
    });
    expect(urls()).toEqual(ZONES.map((z) => `${ScalewayProvider.API_BASE}${probe(z)}`));
  });

  it('a zone that answered 403 makes it 403, worded as that refusal', async () => {
    answer({ 'fr-par-2': 403, 'nl-ams-2': 403 });
    const err = await new ScalewayProvider('tok').getServer('srv-1').catch((e: Error) => e);
    expect(err).toMatchObject({
      status: 403,
      message:
        'Failed to get server: fr-par-2, nl-ams-2 refused the read of server srv-1 (HTTP 403), ' +
        'and no other zone has it',
    });
    expect(urls()).toHaveLength(ZONES.length);
  });

  it('every zone answering 403 says so', async () => {
    answer(Object.fromEntries(ZONES.map((z) => [z, 403])));
    const err = await new ScalewayProvider('tok').getServer('srv-1').catch((e: Error) => e);
    expect(err).toMatchObject({
      status: 403,
      message: 'Failed to get server: every zone refused the read of server srv-1 (HTTP 403)',
    });
    expect(urls()).toHaveLength(ZONES.length);
  });

  it.each([401, 400, 500])(
    'a %i from the probe throws with that status, at once',
    async (status) => {
      answer({ 'fr-par-1': status });
      const err = await new ScalewayProvider('tok').getServer('srv-1').catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).toMatchObject({ status });
      expect((err as Error).message).toContain(`(${status})`);
      expect(urls()).toEqual([`${ScalewayProvider.API_BASE}${probe('fr-par-1')}`]);
    },
  );

  it('a master found in a zone is read there', async () => {
    answer({ 'nl-ams-1': 200 });
    const server = await new ScalewayProvider('tok').getServer('srv-1');
    expect(server).toEqual({ zone: 'nl-ams-1', id: 'srv-1' });
    // fr-par-1, fr-par-2, then the hit, then the read.
    expect(urls().map((u) => u.slice(ScalewayProvider.API_BASE.length))).toEqual([
      probe('fr-par-1'),
      probe('fr-par-2'),
      probe('nl-ams-1'),
      probe('nl-ams-1'),
    ]);
  });
});

describe('buildIacEnv — the three-credential seam', () => {
  it('reads the operator SCALEWAY_* companions and EMITS the plugin-native SCW_* triple', () => {
    vi.stubEnv('SCALEWAY_ACCESS_KEY', 'SCWTESTTESTTESTTEST1');
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', '11111111-2222-3333-4444-555555555555');
    // Input: the SCALEWAY_SECRET_KEY value (the token) + SCALEWAY_* env.
    // Output: the SCW_* names the Pulumi provider actually reads.
    expect(ScalewayProvider.buildIacEnv('secret-value')).toEqual({
      SCW_SECRET_KEY: 'secret-value',
      SCW_ACCESS_KEY: 'SCWTESTTESTTESTTEST1',
      SCW_DEFAULT_PROJECT_ID: '11111111-2222-3333-4444-555555555555',
    });
  });

  it('throws at deploy START naming the missing companion (access key)', () => {
    vi.stubEnv('SCALEWAY_ACCESS_KEY', undefined);
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', '11111111-2222-3333-4444-555555555555');
    expect(() => ScalewayProvider.buildIacEnv('secret-value')).toThrow(/SCALEWAY_ACCESS_KEY/);
  });

  it('throws naming the missing companion (project id)', () => {
    vi.stubEnv('SCALEWAY_ACCESS_KEY', 'SCWTESTTESTTESTTEST1');
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', undefined);
    expect(() => ScalewayProvider.buildIacEnv('secret-value')).toThrow(
      /SCALEWAY_DEFAULT_PROJECT_ID/,
    );
  });

  it('throws naming BOTH companions when both are missing — one actionable error, not two rounds', () => {
    vi.stubEnv('SCALEWAY_ACCESS_KEY', undefined);
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', undefined);
    expect(() => ScalewayProvider.buildIacEnv('secret-value')).toThrow(
      /SCALEWAY_ACCESS_KEY and SCALEWAY_DEFAULT_PROJECT_ID/,
    );
  });
});

describe('assertAsciiCloudInit — plain-text wire guard', () => {
  it('passes ASCII payloads through unchanged', () => {
    const yaml = '#cloud-config\nruncmd:\n  - [sh, -c, "echo ok"]\n';
    expect(assertAsciiCloudInit(yaml)).toBe(yaml);
  });

  it('refuses non-ASCII bytes loudly, naming the character and offset', () => {
    // Scaleway user data has NO base64 leg (unlike Linode/Vultr) — a
    // non-ASCII byte has no verified fidelity guarantee on the wire.
    expect(() => assertAsciiCloudInit('#cloud-config\n# café\n')).toThrow(/non-ASCII/);
    expect(() => assertAsciiCloudInit('#cloud-config\n# café\n')).toThrow(/é/);
  });
});

describe('label encoding', () => {
  it('round-trips the codebase label set through Scaleway tags', () => {
    const labels = { project: 'testapp-x1', environment: 'prod', role: 'compose' };
    expect(decodeLabels(encodeLabels(labels))).toEqual(labels);
  });

  it("never emits '=' — cannot collide with Scaleway's AUTHORIZED_KEY tag convention", () => {
    expect(encodeLabel('key', 'va=lue')).not.toContain('=');
  });

  it('decodes the known mangled cluster-autoscaler key', () => {
    expect(decodeLabels(['cluster-autoscaler-node:static'])).toEqual({
      'cluster-autoscaler/node': 'static',
    });
  });
});

describe('IP extraction (routed-IP era)', () => {
  it('prefers the inet family from public_ips[]', () => {
    const server = {
      public_ips: [
        { id: 'ip6', family: 'inet6', address: '2001:db8::1' },
        { id: 'ip4', family: 'inet', address: '203.0.113.7' },
      ],
    };
    expect(ScalewayProvider.getPublicIP(server)).toBe('203.0.113.7');
  });

  it('falls back to the legacy scalar public_ip', () => {
    expect(ScalewayProvider.getPublicIP({ public_ip: { address: '203.0.113.8' } })).toBe(
      '203.0.113.8',
    );
  });
});

describe('ARM guard', () => {
  type ScwStatics = {
    _typeArch: Record<string, string> | null;
    _locationTypes: Record<string, Set<string>> | null;
    SERVER_TYPES: Record<string, unknown>;
    _prices: unknown;
  };
  const scw = ScalewayProvider as unknown as ScwStatics;
  // A live fetch now also sets _prices; restore it with the rest.
  const saved = {
    typeArch: scw._typeArch,
    locationTypes: scw._locationTypes,
    serverTypes: scw.SERVER_TYPES,
    prices: scw._prices,
  };
  afterEach(() => {
    scw._typeArch = saved.typeArch;
    scw._locationTypes = saved.locationTypes;
    scw.SERVER_TYPES = saved.serverTypes;
    scw._prices = saved.prices;
  });

  // Every arm64 commercial type in the live products/servers catalog
  // (2026-10-16, all nine zones walked), plus the historical COPARM1 line.
  const ARM_TYPES = [
    'BASIC2-A2C-4G',
    'BASIC2-A16C-64G',
    'STANDARD2-A2C-8G',
    'STANDARD2-A64C-256G',
    'COPARM1-2C-8G',
  ];
  // A spread of the x86_64 families from the same catalog, including the
  // shapes most likely to trip a loose name rule.
  const X86_TYPES = [
    'BASIC3-X2C-4G',
    'STANDARD3-X2C-8G',
    'COMPUTE3-X4C-8G',
    'MEMORY3-X2C-16G',
    'POP2-2C-8G',
    'POP2-HC-2C-4G',
    'POP2-HM-2C-16G',
    'DEV1-M',
    'GP1-XS',
    'PLAY2-PICO',
    'PRO2-XXS',
    'L4-1-24G',
    'H100-SXM-2-80G',
    'STARDUST1-S',
  ];

  describe('without a catalog (name rule)', () => {
    it.each(ARM_TYPES)('%s is ARM', (type) => {
      expect(ScalewayProvider.isArmServerType(type)).toBe(true);
    });
    it.each(X86_TYPES)('%s is x86', (type) => {
      expect(ScalewayProvider.isArmServerType(type)).toBe(false);
    });
  });

  describe('with the live catalog (arch field)', () => {
    const catalog = {
      servers: {
        'BASIC3-X2C-4G': { arch: 'x86_64', ncpus: 2, ram: 4 * 2 ** 30 },
        'STANDARD3-X2C-8G': { arch: 'x86_64', ncpus: 2, ram: 8 * 2 ** 30 },
        'STANDARD2-A2C-8G': { arch: 'arm64', ncpus: 2, ram: 8 * 2 ** 30 },
        // An arm64 type whose name the fallback rule would NOT catch: the
        // catalog arch must win over the name.
        'NEWLINE9-Q2C-8G': { arch: 'arm64', ncpus: 2, ram: 8 * 2 ** 30 },
      },
    };
    beforeEach(async () => {
      scw._typeArch = null;
      scw._locationTypes = null;
      fetchWithRetryMock.mockImplementation(async () => jsonResp(catalog));
      expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(true);
    });

    it('classifies by the arch Scaleway reports, not by name', () => {
      expect(ScalewayProvider.isArmServerType('STANDARD2-A2C-8G')).toBe(true);
      expect(ScalewayProvider.isArmServerType('NEWLINE9-Q2C-8G')).toBe(true);
      expect(ScalewayProvider.isArmServerType('BASIC3-X2C-4G')).toBe(false);
      expect(ScalewayProvider.isArmServerType('STANDARD3-X2C-8G')).toBe(false);
    });

    it('still keeps arm64 out of the presented catalog', () => {
      expect(Object.keys(scw.SERVER_TYPES).sort()).toEqual(['BASIC3-X2C-4G', 'STANDARD3-X2C-8G']);
    });

    it('walks each zone servers listing and its availability listing', () => {
      const urls = fetchWithRetryMock.mock.calls.map((c) => String(c[0]));
      for (const zone of Object.keys(ScalewayProvider.REGIONS)) {
        expect(urls).toContain(
          `https://api.scaleway.com/instance/v1/zones/${zone}/products/servers?per_page=100&page=1`,
        );
        expect(urls).toContain(
          `https://api.scaleway.com/instance/v1/zones/${zone}/products/servers/availability?per_page=100&page=1`,
        );
      }
    });

    it('falls back to the name rule for a type the catalog does not list', () => {
      expect(ScalewayProvider.isArmServerType('BASIC2-A2C-4G')).toBe(true);
      expect(ScalewayProvider.isArmServerType('DEV1-M')).toBe(false);
    });

    it('maps STANDARD2-A size-preservingly onto STANDARD3-X when the catalog has it', () => {
      expect(ScalewayProvider.armToAmd64Equivalent('STANDARD2-A2C-8G')).toBe('STANDARD3-X2C-8G');
    });
  });

  it('records no arch map from an incomplete catalog walk', async () => {
    scw._typeArch = null;
    scw._locationTypes = null;
    fetchWithRetryMock.mockImplementation(async () => jsonResp({}, 503));
    expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(false);
    expect(scw._typeArch).toBeNull();
  });

  it('maps BASIC2-A size-preservingly onto BASIC3-X', () => {
    expect(ScalewayProvider.armToAmd64Equivalent('BASIC2-A2C-4G')).toBe('BASIC3-X2C-4G');
    expect(ScalewayProvider.armToAmd64Equivalent('COPARM1-2C-8G')).toBe(
      ScalewayProvider.DEFAULT_TYPE,
    );
  });

  // Every raw-input path (deploy prompt's -server-type and .vibecarbon.json
  // chain, scale -type, failover -server-type and its persisted standby spec,
  // scale/converge's persisted per-role types) calls the polymorphic
  // Provider.assertAmd64ServerType with its own source label. The call sites
  // themselves are pinned in tests/unit/deploy/amd64-only.test.ts.
  it.each([
    '-server-type',
    '.vibecarbon/state.json serverType',
    '.vibecarbon/state.json workerServerType',
    '-type',
    '.vibecarbon/state.json ha.standbyWorkerSpec.serverType',
  ])('rejects STANDARD2-A2C-8G through %s', (source) => {
    expect(() => ScalewayProvider.assertAmd64ServerType('STANDARD2-A2C-8G', source)).toThrow(
      `${source}: 'STANDARD2-A2C-8G' is an ARM (aarch64) Scaleway server type.`,
    );
  });

  it.each(X86_TYPES)('accepts x86 %s on every path', (type) => {
    expect(ScalewayProvider.assertAmd64ServerType(type, '-type')).toBe(type);
  });
});

describe('setFirewallRules — TRUE atomic whole-ruleset replace', () => {
  it('issues exactly ONE PUT to /security_groups/{id}/rules — no delete-then-recreate loop', async () => {
    const provider = new ScalewayProvider('tok');
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    fetchWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body as string });
      if (url.includes('/security_groups/sg-1') && !init?.method) return jsonResp({});
      if (init?.method === 'PUT') return jsonResp({ rules: [] });
      return jsonResp({}, 404);
    });

    await provider.setFirewallRules('sg-1', [
      {
        action: 'accept',
        protocol: 'TCP',
        direction: 'inbound',
        ip_range: '0.0.0.0/0',
        dest_port_from: 443,
        dest_port_to: 443,
      },
    ]);

    const puts = calls.filter((c) => c.method === 'PUT');
    const deletes = calls.filter((c) => c.method === 'DELETE');
    const posts = calls.filter((c) => c.method === 'POST');
    expect(puts).toHaveLength(1);
    expect(puts[0].url).toMatch(/\/security_groups\/sg-1\/rules$/);
    expect(deletes).toHaveLength(0);
    expect(posts).toHaveLength(0);

    // Normalization: fresh rules carry id null, sequential positions,
    // editable pinned true (non-editable rules are silently ignored).
    const sent = JSON.parse(puts[0].body ?? '{}');
    expect(sent.rules[0]).toMatchObject({
      id: null,
      position: 1,
      editable: true,
      action: 'accept',
      dest_port_from: 443,
    });
  });
});

describe('applyOperatorCidrs — read-filter-rebuild into one atomic PUT', () => {
  // Every listing is scoped to the configured project (scaleway-project.ts).
  beforeEach(() => {
    stubScalewayProject();
  });

  it('rebuilds locked ports as one rule per CIDR, keeps other rules, single PUT', async () => {
    const provider = new ScalewayProvider('tok');
    const existingRules = [
      // locked (SSH) — to be rebuilt
      {
        id: 'r1',
        action: 'accept',
        protocol: 'TCP',
        direction: 'inbound',
        ip_range: '198.51.100.1/32',
        dest_port_from: 22,
        dest_port_to: 22,
      },
      // world HTTP — kept
      {
        id: 'r2',
        action: 'accept',
        protocol: 'TCP',
        direction: 'inbound',
        ip_range: '0.0.0.0/0',
        dest_port_from: 443,
        dest_port_to: 443,
      },
    ];
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    fetchWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body as string });
      if (url.includes('/security_groups?name=')) {
        const inZone = url.includes('/zones/fr-par-1/');
        return jsonResp({
          security_groups: inZone
            ? inTestProject([{ id: 'sg-1', name: 'proj-prod-firewall' }])
            : [],
        });
      }
      if (url.includes('/security_groups/sg-1/rules') && init?.method === 'PUT') {
        return jsonResp({ rules: [] });
      }
      if (url.includes('/security_groups/sg-1/rules')) {
        return jsonResp({ rules: existingRules });
      }
      if (url.includes('/security_groups/sg-1')) return jsonResp({});
      return jsonResp({}, 404);
    });

    const updated = await provider.applyOperatorCidrs({
      firewallName: 'proj-prod-firewall',
      cidrs: ['203.0.113.5/32', '2001:db8::/64'],
    });
    expect(updated).toBe(true);

    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts).toHaveLength(1);
    const sent = JSON.parse(puts[0].body ?? '{}');
    const sshRules = sent.rules.filter((r: { dest_port_from: number }) => r.dest_port_from === 22);
    expect(sshRules.map((r: { ip_range: string }) => r.ip_range)).toEqual([
      '203.0.113.5/32',
      '2001:db8::/64',
    ]);
    // The world HTTP rule survives untouched (minus its stale id).
    const httpsRule = sent.rules.find((r: { dest_port_from: number }) => r.dest_port_from === 443);
    expect(httpsRule.ip_range).toBe('0.0.0.0/0');
  });
});

describe('createServer — the replacement holds a flexible IP, as the stack does', () => {
  const config = {
    name: 'myapp-prod-new',
    region: 'fr-par-1',
    serverType: 'DEV1-M',
    image: 'ubuntu_resolute',
    labels: { project: 'myapp' },
    userData: '#cloud-config\n',
  };

  function wireMocks({ ipStatus = 201 } = {}) {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const handler = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const raw = typeof init?.body === 'string' ? init.body : null;
      const body = raw?.startsWith('{') ? JSON.parse(raw) : null;
      calls.push({ url, method, body });
      if (url.includes('/servers?') && method === 'GET') return jsonResp({ servers: [] });
      if (url.endsWith('/zones/fr-par-1/servers') && method === 'POST') {
        return jsonResp({ server: { id: 'srv-new', zone: 'fr-par-1' } }, 201);
      }
      if (url.endsWith('/user_data/cloud-init')) return jsonResp({}, 204);
      if (url.endsWith('/zones/fr-par-1/ips') && method === 'POST') {
        return jsonResp({ ip: { id: 'ip-new', address: '203.0.113.7' } }, ipStatus);
      }
      if (url.endsWith('/servers/srv-new/action')) return jsonResp({ task: { id: 't' } });
      if (/\/servers\/srv-new$/.test(url)) {
        return method === 'GET'
          ? jsonResp({ server: { id: 'srv-new', zone: 'fr-par-1', volumes: {}, public_ips: [] } })
          : jsonResp({}, 204);
      }
      return jsonResp({}, 404);
    };
    fetchWithRetryMock.mockImplementation(handler);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init)),
    );
    return calls;
  }

  beforeEach(() => vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', 'proj-1'));

  it('reserves a routed flexible IP on the server before it boots, and asks for no dynamic one', async () => {
    const calls = wireMocks();
    await new ScalewayProvider('tok').createServer(config);

    const create = calls.find((c) => c.url.endsWith('/servers') && c.method === 'POST');
    expect(create?.body?.dynamic_ip_required).toBe(false);

    const ipAt = calls.findIndex((c) => c.url.endsWith('/ips') && c.method === 'POST');
    const bootAt = calls.findIndex((c) => c.url.endsWith('/action'));
    expect(ipAt).toBeGreaterThan(-1);
    expect(ipAt).toBeLessThan(bootAt);
    expect(calls[ipAt].body).toEqual({
      project: 'proj-1',
      type: 'routed_ipv4',
      tags: encodeLabels(config.labels),
      server: 'srv-new',
    });
  });

  it('removes the server when the IP cannot be reserved: it could never be reached', async () => {
    const calls = wireMocks({ ipStatus: 500 });
    const provider = new ScalewayProvider('tok');
    const deleted = vi.spyOn(provider, 'deleteServer').mockResolvedValue(true as never);
    await expect(provider.createServer(config)).rejects.toThrow(/Scaleway flexible IP/);
    expect(deleted).toHaveBeenCalledWith('srv-new');
    expect(calls.some((c) => c.url.endsWith('/action'))).toBe(false);
  });
});

describe('deleteServer — billing-leak census (terminate only DETACHES sbs_volume)', () => {
  // deleteServer deletes only the configured project's server (scaleway-project.ts).
  beforeEach(() => {
    stubScalewayProject();
  });

  // Wire fixture: one server in fr-par-1 with an SBS root volume and a
  // flexible IP that survives deletion. The chain must: terminate → wait
  // for 404 → DELETE the block volume → probe + DELETE the surviving IP.
  function wireMocks() {
    const calls: Array<{ url: string; method: string }> = [];
    let serverGone = false;
    const handler = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      // Server GETs: exists until terminated.
      if (/\/instance\/v1\/zones\/fr-par-1\/servers\/srv-1$/.test(url) && method === 'GET') {
        return serverGone
          ? jsonResp({}, 404)
          : jsonResp({
              server: {
                id: 'srv-1',
                zone: 'fr-par-1',
                project: SCALEWAY_TEST_PROJECT,
                volumes: { '0': { id: 'vol-1', volume_type: 'sbs_volume' } },
                public_ips: [{ id: 'flexip-1', family: 'inet', address: '203.0.113.9' }],
              },
            });
      }
      // Wrong-zone probes 404.
      if (/\/servers\/srv-1$/.test(url) && method === 'GET') return jsonResp({}, 404);
      if (url.endsWith('/servers/srv-1/action') && method === 'POST') {
        serverGone = true; // terminate accepted
        return jsonResp({ task: { id: 't1' } });
      }
      if (url.includes('/block/v1/zones/fr-par-1/volumes/vol-1') && method === 'DELETE') {
        return jsonResp({}, 204);
      }
      if (url.includes('/ips/flexip-1') && method === 'GET') {
        return jsonResp({ ip: { id: 'flexip-1' } }); // survived — flexible
      }
      if (url.includes('/ips/flexip-1') && method === 'DELETE') {
        return jsonResp({}, 204);
      }
      return jsonResp({}, 404);
    };
    fetchWithRetryMock.mockImplementation(handler);
    // pollUntil's probe uses the raw global fetch.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init)),
    );
    return calls;
  }

  it('terminates, deletes the detached SBS volume, and releases the surviving flexible IP', async () => {
    const provider = new ScalewayProvider('tok');
    const calls = wireMocks();

    const result = await provider.deleteServer('srv-1', { waitUntilGone: true });
    expect(result).toBe(true);

    const terminate = calls.find((c) => c.url.endsWith('/servers/srv-1/action'));
    expect(terminate, 'terminate action never fired').toBeDefined();
    const volDelete = calls.find(
      (c) => c.method === 'DELETE' && c.url.includes('/block/v1/zones/fr-par-1/volumes/vol-1'),
    );
    expect(volDelete, 'detached SBS volume was never deleted — this bills forever').toBeDefined();
    const ipDelete = calls.find((c) => c.method === 'DELETE' && c.url.includes('/ips/flexip-1'));
    expect(ipDelete, 'surviving flexible IP was never released — €0.005/hr forever').toBeDefined();
  });

  it('runs the SAME teardown chain in default (non-waitUntilGone) mode — the leak-safety cannot be opted out of', async () => {
    const provider = new ScalewayProvider('tok');
    const calls = wireMocks();

    await provider.deleteServer('srv-1');

    expect(
      calls.some(
        (c) => c.method === 'DELETE' && c.url.includes('/block/v1/zones/fr-par-1/volumes/vol-1'),
      ),
      'default mode skipped the SBS volume delete',
    ).toBe(true);
    expect(
      calls.some((c) => c.method === 'DELETE' && c.url.includes('/ips/flexip-1')),
      'default mode skipped the flexible-IP release',
    ).toBe(true);
  });

  it('returns already-gone semantics without any terminate when no zone has the server', async () => {
    const provider = new ScalewayProvider('tok');
    fetchWithRetryMock.mockResolvedValue(jsonResp({}, 404));

    expect(await provider.deleteServer('srv-x', { waitUntilGone: true })).toBe(false);
    expect(
      fetchWithRetryMock.mock.calls.some(
        (c: unknown[]) => (c[1] as RequestInit | undefined)?.method === 'POST',
      ),
    ).toBe(false);
  });
});

describe("deleteServer deletes only the configured project's server", () => {
  /** srv-1 lives in fr-par-1 in `project`; every other read 404s; writes are recorded. */
  function serverIn(project: string) {
    const writes: string[] = [];
    fetchWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') writes.push(`${method} ${url}`);
      if (url.endsWith('/instance/v1/zones/fr-par-1/servers/srv-1') && method === 'GET') {
        return jsonResp({
          server: {
            id: 'srv-1',
            name: 'proj-prod',
            project,
            volumes: { '0': { id: 'vol-1', volume_type: 'sbs_volume' } },
            public_ips: [{ id: 'flexip-1' }],
          },
        });
      }
      return jsonResp({}, 404);
    });
    return writes;
  }

  it("refuses another project's server by id, before terminate, naming both projects", async () => {
    stubScalewayProject();
    const writes = serverIn(SCALEWAY_OTHER_PROJECT);
    await expect(
      new ScalewayProvider('tok').deleteServer('srv-1', { waitUntilGone: true }),
    ).rejects.toThrow(
      `proj-prod (srv-1) is in Scaleway project ${SCALEWAY_OTHER_PROJECT}, not ` +
        `SCALEWAY_DEFAULT_PROJECT_ID's ${SCALEWAY_TEST_PROJECT}`,
    );
    expect(writes).toEqual([]);
  });

  it.each([403, 500, 429])(
    'a step-1 read that answers %i throws, naming the server, zone and status, and terminates nothing',
    async (status) => {
      stubScalewayProject();
      // The zone probe finds srv-1 in fr-par-1; the read after it fails.
      let reads = 0;
      const writes: string[] = [];
      fetchWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method !== 'GET') {
          writes.push(`${method} ${url}`);
          return jsonResp({}, 204);
        }
        if (url.endsWith('/instance/v1/zones/fr-par-1/servers/srv-1')) {
          reads += 1;
          return reads === 1
            ? jsonResp({ server: { id: 'srv-1', project: SCALEWAY_TEST_PROJECT } })
            : jsonResp({ message: 'refused' }, status);
        }
        return jsonResp({}, 404);
      });
      const err = await new ScalewayProvider('tok')
        .deleteServer('srv-1', { waitUntilGone: true })
        .catch((e: Error & { status?: number }) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(
        `Failed to delete server: reading server srv-1 in fr-par-1 answered HTTP ${status}: ` +
          'refused, so vibecarbon could not confirm it is in ' +
          `SCALEWAY_DEFAULT_PROJECT_ID's project ${SCALEWAY_TEST_PROJECT}. Nothing was ` +
          'terminated or deleted; run this again once Scaleway answers',
      );
      expect((err as { status?: number }).status).toBe(status);
      expect(reads).toBe(2);
      expect(writes).toEqual([]);
    },
  );

  it("a destroy sweep never lists another project's server with our name and labels", async () => {
    stubScalewayProject();
    const { sweepEnvironmentServers } = await import('../../../src/lib/destroy/server-sweep.js');
    const { createLeakLedger } = await import('../../../src/lib/destroy/leak-ledger.js');
    const tags = [
      encodeLabel('managed-by', 'vibecarbon'),
      encodeLabel('project', 'acme'),
      encodeLabel('environment', 'prod'),
    ];
    const listed: URL[] = [];
    fetchWithRetryMock.mockImplementation(async (url: string) => {
      const u = new URL(url);
      listed.push(u);
      return jsonResp({
        servers: u.pathname.endsWith('/zones/fr-par-1/servers')
          ? [
              { id: 'srv-ours', name: 'acme-prod', tags, project: SCALEWAY_TEST_PROJECT },
              { id: 'srv-theirs', name: 'acme-prod', tags, project: SCALEWAY_OTHER_PROJECT },
            ]
          : [],
      });
    });
    const provider = new ScalewayProvider('tok');
    const deleteServer = vi.spyOn(provider, 'deleteServer').mockResolvedValue(true as never);
    const out = await sweepEnvironmentServers({
      provider,
      leaks: createLeakLedger(),
      projectName: 'acme',
      environment: 'prod',
    });
    expect(out).toMatchObject({ deleted: ['acme-prod'] });
    expect(deleteServer.mock.calls.map((c) => c[0])).toEqual(['srv-ours']);
    for (const u of listed) expect(u.searchParams.get('project')).toBe(SCALEWAY_TEST_PROJECT);
  });

  it('without SCALEWAY_DEFAULT_PROJECT_ID it refuses, naming it, and sends nothing', async () => {
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', '');
    delete process.env.SCALEWAY_DEFAULT_PROJECT_ID;
    serverIn(SCALEWAY_TEST_PROJECT);
    await expect(new ScalewayProvider('tok').deleteServer('srv-1')).rejects.toThrow(
      'SCALEWAY_DEFAULT_PROJECT_ID is not set',
    );
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });
});

describe('deleteServer keeps every volume but the root', () => {
  // deleteServer deletes only the configured project's server (scaleway-project.ts).
  beforeEach(() => {
    stubScalewayProject();
  });

  // An autoscaler scale-down deletes a worker that can still hold a PVC's
  // volume (scaleway-csi names them pvc-<uuid>): the server's own delete
  // removes the root volume only, as the Pulumi provider's does. Destroy reaps
  // CSI volumes on its own, through the PV capture.
  it('deleteServer deletes the root volume and never a pvc- volume still attached', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let serverGone = false;
    const handler = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (/\/instance\/v1\/zones\/fr-par-1\/servers\/srv-1$/.test(url) && method === 'GET') {
        return serverGone
          ? jsonResp({}, 404)
          : jsonResp({
              server: {
                id: 'srv-1',
                zone: 'fr-par-1',
                project: SCALEWAY_TEST_PROJECT,
                volumes: {
                  '0': { id: 'root', volume_type: 'sbs_volume' },
                  '1': {
                    id: 'pvc-vol',
                    volume_type: 'sbs_volume',
                    name: 'pvc-4b1f0c2e-9d1a-4c55-8a3e-2f0d6c7b9e10',
                  },
                },
                public_ips: [],
              },
            });
      }
      if (/\/servers\/srv-1$/.test(url) && method === 'GET') return jsonResp({}, 404);
      if (url.endsWith('/servers/srv-1/action') && method === 'POST') {
        serverGone = true;
        return jsonResp({ task: { id: 't1' } });
      }
      if (url.includes('/block/v1/') && method === 'DELETE') return jsonResp({}, 204);
      return jsonResp({}, 404);
    };
    fetchWithRetryMock.mockImplementation(handler);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init)),
    );

    await new ScalewayProvider('tok').deleteServer('srv-1', { waitUntilGone: true });

    const blockDeletes = calls.filter((c) => c.method === 'DELETE' && c.url.includes('/block/v1/'));
    expect(blockDeletes.map((c) => new URL(c.url).pathname)).toEqual([
      '/block/v1/zones/fr-par-1/volumes/root',
    ]);
  });
});

// A zone that answers 403 is one the token may not read, so a server no zone
// showed while one refused may be in it: never "already gone". The delete
// throws the refusal, as a refused DELETE does on the other providers
// (deleteServerAt), and destroy reports the server instead of moving on.
describe('a server lookup a zone refused is never read as gone', () => {
  // deleteServer deletes only the configured project's server (scaleway-project.ts).
  beforeEach(() => {
    stubScalewayProject();
  });

  const ZONES = Object.keys(ScalewayProvider.REGIONS);
  const answer = (byZone: Record<string, number>) =>
    fetchWithRetryMock.mockImplementation(async (url: string) => {
      const zone = ZONES.find((z) => url.endsWith(`/instance/v1/zones/${z}/servers/srv-x`));
      return jsonResp({ message: 'nope' }, zone ? (byZone[zone] ?? 404) : 404);
    });
  const sent = (method: string) =>
    fetchWithRetryMock.mock.calls.filter(
      (c: unknown[]) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method,
    );
  const everyZone403 = () => Object.fromEntries(ZONES.map((z) => [z, 403]));

  it.each([
    ['waitUntilGone', { waitUntilGone: true }],
    ['the default mode', {}],
  ])(
    'deleteServer (%s): every zone refusing throws the refusal, and terminates nothing',
    async (_, options) => {
      answer(everyZone403());
      const err = await new ScalewayProvider('tok')
        .deleteServer('srv-x', options)
        .catch((e: Error) => e);
      expect(err).toMatchObject({
        status: 403,
        message: 'Failed to delete server: every zone refused the read of server srv-x (HTTP 403)',
      });
      expect(sent('POST')).toEqual([]);
      expect(sent('DELETE')).toEqual([]);
    },
  );

  it('deleteServer: one zone refusing and none having it throws, naming that zone', async () => {
    answer({ 'fr-par-2': 403 });
    await expect(
      new ScalewayProvider('tok').deleteServer('srv-x', { waitUntilGone: true }),
    ).rejects.toMatchObject({
      status: 403,
      message:
        'Failed to delete server: fr-par-2 refused the read of server srv-x (HTTP 403), ' +
        'and no other zone has it',
    });
    expect(sent('POST')).toEqual([]);
  });

  it('renameServer: a refusal is worded as one, a server in no zone as not found', async () => {
    answer(everyZone403());
    await expect(new ScalewayProvider('tok').renameServer('srv-x', 'n')).rejects.toMatchObject({
      status: 403,
      message: 'Failed to rename server: every zone refused the read of server srv-x (HTTP 403)',
    });
    answer({});
    await expect(new ScalewayProvider('tok').renameServer('srv-x', 'n')).rejects.toMatchObject({
      status: 404,
      message: 'Failed to rename server: server srv-x not found in any zone',
    });
    expect(sent('PATCH')).toEqual([]);
  });

  it('a destroy sweep reports the refused server as a leak, never as deleted', async () => {
    const { sweepEnvironmentServers } = await import('../../../src/lib/destroy/server-sweep.js');
    const { createLeakLedger } = await import('../../../src/lib/destroy/leak-ledger.js');
    const provider = new ScalewayProvider('tok');
    vi.spyOn(provider, 'listServersDetailed').mockResolvedValue({
      items: [
        {
          id: 'srv-x',
          name: 'acme-prod',
          zone: 'fr-par-1',
          tags: encodeLabels({ 'managed-by': 'vibecarbon', project: 'acme', environment: 'prod' }),
        },
      ],
      complete: true,
    } as never);
    answer(everyZone403());
    const leaks = createLeakLedger();
    const out = await sweepEnvironmentServers({
      provider,
      leaks,
      projectName: 'acme',
      environment: 'prod',
    });
    expect(out).toMatchObject({ deleted: [] });
    expect(leaks.entries).toHaveLength(1);
    expect(leaks.entries[0]).toMatchObject({ severity: 'leak', resourceClass: 'server' });
    expect(leaks.entries[0].reason).toContain('every zone refused the read of server srv-x');
  });
});

// terminate only DETACHES an SBS volume, and deleteServer deletes it after.
// One it cannot delete in 60 s bills on, and nothing finds it again: a later
// deleteServer finds the server gone (404) and reads no volumes. So it is a
// ledger line for destroy (onLeftover), with the console delete as its step.
describe('an SBS volume deleteServer cannot delete', () => {
  // deleteServer deletes only the configured project's server (scaleway-project.ts).
  beforeEach(() => {
    stubScalewayProject();
  });

  function wire() {
    let serverGone = false;
    const handler = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (/\/zones\/fr-par-1\/servers\/srv-v$/.test(url) && method === 'GET') {
        return serverGone
          ? jsonResp({}, 404)
          : jsonResp({
              server: {
                id: 'srv-v',
                project: SCALEWAY_TEST_PROJECT,
                volumes: { '0': { id: 'vol-9', volume_type: 'sbs_volume' } },
                public_ips: [],
              },
            });
      }
      if (url.endsWith('/servers/srv-v/action') && method === 'POST') {
        serverGone = true;
        return jsonResp({ task: { id: 't1' } });
      }
      // Scaleway refuses the volume delete for the whole window.
      if (url.includes('/block/v1/zones/fr-par-1/volumes/vol-9') && method === 'DELETE') {
        return jsonResp({ message: 'resource is in a transient state' }, 409);
      }
      return jsonResp({}, 404);
    };
    fetchWithRetryMock.mockImplementation(handler);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init)),
    );
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function deleteWithClock(options: Record<string, unknown>) {
    vi.useFakeTimers();
    wire();
    const done = new ScalewayProvider('tok').deleteServer('srv-v', options);
    await vi.advanceTimersByTimeAsync(70_000);
    return done;
  }

  it('hands destroy a leak line with the volume id and zone, and the console delete', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const leftovers: Array<Record<string, string>> = [];
    const result = await deleteWithClock({
      waitUntilGone: true,
      onLeftover: (line: Record<string, string>) => leftovers.push(line),
    });
    expect(result).toBe(true);
    expect(leftovers).toEqual([
      {
        resourceClass: 'detached-volume',
        resource: 'SBS volume vol-9 (fr-par-1)',
        reason:
          "server srv-v's delete left it behind, and deleting it failed for 60 s (last answer HTTP 409)",
        hint:
          'Delete it in the Scaleway console under Block Storage, Volumes (zone fr-par-1); it ' +
          'bills until removed. Running destroy again does not find it: the server it belonged ' +
          'to is gone.',
      },
    ]);
    // The ledger has it: nothing on stderr to break a spinner's line.
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns with the same console step when nobody asked for the line (scale)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await deleteWithClock({});
    expect(warn).toHaveBeenCalledOnce();
    const [text] = warn.mock.calls[0] as [string];
    expect(text).toContain('SBS volume vol-9 (fr-par-1)');
    expect(text).toContain('Block Storage, Volumes (zone fr-par-1)');
    // The old line promised a re-run that cannot find it.
    expect(text).not.toMatch(/re-run destroy/);
  });
});

// deleteServer waits 120 s for a terminated server's record to go, then
// moves on. Its flexible IP stays attached until the termination finishes,
// so the label sweep that runs next finds it held. That server was deleted,
// not left alone: the line says it is still terminating, and that the next
// destroy (which finds it gone) releases the IP.
describe('a server still terminating when deleteServer stops waiting', () => {
  // Every listing is scoped to the configured project (scaleway-project.ts).
  beforeEach(() => {
    stubScalewayProject();
  });

  const PROJECT_TAGS = [encodeLabel('project', 'proj'), encodeLabel('environment', 'prod')];
  function wire(serverId: string) {
    const handler = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith(`/zones/fr-par-1/servers/${serverId}`) && method === 'GET') {
        // Never gone: the termination outlasts the wait.
        return jsonResp({
          server: { id: serverId, project: SCALEWAY_TEST_PROJECT, volumes: {}, public_ips: [] },
        });
      }
      if (url.endsWith(`/servers/${serverId}/action`) && method === 'POST') {
        return jsonResp({ task: { id: 't1' } });
      }
      if (url.endsWith('/zones/fr-par-1/servers/srv-other') && method === 'GET') {
        // The stack's own server, which nobody deleted. This fake used to
        // answer 404 for it, and the line under test still said "still there".
        return jsonResp({
          server: { id: 'srv-other', project: SCALEWAY_TEST_PROJECT, tags: PROJECT_TAGS },
        });
      }
      if (url.includes('/zones/fr-par-1/ips?') && method === 'GET') {
        return jsonResp({
          ips: inTestProject([
            {
              id: 'ip-1',
              address: '203.0.113.20',
              server: { id: serverId, name: 'proj-prod' },
              tags: PROJECT_TAGS,
            },
            {
              id: 'ip-2',
              address: '203.0.113.21',
              server: { id: 'srv-other', name: 'proj-prod-left' },
              tags: PROJECT_TAGS,
            },
          ]),
        });
      }
      if (method === 'DELETE') throw new Error(`unexpected delete: ${url}`);
      return jsonResp({ ips: [], servers: [] }, url.includes('/ips?') ? 200 : 404);
    };
    fetchWithRetryMock.mockImplementation(handler);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init)),
    );
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the termination, offers the re-run, and still keeps the address on record', async () => {
    vi.useFakeTimers();
    wire('srv-slow');
    // destroy deletes the server through one instance and sweeps through another.
    const done = new ScalewayProvider('tok').deleteServer('srv-slow', { waitUntilGone: true });
    await vi.advanceTimersByTimeAsync(125_000);
    await done;
    vi.useRealTimers();

    const { sweepTaggedReservedIps } = await import('../../../src/destroy.js');
    const { createLeakLedger } = await import('../../../src/lib/destroy/leak-ledger.js');
    const results = { leaks: createLeakLedger(), unreleasedReservedIps: [] as string[] };
    await sweepTaggedReservedIps({
      provider: new ScalewayProvider('tok'),
      projectName: 'proj',
      stackEnv: 'prod',
      results,
      s: { start: vi.fn(), stop: vi.fn() },
      environment: 'prod',
    });

    const byAddress = Object.fromEntries(
      results.leaks.entries.map((e: { resource: string }) => [e.resource, e]),
    );
    const slow = byAddress['203.0.113.20'];
    expect(slow).toMatchObject({ severity: 'leak', resourceClass: 'reserved-ip' });
    expect(slow.reason).toContain(
      'still attached to server proj-prod, which was still terminating when vibecarbon stopped waiting after 2 minutes',
    );
    expect(slow.hint).toBe(
      'Run `vibecarbon destroy prod` again once the server is gone: the environment stays in ' +
        '.vibecarbon/state.json, and that destroy releases it. Or release it in the Scaleway ' +
        'console after the server is deleted.',
    );
    // A server nobody asked to terminate keeps the old wording.
    const left = byAddress['203.0.113.21'];
    expect(left.reason).toContain('still attached to server proj-prod-left, which is still there');
    expect(left.hint).not.toContain('once the server is gone');
    // Kept on record either way, so the next destroy runs the sweep again.
    expect(results.unreleasedReservedIps).toEqual(['203.0.113.20', '203.0.113.21']);
  });
});

// A walk ends on the page the API sent, never on the rows the project filter
// kept: a full page that held another project's row is still a full page,
// and the rows after it are ours.
describe('a project-scoped walk ends on the raw page, not on the rows it kept', () => {
  beforeEach(() => {
    stubScalewayProject();
  });

  /** Page 1: a full page, one row of it another project's; page 2: ours. */
  function twoPages(path: RegExp, key: string, field: 'project' | 'project_id') {
    const pages: number[] = [];
    fetchWithRetryMock.mockImplementation(async (url: string) => {
      const u = new URL(url);
      if (!path.test(u.pathname)) return jsonResp({ [key]: [] });
      const page = Number(u.searchParams.get('page'));
      pages.push(page);
      const rows =
        page === 1
          ? [
              { id: 'theirs', [field]: SCALEWAY_OTHER_PROJECT },
              ...Array.from({ length: 99 }, (_, i) => ({
                id: `ours-${i}`,
                [field]: SCALEWAY_TEST_PROJECT,
              })),
            ]
          : page === 2
            ? [{ id: 'ours-on-page-2', [field]: SCALEWAY_TEST_PROJECT }]
            : [];
      return jsonResp({ [key]: rows });
    });
    return pages;
  }

  it('the zone walk (Instance API) reads page 2 and keeps its row', async () => {
    const pages = twoPages(/^\/instance\/v1\/zones\/fr-par-1\/ips$/, 'ips', 'project');
    const { items, complete } = await new ScalewayProvider('tok').listFlexibleIPsDetailed();
    const ids = items.map((ip: { id: string }) => ip.id);
    expect(pages).toEqual([1, 2]);
    expect(complete).toBe(true);
    expect(ids).toContain('ours-on-page-2');
    expect(ids).not.toContain('theirs');
    expect(ids).toHaveLength(100);
  });

  it('the page_size walk (VPC API) reads page 2 and keeps its row', async () => {
    const pages = twoPages(
      /^\/vpc\/v2\/regions\/fr-par\/private-networks$/,
      'private_networks',
      'project_id',
    );
    const { items, complete } = await new ScalewayProvider('tok').listNetworksDetailed();
    const ids = items.map((pn: { id: string }) => pn.id);
    expect(pages).toEqual([1, 2]);
    expect(complete).toBe(true);
    expect(ids).toContain('ours-on-page-2');
    expect(ids).not.toContain('theirs');
    expect(ids).toHaveLength(100);
  });
});

// Guided setup accepts an uppercase Project ID (UUID_FORMAT), and the API
// writes every UUID lowercase: the id is compared without case.
describe('an uppercase SCALEWAY_DEFAULT_PROJECT_ID still matches its rows', () => {
  const UPPER = SCALEWAY_TEST_PROJECT.toUpperCase();

  it('keeps the lowercase rows of the project, and asks for it lowercase', async () => {
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', UPPER);
    const queries: string[] = [];
    fetchWithRetryMock.mockImplementation(async (url: string) => {
      const u = new URL(url);
      queries.push(u.searchParams.get('project') ?? '');
      return jsonResp({
        ips: u.pathname.endsWith('/zones/fr-par-1/ips')
          ? [
              { id: 'ours', project: SCALEWAY_TEST_PROJECT },
              { id: 'theirs', project: SCALEWAY_OTHER_PROJECT },
            ]
          : [],
      });
    });
    const { items } = await new ScalewayProvider('tok').listFlexibleIPsDetailed();
    expect(items.map((ip: { id: string }) => ip.id)).toEqual(['ours']);
    expect(new Set(queries)).toEqual(new Set([SCALEWAY_TEST_PROJECT]));
  });

  it("deleteServer reads the lowercase server as the project's own", async () => {
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', UPPER);
    let gone = false;
    const handler = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/zones/fr-par-1/servers/srv-1') && method === 'GET') {
        return gone
          ? jsonResp({}, 404)
          : jsonResp({
              server: { id: 'srv-1', project: SCALEWAY_TEST_PROJECT, volumes: {}, public_ips: [] },
            });
      }
      if (url.endsWith('/servers/srv-1/action') && method === 'POST') {
        gone = true;
        return jsonResp({ task: { id: 't' } });
      }
      return jsonResp({}, 404);
    };
    fetchWithRetryMock.mockImplementation(handler);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => handler(String(url), init)),
    );
    expect(await new ScalewayProvider('tok').deleteServer('srv-1', { waitUntilGone: true })).toBe(
      true,
    );
    expect(gone).toBe(true);
  });
});
