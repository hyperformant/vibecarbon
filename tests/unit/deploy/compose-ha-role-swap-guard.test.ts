import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

// A compose-HA failover persists the swap by exchanging ha.primary and
// ha.standby (swapHaRoles): servers[] order, entry names, each entry's `stack`
// and the Pulumi stack names are all untouched. `vibecarbon deploy` then
// RECONVERGES by role (Task 3b): the promoted node stays the primary and the
// retired node is rebuilt as the standby (compose-ha-reconverge.test.ts covers
// the effects). Until that deploy verified streaming, failover refuses the
// swapped env.
//
// These tests pin the detector's semantics, the reconverge preconditions'
// position (ahead of every infra mutation), and the recovery text.

// Stop executeDeployment at the statement that follows the guard. The no-fire
// cases then prove two things at once: the guard let the deploy through, and it
// sits ahead of even the host-tooling preflight — hence ahead of the operator
// firewall patch, the S3 bucket creation, the image push and the DNS warm-up.
// The reconverge readiness reads run after the operator-IP check, so those
// cases let preflight through and stop at the StateTracker (the next mutation).
const stops = vi.hoisted(() => ({ atPreflight: true }));
vi.mock('../../../src/lib/deploy/preflight.js', () => ({
  checkDeployPrerequisites: () => {
    if (stops.atPreflight) throw new Error('STOP_AFTER_ROLE_SWAP_GUARD');
  },
  // Evaluated as checkDeployPrerequisites's `env` argument (the file-aware
  // `[fileEnv, shellEnv]` pair) — inert here, the call above is the stop.
  operatorCheckEnvs: () => [],
}));

// The first two mutations executeDeployment would perform on an already-deployed
// environment: ensureOperatorIpAccess PATCHES the live cloud firewall, and the
// StateTracker constructor writes deploy state to disk. Mocked so the refusal
// case can assert neither was reached — the guard must be ahead of mutations,
// not merely ahead of the tooling preflight.
const ensureOperatorIpAccess = vi.fn(async () => ({ added: false }));
const StateTracker = vi.fn();
vi.mock('../../../src/lib/operator-ip.js', () => ({
  ensureOperatorIpAccess: (...args: unknown[]) => ensureOperatorIpAccess(...args),
}));
vi.mock('../../../src/lib/deploy/state.js', () => ({
  StateTracker: class {
    constructor(...args: unknown[]) {
      StateTracker(...args);
      throw new Error('STOP_AT_STATE_TRACKER');
    }
  },
}));

// The machine that deployed these environments, so their deploy key is here
// (deploy-key-refusal.test.ts drives a machine without it).
vi.mock('../../../src/lib/deploy/deploy-key.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  requireDeployKey: () => {},
}));

// The reconverge preconditions read each node's replica state and the apex A
// records before any mutation; answered here from a per-ip model.
const replica = vi.hoisted(() => ({
  inRecovery: {} as Record<string, boolean | null>,
  dns: [] as string[],
}));
vi.mock('../../../src/lib/deploy/failover-guard.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    readReplicaState: async ({ exec }: { exec: (sql: string) => Promise<string> }) => {
      const ip = await exec('ip');
      const inRecovery = replica.inRecovery[ip] ?? null;
      return {
        inRecovery,
        systemIdentifier: inRecovery === null ? null : '7311',
        replayLsn: null,
        receiverStatus: null,
        lastMsgAgeS: null,
      };
    },
  };
});
vi.mock('../../../src/lib/deploy/compose/ha.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, composePsqlRunner: (ip: string) => async () => ip };
});
vi.mock('../../../src/lib/deploy/public-dns-lookup.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, resolvePublicA: async () => replica.dns };
});
// The retirement fence reaches the retired node over ssh (retired-fence.test.ts
// drives it); here it only has to run, in order, ahead of the readiness reads.
const reconcileRetiredFence = vi.fn(async () => ({ fenced: [], unreachable: [] }));
vi.mock('../../../src/lib/deploy/retired-fence.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    reconcileRetiredFence: (...a: unknown[]) => reconcileRetiredFence(...(a as [])),
  };
});

const {
  assertNoComposeHaRoleSwap,
  composeHaFailoverRecoveryInstructions,
  composeHaStandbyResyncHint,
  detectComposeHaRoleSwap,
} = await import('../../../src/lib/deploy/compose/ha-role-swap.js');
const { executeDeployment } = await import('../../../src/lib/deploy/orchestrator.js');
const { TIERS } = await import('../../../src/lib/deploy/tier-registry.js');

