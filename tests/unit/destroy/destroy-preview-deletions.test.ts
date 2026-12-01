/**
 * Every line the destroy preview marks as deleted is a deletion this destroy
 * performs for that environment.
 *
 * Proof run 3 (2026-12-01): the preview listed "GitHub: • Environment: e4"
 * under "This will permanently delete", while destroy changes nothing at
 * GitHub (its help says so). The line was a leftover: destroy deleted the k8s
 * environment's GitHub Environment from the first public release (32afb12d,
 * deleteGitHubEnvironment) until #591 removed that step, its summary line
 * and its plan entry, but not the preview line.
 *
 * So the rule holds for each kind of line, not this one: the preview is drawn
 * over every shape of record (tier, provider, DNS, app bucket, app key,
 * backups, -purge), each red bullet is read under its section, and its
 * section must name a teardown step that is in this tier's plan
 * (planDestroy) and deletes in this case. A new kind of red line with no step
 * here fails, with the line.
 *
 * And the other direction (review of #642): proof run 3's k8s-ha destroy
 * deleted two volumes and the pair's shared SSH key that the preview never
 * named. Every kind of thing a tier's teardown deletes gets a red line: each
 * resource type its provider's Pulumi program creates (read from the
 * program), and what the teardown deletes outside Pulumi. A new resource
 * type in a program, or a new category in destroy's summary, fails until
 * the preview says it.
 */
import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planDestroy } from '../../../src/lib/deploy/plan/destroy-plan.js';
import { destroyPreviewBody } from '../../../src/lib/destroy/preview.js';
import { DNS_PROVIDERS } from '../../../src/lib/dns-provider.js';
import { providerFor } from '../../../src/lib/providers/index.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

const ESC = String.fromCharCode(27);
const RED_BULLET = `${ESC}[31m•${ESC}[0m`;
const HEADER = new RegExp(`^${ESC}\\[1m(.+):${ESC}\\[0m$`);
const strip = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');

type Tier = 'compose' | 'compose-ha' | 'k8s' | 'k8s-ha';
const TIERS: Tier[] = ['compose', 'compose-ha', 'k8s', 'k8s-ha'];
const isCluster = (tier: Tier) => tier === 'k8s' || tier === 'k8s-ha';
/** How .vibecarbon.json records each tier. */
const RECORDED: Record<Tier, Record<string, unknown>> = {
  compose: { deployMode: 'compose' },
  'compose-ha': { deployMode: 'compose-ha' },
  k8s: { deployMode: 'kubernetes' },
  'k8s-ha': { deployMode: 'kubernetes', secondaryRegion: 'hel1', ha: { enabled: true } },
};
type Case = {
  tier: Tier;
  envConfig: Record<string, unknown> & {
    s3?: { bucket: string; bucketPin?: boolean; appKey?: { id: string; scoping: string } };
    backupS3?: { bucket: string; region?: string };
  };
  purgeBackups: boolean;
  appBucketOwned: boolean;
  backupBucketHeld: boolean;
};

const TEARDOWN: Record<Tier, string> = {
  compose: 'destroyComposeServices',
  'compose-ha': 'destroyComposeHa',
  k8s: 'destroyK8sInfra',
  'k8s-ha': 'destroyK8sInfra',
};

/**
 * Each section a red line can sit under: the step that deletes it, and when
 * that step deletes (the effect's own gate in src/destroy.js).
 */
