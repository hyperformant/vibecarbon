import { describe, expect, it } from 'vitest';
import { planDeploy } from '../../../../src/lib/deploy/plan/deploy-plan.js';
import { runPlan } from '../../../../src/lib/deploy/plan/runner.js';
import { planStepNames } from '../../../../src/lib/deploy/plan/step.js';

// The compose deploy plan is a pure, faithful decomposition of the (now
// removed) inlined `deployComposeSingle` block — one step per state-gated /
// conditional operation, in the exact order the orchestrator ran them. The
// 5 shared compose effect functions (setupServerFiles, startComposeStack,
// waitForAdminReady, runDatabaseAudits, setupComposeBackupCron) plus provisioning
// and the health gate are the headline steps; the intermediate
// server-prep / login / DNS operations are their own gated steps.
const EXPECTED_COMPOSE_SEQUENCE = [
  'provision-server',
  'persist-provisioned-server',
  'start-dns-update',
  'setup-server',
  'check-db-ledger',
  'transfer-image',
  'dockerhub-login',
  'ghcr-login',
  'setup-server-files',
  'update-dns',
  'restore-tls',
  'write-node-roles',
  'start-compose-stack',
  'wait-admin-ready',
  'audit-database',
  'verify-health',
  'verify-tls',
  'snapshot-tls',
  'setup-backup-cron',
];

describe('planDeploy(compose)', () => {
  it('produces the compose deploy step sequence (pure — no config needed)', () => {
    const steps = planDeploy('compose');
    expect(planStepNames(steps)).toEqual(EXPECTED_COMPOSE_SEQUENCE);
  });

  it('includes the shipped-bug guard steps (wait-admin-ready, audit-database, setup-backup-cron)', () => {
    // Regression guard, NOT optional: the inlined compose-single path once
    // shipped an empty schema, an app the operator could not log into (no
    // wait-admin-ready, which now also waits for the app's own startup
    // migrations), and no scheduled backups (no setupComposeBackupCron). The
    // RLS + wal-g audits (audit-database) rode along with the old migration
    // step and must survive it. These MUST remain in the compose plan.
    const steps = planDeploy('compose');
    for (const guard of ['wait-admin-ready', 'audit-database', 'setup-backup-cron']) {
      expect(steps.find((s) => s.name === guard)).toBeTruthy();
    }
  });

  it('gates conditional steps with when-predicates and leaves unconditional steps ungated', () => {
    const byName = Object.fromEntries(planDeploy('compose').map((s) => [s.name, s]));

    // provision-server only when the server has not been provisioned yet: a
    // recorded server never gets an up, sealed or not (its user data holds
    // no credential, so the seal has nothing to protect there)
    expect(typeof byName['provision-server'].when).toBe('function');
    expect(byName['provision-server'].when({ serverIp: null })).toBe(true);
    expect(byName['provision-server'].when({ serverIp: '1.2.3.4' })).toBe(false);
    expect(byName['provision-server'].when({ serverIp: '1.2.3.4', stateSealed: false })).toBe(
      false,
    );

    // transfer-image only for local sideload / direct build modes
    expect(byName['transfer-image'].when({ isComposeLocal: true })).toBe(true);
    expect(byName['transfer-image'].when({ isDirectDeploy: true })).toBe(true);
    expect(byName['transfer-image'].when({})).toBe(false);

    // Docker Hub's login gated on credentials being present. ghcr-login runs
    // on every deploy (below): with no pull credential it removes a login, so
    // the gh token an older vibecarbon left on a server goes.
    expect(byName['dockerhub-login'].when({ dockerHubCreds: { username: 'x' } })).toBe(true);
    expect(byName['dockerhub-login'].when({ dockerHubCreds: null })).toBe(false);

    // update-dns only for managed DNS providers with a domain
    expect(byName['update-dns'].when({ domain: 'x.com', dnsProvider: 'cloudflare' })).toBe(true);
    expect(byName['update-dns'].when({ domain: 'x.com', dnsProvider: 'manual' })).toBe(false);
    expect(byName['update-dns'].when({ domain: null, dnsProvider: 'cloudflare' })).toBe(false);

    // unconditional steps have no when-gate
    for (const always of [
      'setup-server',
      'check-db-ledger',
      'ghcr-login',
      'setup-server-files',
      'start-compose-stack',
      'wait-admin-ready',
      'audit-database',
      'verify-health',
      'setup-backup-cron',
    ]) {
      expect(byName[always].when).toBeUndefined();
    }
  });

  it('throws for an unknown tier', () => {
    expect(() => planDeploy('nope')).toThrow('planDeploy: unknown/unsupported tier nope');
  });
});