const PROJECT = 'testapp';
const ENV = 'prod';

/** The exact servers[] shape haPersistPendingConfig writes: each entry carries
 *  its stack and no role. */
const composeHaServers = () => [
  {
    name: `${PROJECT}-${ENV}-primary`,
    stack: `${ENV}-primary`,
    id: 101,
    ip: '10.0.0.1',
    region: 'nbg1',
    serverType: 'cx23',
  },
  {
    name: `${PROJECT}-${ENV}-standby`,
    stack: `${ENV}-standby`,
    id: 102,
    ip: '10.0.0.2',
    region: 'fsn1',
    serverType: 'cx23',
  },
];

/** The saved roles (resolvePair): the stack serving each. */
const roles = (primary: string, standby: string) => ({
  primary: { stack: `${ENV}-${primary}` },
  standby: { stack: `${ENV}-${standby}` },
});

const healthyComposeHa = () => ({
  deployMode: 'compose-ha',
  ha: { enabled: true, failoverRegion: 'fsn1', ...roles('primary', 'standby') } as Record<
    string,
    unknown
  >,
  region: 'nbg1',
  secondaryRegion: 'fsn1',
  servers: composeHaServers() as Array<Record<string, unknown>>,
});

/** Exactly what a compose failover persists: ha.primary and ha.standby exchanged. */
const swappedComposeHa = () => ({
  ...healthyComposeHa(),
  region: 'fsn1',
  secondaryRegion: 'nbg1',
  ha: { enabled: true, failoverRegion: 'nbg1', ...roles('standby', 'primary') },
  lastFailover: '2026-08-10T22:15:00.000Z',
});

/** One healthy config per tier — the census below asserts this map stays in
 *  step with TIERS, so a fifth tier can't be added without deciding whether the
 *  guard applies to it. */
const HEALTHY_BY_TIER: Record<string, Record<string, unknown>> = {
  compose: {
    deployMode: 'compose',
    servers: [{ name: `${PROJECT}-${ENV}`, id: 1, ip: '10.0.0.9', region: 'nbg1' }],
  },
  'compose-ha': healthyComposeHa(),
  k8s: {
    deployMode: 'kubernetes',
    servers: [
      { name: 'master', ip: '10.0.1.1', region: 'nbg1', role: 'master' },
      { name: 'db', ip: '10.0.1.2', region: 'nbg1', role: 'db' },
      { name: 'worker-1', ip: '10.0.1.3', region: 'nbg1', role: 'worker' },
    ],
  },
  'k8s-ha': {
    deployMode: 'kubernetes',
    secondaryRegion: 'fsn1',
    ha: {
      enabled: true,
      primary: { stack: `${ENV}-primary`, region: 'nbg1' },
      standby: { stack: `${ENV}-standby`, region: 'fsn1' },
    },
    servers: [
      { name: 'primary', stack: `${ENV}-primary`, ip: '10.0.2.1', dbIp: '10.0.2.2' },
      { name: 'standby', stack: `${ENV}-standby`, ip: '10.0.2.3', dbIp: '10.0.2.4' },
    ],
  },
};

const detect = (envConfig: unknown) =>
  detectComposeHaRoleSwap({ projectName: PROJECT, environment: ENV, envConfig });

