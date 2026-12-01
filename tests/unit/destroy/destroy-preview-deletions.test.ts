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
 * over every shape of record (tier, DNS, app bucket, app key, backups,
 * -purge), each red bullet is read under its section, and its section must
 * name a teardown step that is in this tier's plan (planDestroy) and deletes
 * in this case. A new kind of red line with no step here fails, with the line.
 */
import { describe, expect, it } from 'vitest';
import { planDestroy } from '../../../src/lib/deploy/plan/destroy-plan.js';
import { destroyPreviewBody } from '../../../src/lib/destroy/preview.js';

const ESC = String.fromCharCode(27);
const RED_BULLET = `${ESC}[31m•${ESC}[0m`;
const HEADER = new RegExp(`^${ESC}\\[1m(.+):${ESC}\\[0m$`);
const strip = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');

type Tier = 'compose' | 'compose-ha' | 'k8s' | 'k8s-ha';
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
  const tiers: Tier[] = ['compose', 'compose-ha', 'k8s', 'k8s-ha'];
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
  for (const tier of tiers)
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
                      deployMode: tier,
                      provider: 'hetzner',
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