// The k8s (single-cluster) deploy plan wraps `deployK3s` as ONE step. deployK3s
// is a cohesive, internally state-gated pipeline (Pulumi up → wait-ready →
// kubeconfig → build → applyK3sManifests, which delivers) that k8s-ha REUSES
// verbatim, running two copies in parallel with per-cluster state/tracker
// isolation. Cracking it into separate effects would break that parallel
// isolation (two clusters colliding on one ctx) and risk drift on a hardened
// path, so — per the Task 5 brief's "wrap the existing function rather than
// inlining it" — the single-cluster deploy is the one `deploy-cluster` step and
// the shared per-cluster block k8s-ha reuses ×2 IS this deployK3s call. Then
// the DNS barrier (the health probe resolves the domain) and every tier's gates.
const EXPECTED_K8S_SEQUENCE = [
  'deploy-cluster',
  'update-dns',
  'verify-health',
  'verify-tls',
  'snapshot-tls',
];

describe('planDeploy(k8s)', () => {
  it('produces the k8s deploy step sequence (pure — no config needed)', () => {
    expect(planStepNames(planDeploy('k8s'))).toEqual(EXPECTED_K8S_SEQUENCE);
  });

  it('one unconditional step wraps the deployK3s pipeline', () => {
    const [step] = planDeploy('k8s');
    expect(step.name).toBe('deploy-cluster');
    expect(step.effect).toBe('k8sDeployCluster');
    expect(step.when).toBeUndefined();
  });

  it("the DNS barrier finishes the cluster's own record writer, on managed DNS with a domain", () => {
    const byName = Object.fromEntries(planDeploy('k8s').map((s) => [s.name, s]));
    expect(byName['update-dns'].effect).toBe('k8sUpdateDns');
    expect(byName['update-dns'].when({ domain: 'x.com', dnsProvider: 'hetzner' })).toBe(true);
    expect(byName['update-dns'].when({ domain: 'x.com', dnsProvider: 'manual' })).toBe(false);
    expect(byName['update-dns'].when({ domain: null, dnsProvider: 'hetzner' })).toBe(false);
  });
});

// The k8s-ha deploy plan is a pure, faithful decomposition of the (now removed)
// inlined `deployK8sHA` orchestration — every top-level phase it ran, in order:
// generate + upload the shared SSH key, provision BOTH clusters in parallel
// (deployK3s ×2 — the k8s per-cluster block, reused ×2), open the WireGuard
// replication firewall on both, configure replication (setupReplication — the
// hardened WG transport + in-place reseed, called as a black box),
// hard-gate on streaming (verify-streaming), set up managed-DNS HA (update-dns),
// and print the finalize summary. Replication step NAMES (configure-replication,
// verify-streaming) mirror compose-ha's for cross-tier read symmetry; the
// EFFECTS are k8s-ha-specific (kubectl-over-ssh fan-out, `deploy.ha.k8s.*` perf
// labels) so they are distinct registry entries.
const EXPECTED_K8S_HA_SEQUENCE = [
  'open-state-backend',
  'generate-ssh-key',
  'upload-ssh-key',
  'provision-clusters',
  'open-replication-firewall',
  'configure-replication',
  'verify-streaming',
  'copy-standby-image',
  'update-dns',
  'verify-health',
  'verify-tls',
  'snapshot-tls',
  'finalize',
];