describe('compose-HA role-swap detector', () => {
  it('fires on the post-failover shape: ha.primary names the -standby stack', () => {
    const detail = detect(swappedComposeHa());
    expect(detail).not.toBeNull();
    expect(detail.byStack.primary.ip).toBe('10.0.0.1');
    expect(detail.byStack.primary.role).toBe('standby');
    expect(detail.byStack.standby.ip).toBe('10.0.0.2');
    expect(detail.byStack.standby.role).toBe('primary');
    expect(detail.lastFailover).toBe('2026-08-10T22:15:00.000Z');
  });

  it('does not fire on a symmetric compose-HA config', () => {
    expect(detect(healthyComposeHa())).toBeNull();
  });

  // Identity is the recorded `stack`, never a name: a renamed project, or
  // scale's blue-green replacement (it spreads the original entry and stamps
  // `providerServerName` with the provider name of the server's CURRENT
  // role), can leave the names pointing anywhere.
  it('still fires when the project was renamed (identity is the stack, not the name)', () => {
    const renamed = swappedComposeHa();
    renamed.servers = renamed.servers.map((s) => ({
      ...s,
      name: String(s.name).replace(`${PROJECT}-${ENV}-`, 'oldname-oldenv-'),
    }));
    expect(detect(renamed)).not.toBeNull();
  });

  it('still fires when the names carry no stack at all', () => {
    const swapped = swappedComposeHa();
    swapped.servers = swapped.servers.map((s) => ({
      ...s,
      providerServerName: s.name,
      name: s.stack === `${ENV}-primary` ? 'standby' : 'primary',
    }));
    expect(detect(swapped)).not.toBeNull();
  });

  it('fires on the crosswise scale-after-failover shape (names crosswise to the stacks)', () => {
    const crosswise = {
      ...swappedComposeHa(),
      servers: [
        {
          name: `${PROJECT}-${ENV}-primary`,
          stack: `${ENV}-primary`,
          providerServerName: `${PROJECT}-${ENV}-standby`,
          ip: '10.0.0.1',
        },
        {
          name: `${PROJECT}-${ENV}-standby`,
          stack: `${ENV}-standby`,
          providerServerName: `${PROJECT}-${ENV}-primary`,
          ip: '10.0.0.2',
        },
      ],
    };
    const detail = detect(crosswise);
    expect(detail).not.toBeNull();
    expect(detail.byStack.primary.ip).toBe('10.0.0.1');
    expect(detail.byStack.standby.ip).toBe('10.0.0.2');
  });

  it('fires on the mirror of the crosswise shape (servers[] order says nothing)', () => {
    const mirrored = {
      ...swappedComposeHa(),
      servers: [
        {
          name: `${PROJECT}-${ENV}-standby`,
          stack: `${ENV}-standby`,
          providerServerName: `${PROJECT}-${ENV}-primary`,
          ip: '10.0.0.2',
        },
        {
          name: `${PROJECT}-${ENV}-primary`,
          stack: `${ENV}-primary`,
          providerServerName: `${PROJECT}-${ENV}-standby`,
          ip: '10.0.0.1',
        },
      ],
    };
    const detail = detect(mirrored);
    expect(detail).not.toBeNull();
    expect(detail.byStack.primary.ip).toBe('10.0.0.1');
    expect(detail.byStack.standby.ip).toBe('10.0.0.2');
  });

  it('stays silent when a scaled env was never failed over (the roles still name their stacks)', () => {
    const scaledOnly = {
      ...healthyComposeHa(),
      servers: [
        {
          name: `${PROJECT}-${ENV}-primary`,
          stack: `${ENV}-primary`,
          providerServerName: `${PROJECT}-${ENV}-standby`,
          ip: '10.0.0.1',
        },
        {
          name: `${PROJECT}-${ENV}-standby`,
          stack: `${ENV}-standby`,
          providerServerName: `${PROJECT}-${ENV}-primary`,
          ip: '10.0.0.2',
        },
      ],
    };
    expect(detect(scaledOnly)).toBeNull();
  });

  it('does not fire on a pair not on record (no ha.primary / ha.standby)', () => {
    const unrecorded = healthyComposeHa();
    unrecorded.ha = { enabled: true, failoverRegion: 'fsn1' };
    expect(detect(unrecorded)).toBeNull();
  });

  it('does not fire on stacks outside the pair the environment is born with', () => {
    const foreign = swappedComposeHa();
    foreign.ha = {
      enabled: true,
      primary: { stack: 'other-standby' },
      standby: { stack: 'other-primary' },
    };
    expect(detect(foreign)).toBeNull();
  });

  it('refuses when both roles name the SAME stack, naming the record to fix', () => {
    const ambiguous = swappedComposeHa();
    ambiguous.ha = { enabled: true, ...roles('primary', 'primary') };
    expect(() => detect(ambiguous)).toThrow(
      /both name stack prod-primary.*Set ha\.primary\.stack and ha\.standby\.stack/,
    );
  });

  it('does not fire with only one role on record', () => {
    const half = healthyComposeHa();
    half.ha = { enabled: true, primary: { stack: `${ENV}-standby` } };
    expect(detect(half)).toBeNull();
  });

  it('does not fire on a partially-provisioned env (servers still empty)', () => {
    expect(detect({ deployMode: 'compose-ha', status: 'deploying', servers: [] })).toBeNull();
    expect(detect({ deployMode: 'compose-ha' })).toBeNull();
    expect(detect(undefined)).toBeNull();
  });
});