const DELETED_BY: Array<{
  section: RegExp;
  step: (c: Case) => string;
  deletes: (c: Case) => boolean;
}> = [
  // pulumi destroy, or the provider APIs for compose: servers, their
  // firewalls and the deploy key.
  { section: /^Servers$/, step: (c) => TEARDOWN[c.tier], deletes: () => true },
  { section: /^Firewalls$/, step: (c) => TEARDOWN[c.tier], deletes: () => true },
  { section: /^SSH Keys$/, step: (c) => TEARDOWN[c.tier], deletes: () => true },
  // cleanupDnsRecords runs inside each tier's teardown: records and health checks.
  { section: / Resources$/, step: (c) => TEARDOWN[c.tier], deletes: () => true },
  // destroyK8sTier: cleanupOrphanedVolumes, after pulumi destroy detached them.
  { section: /^Volumes$/, step: (c) => TEARDOWN[c.tier], deletes: (c) => isCluster(c.tier) },
  // destroyK8sTier: pulumi destroy (the private network, a floating or
  // reserved IP) and cleanupLoadBalancers. A compose teardown sweeps the
  // reserved IP only where the provider gives its server one.
  {
    section: /^Networks$/,
    step: (c) => TEARDOWN[c.tier],
    deletes: (c) => isCluster(c.tier) || providerFor(c.envConfig).COMPOSE_FLOATING_IP === true,
  },
  // deleteAppBucketEffect: the env's own bucket, under -purge, never a pinned one.
  {
    section: /^S3 Storage$/,
    step: () => 'deleteAppBucket',
    deletes: (c) => c.purgeBackups && c.appBucketOwned && !c.envConfig.s3?.bucketPin,
  },
  // revokeAppStorageKeyEffect: only a minted key is revoked over the API.
  {
    section: /^Storage Key$/,
    step: () => 'revokeAppStorageKey',
    deletes: (c) => c.envConfig.s3?.appKey?.scoping === 'mint',
  },
  // handleBackupBucketEffect: under -purge, with a region to find the store.
  {
    section: /^S3 Backups$/,
    step: () => 'handleBackupBucket',
    deletes: (c) => c.purgeBackups && Boolean(c.envConfig.backupS3?.region),
  },
];

/** Each red line with the section it sits under. */
function redLines(body: string): Array<{ section: string; line: string }> {
  let section = '';
  const out: Array<{ section: string; line: string }> = [];
  for (const line of body.split('\n')) {
    const header = HEADER.exec(line.trim());
    if (header) section = header[1];
    else if (line.includes(RED_BULLET)) out.push({ section, line: strip(line).trim() });
  }
  return out;
}

/** Every shape of record the preview draws differently. */
function* cases(): Generator<Case> {
  const apps = [
    undefined,
    { bucket: 'shop-abc-e4' },
    { bucket: 'shop-abc-e4', bucketPin: true },
    { bucket: 'shop-abc-e4', appKey: { id: 'KEY1', scoping: 'mint' } },
    { bucket: 'shop-abc-e4', appKey: { id: 'KEY2', scoping: 'paste-fence' } },
  ];
  const backups = [
    undefined,
    { bucket: 'shop-abc-backups', region: 'nbg1' },
    { bucket: 'shop-abc-backups' },
  ];
  for (const tier of TIERS)
    for (const provider of ['hetzner', 'scaleway'])
      for (const dns of [undefined, { provider: 'cloudflare' }, { provider: 'hetzner' }])
        for (const s3 of apps)
          for (const backupS3 of backups)
            for (const purgeBackups of [false, true])
              for (const appBucketOwned of [true, false])
                for (const backupBucketHeld of [false, true])
                  for (const status of ['deployed', 'deploying'])
                    yield {
                      tier,
                      purgeBackups,
                      appBucketOwned,
                      backupBucketHeld,
                      envConfig: {
                        status,
                        ...RECORDED[tier],
                        provider,
                        domain: 'shop.example.com',
                        servers: [{ name: 'shop-e4-master', ip: '203.0.113.7' }],
                        ...(dns && { dns }),
                        ...(s3 && { s3 }),
                        ...(backupS3 && { backupS3 }),
                      },
                    };
}