describe('planDeploy(k8s-ha)', () => {
  it('produces the k8s-ha deploy step sequence (pure — no config needed)', () => {
    expect(planStepNames(planDeploy('k8s-ha'))).toEqual(EXPECTED_K8S_HA_SEQUENCE);
  });

  it('places replication configuration + verification after both clusters provision, in order', () => {
    const names = planStepNames(planDeploy('k8s-ha'));
    const idx = (n: string) => names.indexOf(n);
    // Both clusters must exist before the WG firewall + replication run.
    expect(idx('open-replication-firewall')).toBeGreaterThan(idx('provision-clusters'));
    expect(idx('configure-replication')).toBeGreaterThan(idx('open-replication-firewall'));
    // Streaming is verified (hard-gated) only after replication is configured.
    expect(idx('verify-streaming')).toBeGreaterThan(idx('configure-replication'));
    // DNS + finalize come last (mirrors deployK8sHA's tail).
    expect(idx('update-dns')).toBeGreaterThan(idx('verify-streaming'));
    // The standby's image copy is settled right after the streaming gate and
    // before DNS points anything at either cluster.
    expect(idx('copy-standby-image')).toBe(idx('verify-streaming') + 1);
    expect(idx('update-dns')).toBeGreaterThan(idx('copy-standby-image'));
    // The gates probe the domain, so they follow the DNS barrier, and the
    // summary that calls the deploy complete follows them.
    expect(idx('verify-health')).toBe(idx('update-dns') + 1);
    expect(idx('finalize')).toBe(names.length - 1);
  });

  it('reuses the shared per-cluster block ×2 and adds the replication steps', () => {
    // deployK8sHA provisions primary + standby in ONE parallel step (deployK3s
    // ×2), then layers the replication/tunnel/verify steps on top.
    const names = planStepNames(planDeploy('k8s-ha'));
    expect(names).toContain('provision-clusters');
    for (const repl of ['open-replication-firewall', 'configure-replication', 'verify-streaming']) {
      expect(names).toContain(repl);
    }
  });

  it('mirrors compose-ha replication step names (cross-tier symmetry)', () => {
    // The Task 5 symmetry check: both HA tiers name the replication phases
    // identically so a reader recognises them across tiers.
    const k8sHaNames = new Set(planStepNames(planDeploy('k8s-ha')));
    const composeHaNames = new Set(planStepNames(planDeploy('compose-ha')));
    for (const shared of ['configure-replication', 'verify-streaming']) {
      expect(composeHaNames.has(shared)).toBe(true);
      expect(k8sHaNames.has(shared)).toBe(true);
    }
  });

  it('leaves the k8s-ha phases unconditional (conditionals live inside the effects)', () => {
    // deployK8sHA gated its firewall (apiToken), DNS (domain/provider) and
    // degraded handling INSIDE the function body, not at the phase boundary —
    // so no phase carries a when-predicate, mirroring compose-ha's provisioning.
    // open-state-backend included: it runs on every HA deploy (F5). The only
    // gated steps are every tier's shared TLS gate (a domain) and its snapshot
    // (a trusted verdict).
    const gated = planDeploy('k8s-ha').filter((step) => step.when);
    expect(planStepNames(gated)).toEqual(['verify-tls', 'snapshot-tls']);
  });

  it('marks the DR gate + replication + finalize steps `required` (unskippable)', () => {
    // 2026-07-07 RCA: a k8s-ha deploy reported success without ever running its
    // replication hard-gate. These steps carry no `when` today, so `required`
    // has no runtime effect NOW — it is a forward guard: if anyone ever adds a
    // when-predicate that evaluates falsy under the real ctx, runPlan aborts
    // loudly instead of shipping a deploy with no verified replica.
    const byName = Object.fromEntries(planDeploy('k8s-ha').map((s) => [s.name, s]));
    for (const gate of [
      'configure-replication',
      'verify-streaming',
      'copy-standby-image',
      'finalize',
    ]) {
      expect(byName[gate].required).toBe(true);
    }
    // update-dns is best-effort (deployK8sHA warned + continued) — NOT required.
    expect(byName['update-dns'].required).toBeUndefined();
  });

  it('runs EVERY step (incl. the replication hard-gate + finalize) under a realistic cold-deploy ctx', async () => {
    // Pin the tonight-failing invariant directly: given a cold-deploy ctx (the
    // shape the orchestrator builds — `{ options: deploymentConfig }` and a new
    // state backend, with no primaryResult/replicationStatus yet), runPlan must
    // execute all 13 effects in order. No step may be when-skipped out; the replication setup,
    // verify-streaming gate and finalize MUST all fire. Effects are stubbed so
    // this stays a pure ordering assertion (no SSH/kubectl).
    const ran: string[] = [];
    const record = (name: string) => async () => {
      ran.push(name);
    };
    const stubEffects = {
      openStateBackend: record('open-state-backend'),
      haK8sGenerateSshKey: record('generate-ssh-key'),
      haK8sUploadSshKey: record('upload-ssh-key'),
      haK8sProvisionClusters: record('provision-clusters'),
      haK8sOpenReplicationFirewall: record('open-replication-firewall'),
      haK8sConfigureReplication: record('configure-replication'),
      haK8sVerifyStreaming: record('verify-streaming'),
      haK8sCopyStandbyImage: record('copy-standby-image'),
      haK8sUpdateDns: record('update-dns'),
      verifyHealth: record('verify-health'),
      // A trusted verdict, so the snapshot runs too.
      verifyTlsReady: async (ctx: Record<string, unknown>) => {
        ran.push('verify-tls');
        ctx.tlsState = { state: 'trusted' };
      },
      snapshotTls: record('snapshot-tls'),
      haK8sFinalize: record('finalize'),
    };
    const coldCtx = {
      tier: 'k8s-ha',
      domain: 'e4.appcarbon.dev',
      dnsProvider: 'cloudflare',
      stateBackend: { provider: 'hetzner', projectName: 'testapp' },
      options: {
        projectName: 'testapp',
        environment: 'e4',
        region: 'nbg1',
        secondaryRegion: 'hel1',
        apiToken: 'tok',
        domain: 'e4.appcarbon.dev',
        dnsProvider: 'cloudflare',
        allowDegraded: false,
      },
    };
    await runPlan(planDeploy('k8s-ha'), coldCtx, stubEffects);
    expect(ran).toEqual(EXPECTED_K8S_HA_SEQUENCE);
  });
});