describe('compose-HA role-swap detector — tier census', () => {
  it('covers every tier in the registry', () => {
    expect(Object.keys(HEALTHY_BY_TIER).sort()).toEqual([...TIERS].sort());
  });

  for (const tier of TIERS) {
    it(`does not fire on a healthy ${tier} config`, () => {
      expect(detect(HEALTHY_BY_TIER[tier])).toBeNull();
    });
  }

  // k8s-HA has its own role reconciler (swapHaRoles writes ha.primary/ha.standby
  // wholesale and orchestrator.js derives haStacks from them), so its
  // post-failover config MUST stay deployable — that reconverge deploy is a
  // green e2e step.
  it('does not fire on a post-failover k8s-HA config (it has its own reconverge path)', () => {
    const k8sHa = structuredClone(HEALTHY_BY_TIER['k8s-ha']) as {
      ha: { primary: unknown; standby: unknown };
    };
    [k8sHa.ha.primary, k8sHa.ha.standby] = [k8sHa.ha.standby, k8sHa.ha.primary];
    expect(detect(k8sHa)).toBeNull();
  });
});

describe('compose-HA failover refusal on a swapped env (R4 until the reconverge)', () => {
  const refusal = (envConfig: Record<string, unknown>) => {
    try {
      assertNoComposeHaRoleSwap({ projectName: PROJECT, environment: ENV, envConfig });
      return '';
    } catch (err) {
      return (err as Error).message;
    }
  };
  const message = refusal(swappedComposeHa());

  it('names the environment, both nodes and the stack each was born as', () => {
    expect(message).toContain(`"${ENV}"`);
    expect(message).toContain('10.0.0.2');
    expect(message).toContain('10.0.0.1');
    expect(message).toContain(`${ENV}-standby`);
    expect(message).toContain(`${ENV}-primary`);
  });

  it('names vibecarbon deploy as the way back, never destroy + restore', () => {
    expect(message).toContain(`vibecarbon deploy ${ENV}`);
    expect(message).not.toContain('vibecarbon destroy');
    expect(message).not.toContain('vibecarbon restore');
    expect(message).not.toMatch(/—/);
  });

  it('offers no bypass flag', () => {
    expect(message).not.toMatch(/-force|--force|-allow|bypass|override/i);
  });

  it('stays silent on a symmetric config', () => {
    expect(refusal(healthyComposeHa())).toBe('');
  });

  it('stays silent once a deploy reconverged the swapped pair (lastFailover cleared)', () => {
    const { lastFailover: _lf, ...reconverged } = swappedComposeHa();
    expect(refusal(reconverged)).toBe('');
  });
});

describe('deploy path wiring', () => {
  const gathered = (envConfig: Record<string, unknown>) => ({
    projectConfig: { projectName: PROJECT, environments: { [ENV]: envConfig } },
    envConfig,
    environment: ENV,
    domain: 'prod.example.com',
    config: { environment: ENV, deployMode: envConfig.deployMode, ha: envConfig.ha },
  });

  beforeEach(() => {
    ensureOperatorIpAccess.mockClear();
    StateTracker.mockClear();
    reconcileRetiredFence.mockClear();
    stops.atPreflight = true;
    replica.inRecovery = { '10.0.0.2': false, '10.0.0.1': false };
    replica.dns = ['10.0.0.2'];
  });

  it('reconverges a swapped compose-HA environment instead of refusing it', async () => {
    stops.atPreflight = false;
    await expect(executeDeployment({}, gathered(swappedComposeHa()))).rejects.toThrow(
      'STOP_AT_STATE_TRACKER',
    );
    // The retired node is fenced first, once SSH is let in.
    expect(reconcileRetiredFence).toHaveBeenCalledTimes(1);
    expect(reconcileRetiredFence.mock.calls[0]?.[0]).toMatchObject({
      environment: 'prod',
      tier: 'compose-ha',
    });
  });

  // The readiness reads follow the operator-IP check (an operator whose IP
  // changed must be let back in before the first SSH read), and precede every
  // later mutation: the StateTracker and everything after it.
  it('refuses after the operator-IP check, before any later mutation, while the promoted node is in recovery', async () => {
    stops.atPreflight = false;
    replica.inRecovery['10.0.0.2'] = true;
    await expect(executeDeployment({}, gathered(swappedComposeHa()))).rejects.toThrow(
      /still in recovery.*vibecarbon failover prod/,
    );
    expect(ensureOperatorIpAccess).toHaveBeenCalledTimes(1);
    expect(StateTracker).not.toHaveBeenCalled();
  });

  it('refuses after the operator-IP check, before any later mutation, while DNS is elsewhere', async () => {
    stops.atPreflight = false;
    replica.dns = ['10.0.0.1'];
    await expect(executeDeployment({}, gathered(swappedComposeHa()))).rejects.toThrow(
      /not the promoted primary 10\.0\.0\.2/,
    );
    expect(ensureOperatorIpAccess).toHaveBeenCalledTimes(1);
    expect(StateTracker).not.toHaveBeenCalled();
  });

  it('refuses before any infra mutation while a failover journal is set', async () => {
    const env = { ...swappedComposeHa(), ha: { enabled: true, failoverInFlight: { id: 'j' } } };
    await expect(executeDeployment({}, gathered(env))).rejects.toThrow(/vibecarbon failover prod/);
    expect(ensureOperatorIpAccess).not.toHaveBeenCalled();
    expect(StateTracker).not.toHaveBeenCalled();
    expect(reconcileRetiredFence).not.toHaveBeenCalled();
  });

  it('refuses a k8s-HA deploy too while a failover journal is set (its final save would drop it)', async () => {
    const env = {
      ...HEALTHY_BY_TIER['k8s-ha'],
      ha: { enabled: true, failoverInFlight: { id: 'j', target: 'standby' } },
    };
    await expect(executeDeployment({}, gathered(env))).rejects.toThrow(
      /a failover is still in flight.*run `vibecarbon failover prod` to finish it/,
    );
    expect(ensureOperatorIpAccess).not.toHaveBeenCalled();
  });

  it('lets a symmetric compose-HA environment through to the rest of the deploy', async () => {
    await expect(executeDeployment({}, gathered(healthyComposeHa()))).rejects.toThrow(
      'STOP_AFTER_ROLE_SWAP_GUARD',
    );
  });

  it('lets every other tier through', async () => {
    for (const tier of TIERS.filter((t: string) => t !== 'compose-ha')) {
      await expect(executeDeployment({}, gathered(HEALTHY_BY_TIER[tier]))).rejects.toThrow(
        'STOP_AFTER_ROLE_SWAP_GUARD',
      );
    }
  });
});