const render = (c: Case) =>
  destroyPreviewBody({
    envConfig: c.envConfig,
    projectName: 'shop',
    envName: 'e4',
    purgeBackups: c.purgeBackups,
    s3SetupCompleted: true,
    appBucketOwned: c.appBucketOwned,
    backupBucketHeld: c.backupBucketHeld,
    backupBucketHolders: c.backupBucketHeld ? ['prod'] : [],
  });

describe('every red line of the destroy preview is a deletion destroy performs', () => {
  const all = [...cases()];

  it('reads red lines under every section the rule covers (the walk still matches)', () => {
    const seen = new Set(all.flatMap((c) => redLines(render(c)).map((r) => r.section)));
    for (const s of [
      'Servers',
      'Firewalls',
      'SSH Keys',
      'Volumes',
      'Networks',
      'S3 Storage',
      'Storage Key',
      'S3 Backups',
    ]) {
      expect(seen).toContain(s);
    }
    expect([...seen].some((s) => / Resources$/.test(s))).toBe(true);
  });

  it('each one names a step in its tier plan that deletes in that case', () => {
    const wrong: string[] = [];
    for (const c of all) {
      const steps = planDestroy(c.tier).map((s: { effect: string }) => s.effect);
      for (const { section, line } of redLines(render(c))) {
        const rule = DELETED_BY.find((r) => r.section.test(section));
        const where = `${c.tier} purge=${c.purgeBackups}: ${section}: ${line}`;
        if (!rule) wrong.push(`no step deletes it: ${where}`);
        else if (!steps.includes(rule.step(c))) wrong.push(`${rule.step(c)} not in plan: ${where}`);
        else if (!rule.deletes(c)) wrong.push(`${rule.step(c)} keeps it here: ${where}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('GitHub gets one kept line that says destroy leaves it alone', () => {
    for (const c of all.filter((x) => x.tier === 'k8s-ha' || x.tier === 'compose')) {
      const body = render(c);
      expect(redLines(body).some((r) => r.section === 'GitHub')).toBe(false);
      expect(strip(body)).toContain(
        'GitHub:\n    • left alone: destroy changes nothing there, so your repo, its environments, ' +
          'secrets and deploy keys stay',
      );
      expect(strip(body)).not.toContain('Environment: e4');
    }
  });

  it('positive control: a red line under a section no step deletes is caught', () => {
    const body = `${ESC}[1mGitHub:${ESC}[0m\n    ${RED_BULLET} Environment: e4\n`;
    const [found] = redLines(body);
    expect(found).toEqual({ section: 'GitHub', line: '• Environment: e4' });
    expect(DELETED_BY.find((r) => r.section.test(found.section))).toBeUndefined();
  });
});

/** A kind of thing destroy deletes, and the red line that says so. */
const SAID_AT = {
  server: { section: /^Servers$/ },
  'autoscaler-worker': { section: /^Servers$/, line: /autoscaler/ },
  'server-grouping': { section: /^Servers$/, line: /placement group or tag/ },
  firewall: { section: /^Firewalls$/ },
  'ssh-key': { section: /^SSH Keys$/ },
  'ha-ssh-key': { section: /^SSH Keys$/, line: /-ha-key, shared by both clusters/ },
  volume: { section: /^Volumes$/ },
  'private-network': { section: /^Networks$/, line: /private network/ },
  address: { section: /^Networks$/, line: /floating or reserved IP/ },
  'load-balancer': { section: /^Networks$/, line: /load balancer/ },
  dns: { section: / Resources$/, line: /DNS records/ },
  'health-check': { section: / Resources$/, line: /Health checks/ },
  'app-bucket': { section: /^S3 Storage$/ },
  'app-key': { section: /^Storage Key$/ },
  backups: { section: /^S3 Backups$/ },
} as const satisfies Record<string, { section: RegExp; line?: RegExp }>;
type Kind = keyof typeof SAID_AT;

/**
 * Each resource type a Pulumi program creates, by kind. pulumi destroy
 * deletes all of a cluster's; a compose teardown deletes its server,
 * firewall, key and (where there is one) reserved IP over the provider API.
 */
const PULUMI_KIND: Array<[RegExp, Kind]> = [
  [/^(Server|Droplet|Instance|instance\.Server)$/, 'server'],
  [/^(Firewall|FirewallGroup|FirewallRule|instance\.SecurityGroup)$/, 'firewall'],
  [/^(SshKey|SSHKey|iam\.SshKey)$/, 'ssh-key'],
  [
    /^(Network|NetworkSubnet|Vpc|VpcSubnet|network\.Vpc|network\.PrivateNetwork)$/,
    'private-network',
  ],
  [/^(FloatingIp|FloatingIpAssignment|ReservedIp|instance\.Ip)$/, 'address'],
  [/^(PlacementGroup|Tag)$/, 'server-grouping'],
];

/** What each tier's teardown deletes outside Pulumi (src/destroy.js). */
const OUTSIDE_PULUMI: Record<Tier, Kind[]> = {
  // cleanupDnsRecords (compose), destroyComposeHA's DNS (compose-ha).
  compose: ['dns', 'health-check'],
  'compose-ha': ['dns', 'health-check'],
  // destroyK8sTier: cleanupDnsRecords, cleanupOrphanedVolumes,
  // cleanupLoadBalancers, cleanupAutoscalerWorkers; on a pair, the shared key.
  k8s: ['dns', 'health-check', 'volume', 'load-balancer', 'autoscaler-worker'],
  'k8s-ha': ['dns', 'health-check', 'volume', 'load-balancer', 'autoscaler-worker', 'ha-ssh-key'],
};
/** The buckets and key the tail steps delete under -purge (deleteAppBucket and the rest). */
const TAIL: Kind[] = ['app-bucket', 'app-key', 'backups'];

/** Each destroy summary category (printSummaryEffect), by kind. */
const SUMMARY_KIND: Record<string, Kind> = {
  servers: 'server',
  volumes: 'volume',
  firewalls: 'firewall',
  sshKeys: 'ssh-key',
  dns: 'dns',
  healthChecks: 'health-check',
  loadBalancers: 'load-balancer',
  s3Bucket: 'app-bucket',
};

const PROGRAMS = 'src/lib/iac/programs';
const PROVIDERS = [
  ...new Set(
    readdirSync(`${REPO_ROOT}/${PROGRAMS}`).map((f) => f.replace(/-(compose|k8s)\.js$/, '')),
  ),
];

/** The resource types `program` creates: `new <its provider package>.<Type>(`. */
function pulumiTypes(program: string): string[] {
  const src = readRepoFile(PROGRAMS, program);
  const packages = [...src.matchAll(/^import \* as (\w+) from '([^']+)';$/gm)]
    .filter(([, , from]) => from !== '@pulumi/pulumi')
    .map(([, alias]) => alias);
  return [
    ...new Set(
      packages.flatMap((pkg) =>
        [...src.matchAll(new RegExp(`new ${pkg}\\.([\\w.]+)\\(`, 'g'))].map((m) => m[1]),
      ),
    ),
  ];
}

/** Everything `tier`'s teardown deletes on `provider`, by kind. */
function deletedKinds(tier: Tier, provider: string): { kinds: Kind[]; unknown: string[] } {
  const program = `${provider}-${isCluster(tier) ? 'k8s' : 'compose'}.js`;
  const unknown: string[] = [];
  const kinds = new Set<Kind>([...OUTSIDE_PULUMI[tier], ...TAIL]);
  for (const type of pulumiTypes(program)) {
    const kind = PULUMI_KIND.find(([re]) => re.test(type))?.[1];
    if (kind) kinds.add(kind);
    else unknown.push(`${program}: ${type}`);
  }
  return { kinds: [...kinds], unknown };
}

/** The kinds in `kinds` no red line of `body` says. */
function unsaid(body: string, kinds: Kind[]): Kind[] {
  const lines = redLines(body);
  return kinds.filter((kind) => {
    const at: { section: RegExp; line?: RegExp } = SAID_AT[kind];
    return !lines.some((r) => at.section.test(r.section) && (!at.line || at.line.test(r.line)));
  });
}

/** A finished deploy with all of it: DNS with health checks, both buckets, a minted key. */
const everything = (tier: Tier, provider: string) =>
  destroyPreviewBody({
    envConfig: {
      status: 'deployed',
      ...RECORDED[tier],
      provider,
      domain: 'shop.example.com',
      servers: [{ name: 'shop-e4-master', ip: '203.0.113.7' }],
      dns: { provider: Object.keys(DNS_PROVIDERS).find((k) => DNS_PROVIDERS[k].healthChecks) },
      s3: { bucket: 'shop-abc-e4', appKey: { id: 'KEY1', scoping: 'mint' } },
      backupS3: { bucket: 'shop-abc-backups', region: 'nbg1' },
    },
    projectName: 'shop',
    envName: 'e4',
    purgeBackups: true,
    s3SetupCompleted: true,
    appBucketOwned: true,
  });

describe('everything destroy deletes has a red line in the preview (review of #642)', () => {
  it('reads every program, with a type of each kind', () => {
    expect(PROVIDERS.sort()).toEqual(['digitalocean', 'hetzner', 'linode', 'scaleway', 'vultr']);
    expect(pulumiTypes('hetzner-k8s.js')).toEqual(
      expect.arrayContaining(['Server', 'Firewall', 'SshKey', 'Network', 'FloatingIp']),
    );
    expect(pulumiTypes('scaleway-compose.js')).toContain('instance.Ip');
  });

  it('every resource type a program creates is a kind the preview says', () => {
    const unknown = TIERS.flatMap((tier) =>
      PROVIDERS.flatMap((p) => deletedKinds(tier, p).unknown),
    );
    expect([...new Set(unknown)]).toEqual([]);
  });

  it("every kind each tier's teardown deletes, on every provider, has its red line", () => {
    const missing = TIERS.flatMap((tier) =>
      PROVIDERS.flatMap((provider) =>
        unsaid(everything(tier, provider), deletedKinds(tier, provider).kinds).map(
          (kind) => `${tier} on ${provider}: ${kind}`,
        ),
      ),
    );
    expect(missing).toEqual([]);
  });

  it("the teardown deletes outside Pulumi what OUTSIDE_PULUMI says, and the summary's categories are kinds", () => {
    const destroy = readRepoFile('src/destroy.js');
    const start = destroy.indexOf('async function destroyK8sTier(');
    const k8sTeardown = destroy.slice(start, destroy.indexOf('\n}\n', start));
    for (const call of [
      'cleanupOrphanedVolumes(',
      'cleanupLoadBalancers(',
      'cleanupAutoscalerWorkers(',
      'haSshKeyNameFor(',
      'cleanupDnsRecords(',
    ]) {
      expect(k8sTeardown, call).toContain(call);
    }
    const summaryStart = destroy.indexOf('async function printSummaryEffect(');
    const summary = destroy.slice(summaryStart, destroy.indexOf('\n}\n', summaryStart));
    const categories = [...new Set([...summary.matchAll(/results\.(\w+)/g)].map((m) => m[1]))];
    expect(categories.length).toBeGreaterThan(5);
    expect(categories.filter((name) => !(name in SUMMARY_KIND))).toEqual([]);
  });

  it('positive control: a kind the preview leaves out is caught', () => {
    expect(unsaid(everything('compose', 'hetzner'), ['volume', 'ha-ssh-key', 'server'])).toEqual([
      'volume',
      'ha-ssh-key',
    ]);
    expect(PULUMI_KIND.find(([re]) => re.test('LoadBalancer'))).toBeUndefined();
  });
});