// The compose-ha deploy plan is the compose plan over the pair: every step
// whose effect is a compose one runs it on both servers
// (effects/compose-nodes.js), plus what only a pair has: both regions and the
// pair's record (provision-servers, persist-pending-config, finalize-config),
// the SSH wait every deploy, the replication port and tunnel, each server's
// ACME issuer, and replication (write-replication-overlay,
// configure-replication, verify-streaming).
const EXPECTED_COMPOSE_HA_SEQUENCE = [
  'open-state-backend',
  'provision-servers',
  'persist-pending-config',
  'start-dns-update',
  'wait-for-ssh',
  'setup-server',
  'check-db-ledger',
  'transfer-image',
  'dockerhub-login',
  'ghcr-login',
  'setup-server-files',
  'open-replication-ports',
  'write-node-roles',
  'write-acme-roles',
  'update-dns',
  'restore-tls',
  'start-compose-stack',
  'wait-admin-ready',
  'audit-database',
  'write-replication-overlay',
  'configure-replication',
  'verify-streaming',
  'verify-health',
  'verify-tls',
  'snapshot-tls',
  'setup-backup-cron',
  'finalize-config',
];

describe('the wal-g role file is written before any compose stack starts', () => {
  it('every compose tier writes the node roles before the stack starts', () => {
    for (const tier of ['compose', 'compose-ha'] as const) {
      const names = planStepNames(planDeploy(tier));
      const write = names.indexOf('write-node-roles');
      expect(write, tier).toBeGreaterThanOrEqual(0);
      expect(write, tier).toBeLessThan(names.indexOf('start-compose-stack'));
      expect(names).not.toContain('merge-walg-role');
    }
  });

  it('single compose writes after the bundle lands (the project dir exists)', () => {
    const names = planStepNames(planDeploy('compose'));
    expect(names.indexOf('write-node-roles')).toBeGreaterThan(names.indexOf('setup-server-files'));
  });

  it('both tiers run the one effect, on every server', () => {
    const effectOf = (tier: 'compose' | 'compose-ha') =>
      planDeploy(tier).find((s) => s.name === 'write-node-roles')?.effect;
    expect(effectOf('compose')).toBe('writeNodeRoles');
    expect(effectOf('compose-ha')).toBe('writeNodeRoles');
  });
});