describe('failover recovery instructions', () => {
  const lines = composeHaFailoverRecoveryInstructions({
    envName: ENV,
    promotedIp: '10.0.0.2',
    retiredIp: '10.0.0.1',
  });

  it('names the promoted node as the one holding the writes', () => {
    expect(lines.join('\n')).toContain('10.0.0.2');
  });

  it('names vibecarbon deploy as the rebuild of the retired node', () => {
    const text = lines.join('\n');
    expect(text).toContain(`vibecarbon deploy ${ENV}`);
    expect(text).toMatch(/rebuilds 10\.0\.0\.1 as the new standby/);
    expect(text).not.toMatch(/do not run/i);
  });

  it('is what failoverComposeHA prints — the old "Redeploy to update configuration" is gone', () => {
    const haSource = readRepoFile('src/lib/deploy/compose/ha.js');
    // The compose backend's recovery lines ARE these instructions (a call, so
    // an import alone can't satisfy the pin), and the one flow prints the
    // backend's lines under the heading, after the success line.
    const lines = haSource.slice(haSource.indexOf('recoveryLines: () =>'));
    expect(lines.slice(0, 200)).toContain('composeHaFailoverRecoveryInstructions({');
    const flow = readRepoFile('src/lib/deploy/failover-flow.js');
    const renderRegion = flow.slice(flow.indexOf("p.log.success('Failover complete')"));
    expect(renderRegion).not.toBe('');
    expect(renderRegion).toContain('Recovery instructions:');
    expect(renderRegion).toContain('backend.recoveryLines()');
    expect(haSource).not.toContain('Redeploy to update configuration');
  });
});

describe('standby resync hint (restore.js post-restore re-seed)', () => {
  const hint = (envConfig: Record<string, unknown>) =>
    composeHaStandbyResyncHint({ projectName: PROJECT, environment: ENV, envConfig });

  it('still names deploy as the resync for a symmetric environment', () => {
    expect(hint(healthyComposeHa())).toBe(
      `Run \`vibecarbon deploy ${ENV}\` to resync the standby.`,
    );
  });

  it('names deploy as the role-aware rebuild on a swapped environment', () => {
    const text = hint(swappedComposeHa());
    expect(text).toContain(`vibecarbon deploy ${ENV}`);
    expect(text).toMatch(/rebuilds the standby/);
  });

  it('names failover first while a failover is in flight', () => {
    const text = hint({ ...swappedComposeHa(), ha: { failoverInFlight: { id: 'j' } } });
    expect(text).toContain(`vibecarbon failover ${ENV}`);
  });

  it('is the hint restore.js actually renders', () => {
    const restoreSource = readRepoFile('src/restore.js');
    expect(restoreSource).toContain('composeHaStandbyResyncHint({');
    expect(restoreSource).not.toContain('to resync the standby.`');
  });
});