describe('planDeploy(compose-ha)', () => {
  it('produces the compose-ha deploy step sequence (pure — no config needed)', () => {
    const steps = planDeploy('compose-ha');
    expect(planStepNames(steps)).toEqual(EXPECTED_COMPOSE_HA_SEQUENCE);
  });

  it('a step both compose tiers run is one compose effect, except the pair DNS records and stack start', () => {
    const effects = (tier: 'compose' | 'compose-ha') =>
      Object.fromEntries(planDeploy(tier).map((s) => [s.name, s.effect]));
    const single = effects('compose');
    const ha = effects('compose-ha');
    const shared = Object.keys(single).filter((name) => name in ha);
    expect(shared.length).toBeGreaterThan(10);
    expect(shared.filter((name) => single[name] !== ha[name]).sort()).toEqual([
      'start-compose-stack',
      'start-dns-update',
      'update-dns',
    ]);
  });

  it('places the replication additions after the primary app is up, in order', () => {
    const names = planStepNames(planDeploy('compose-ha'));
    const idx = (n: string) => names.indexOf(n);
    // The app must be serving (migrations + admin, so the primary's postgres
    // accepts connections) before the standby is seeded; the audits read the
    // migrated catalog. No step polls postgres on its own: these two prove it.
    expect(idx('wait-admin-ready')).toBeGreaterThan(idx('start-compose-stack'));
    expect(idx('audit-database')).toBeGreaterThan(idx('wait-admin-ready'));
    expect(names).not.toContain('wait-primary-postgres');
    // Overlay is written before replication is configured; streaming is
    // verified only after the standby is configured.
    expect(idx('write-replication-overlay')).toBeGreaterThan(idx('audit-database'));
    expect(idx('configure-replication')).toBeGreaterThan(idx('write-replication-overlay'));
    expect(idx('verify-streaming')).toBeGreaterThan(idx('configure-replication'));
    // Backup cron + finalize come last (mirrors deployComposeHA's tail).
    expect(idx('setup-backup-cron')).toBeGreaterThan(idx('verify-streaming'));
    expect(idx('finalize-config')).toBe(names.length - 1);
  });

  it('includes the shipped-bug guard steps shared with single compose', () => {
    const steps = planDeploy('compose-ha');
    for (const guard of ['wait-admin-ready', 'audit-database', 'setup-backup-cron']) {
      expect(steps.find((s) => s.name === guard)).toBeTruthy();
    }
  });

  it('marks the persist + replication + finalize steps `required` (unskippable)', () => {
    // Same forward guard as k8s-ha: the two-node config persistence
    // (persist-pending-config so destroy can recover, finalize-config that
    // promotes deployed) and the replication gate must never be silently
    // gated out of a compose-ha deploy.
    const byName = Object.fromEntries(planDeploy('compose-ha').map((s) => [s.name, s]));
    for (const gate of [
      'persist-pending-config',
      'configure-replication',
      'verify-streaming',
      'finalize-config',
    ]) {
      expect(byName[gate].required).toBe(true);
    }
  });

  it('gates transfer-image on a local or direct build; provisioning is unconditional', () => {
    const byName = Object.fromEntries(planDeploy('compose-ha').map((s) => [s.name, s]));
    // deployComposeHA always reconciled both Pulumi stacks (idempotent) — no
    // warm-skip gate, unlike single compose's provision-server.
    expect(byName['provision-servers'].when).toBeUndefined();
    // The same gate as single compose: push mode pulls from GHCR instead.
    expect(byName['transfer-image'].when({ isComposeLocal: true })).toBe(true);
    expect(byName['transfer-image'].when({ isDirectDeploy: true })).toBe(true);
    expect(byName['transfer-image'].when({})).toBe(false);
    // The per-server remote build is not a step of its own any more.
    expect(byName['remote-build']).toBeUndefined();
  });
});

describe('planDeploy, every tier', () => {
  const TIERS = ['compose', 'compose-ha', 'k8s', 'k8s-ha'] as const;

  it.each(TIERS)('%s is pure: repeated calls produce structurally identical plans', (tier) => {
    // Steps carry `when` closures (fresh per call, so reference-inequal); compare
    // the serializable shape — name, effect, and whether the step is gated.
    const shape = () =>
      planDeploy(tier).map((s) => ({
        name: s.name,
        effect: s.effect,
        gated: typeof s.when === 'function',
      }));
    expect(shape()).toEqual(shape());
  });

  it.each(TIERS)(
    '%s runs the one health gate, then the one TLS gate and its snapshot, once each',
    (tier) => {
      const steps = planDeploy(tier);
      const names = planStepNames(steps);
      const gates = ['verify-health', 'verify-tls', 'snapshot-tls'];
      for (const g of gates)
        expect(
          names.filter((n) => n === g),
          g,
        ).toHaveLength(1);
      const at = gates.map((g) => names.indexOf(g));
      expect(at).toEqual([...at].sort((a, b) => a - b));
      // The same steps every tier: the same effects (effects/gates.js) and gates.
      const byName = Object.fromEntries(steps.map((s) => [s.name, s]));
      expect(gates.map((g) => byName[g].effect)).toEqual([
        'verifyHealth',
        'verifyTlsReady',
        'snapshotTls',
      ]);
      expect(byName['verify-health'].when).toBeUndefined();
      expect(byName['verify-tls'].when({ domain: 'x.com' })).toBe(true);
      expect(byName['verify-tls'].when({ domain: null })).toBe(false);
      expect(byName['snapshot-tls'].when({ tlsState: { state: 'trusted' } })).toBe(true);
      expect(byName['snapshot-tls'].when({ tlsState: { state: 'pending' } })).toBe(false);
    },
  );

  it.each(TIERS)('%s references only effects that exist in the registry', async (tier) => {
    const { EFFECTS } = await import('../../../../src/lib/deploy/effects/index.js');
    for (const step of planDeploy(tier)) {
      expect(typeof EFFECTS[step.effect]).toBe('function');
    }
  });
});
