/**
 * compose-ha scale: exactly ONE arm may write apex/wildcard DNS.
 *
 * RCA 2026-08-16 (run 31970876667, compose-ha scale FAIL): both parallel
 * blue-green arms called upsertApexAndWildcard with THEIR OWN new IP.
 * Hetzner's "upsert" is list → delete → create (no PUT), so the two writers
 * interleaved into `Failed to create DNS record: RRSet(s) already
 * exist(s)`. The race predates the failure: the old sequential code's
 * last-writer-wins was documented as benign, but deploy's setupHA points
 * apex at the PRIMARY only and failover is the only legitimate repointer —
 * a standby arm writing apex→standby-IP would strand production traffic on
 * the pilot-light standby. The 409 made a latent correctness bug loud.
 *
 * Rule: the standby's replacement never touches apex DNS. The primary's
 * replacement (or the single server on non-HA compose) does.
 */
import { describe, expect, it } from 'vitest';
import { shouldUpdateApexDns } from '../../../src/scale.js';
import { readRepoFile } from '../../_shared/source-files.js';

const SCALE_SRC = readRepoFile('src', 'scale.js');

/** A compose-ha pair: the roles name the stacks (resolvePair). */
const PAIR = {
  deployMode: 'compose-ha',
  ha: { enabled: true, primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } },
};
const PRIMARY_ARM = { stack: 'prod-primary', ip: '10.0.0.1' };
const STANDBY_ARM = { stack: 'prod-standby', ip: '10.0.0.2' };

describe('shouldUpdateApexDns', () => {
  it('the standby arm never writes apex DNS', () => {
    expect(shouldUpdateApexDns(PAIR, STANDBY_ARM)).toBe(false);
  });

  it('the primary arm writes apex DNS', () => {
    expect(shouldUpdateApexDns(PAIR, PRIMARY_ARM)).toBe(true);
  });

  it('after a failover the role, not the stack, decides: the -standby stack writes', () => {
    const swapped = {
      ...PAIR,
      ha: { ...PAIR.ha, primary: PAIR.ha.standby, standby: PAIR.ha.primary },
    };
    expect(shouldUpdateApexDns(swapped, STANDBY_ARM)).toBe(true);
    expect(shouldUpdateApexDns(swapped, PRIMARY_ARM)).toBe(false);
  });

  it('a non-HA single server (no role) writes apex DNS', () => {
    expect(shouldUpdateApexDns({ deployMode: 'compose' }, { ip: '10.0.0.1' })).toBe(true);
  });

  it('an HA pair yields exactly one writer — the race is structurally impossible', () => {
    const arms = [PRIMARY_ARM, STANDBY_ARM];
    expect(arms.filter((arm) => shouldUpdateApexDns(PAIR, arm))).toHaveLength(1);
  });
});

describe('scaleServers wiring', () => {
  it('step 9a (updateDNS + propagation wait) is gated on shouldUpdateApexDns', () => {
    // Structural pin: the per-arm pipeline's DNS block must consult the
    // predicate — a bare `if (domain)` reintroduces the two-writer race.
    const GUARD = /if\s*\(domain\s*&&\s*shouldUpdateApexDns\(envConfig,\s*server\)\)/;
    expect(SCALE_SRC).toMatch(GUARD);
    // And the perf-tagged updateDNS call lives inside that gated block
    // (within a few hundred chars of the guard).
    const guardIdx = SCALE_SRC.search(GUARD);
    const updateIdx = SCALE_SRC.indexOf("'scale.updateDNS'", guardIdx);
    expect(guardIdx).toBeGreaterThan(-1);
    expect(updateIdx).toBeGreaterThan(guardIdx);
    expect(updateIdx - guardIdx).toBeLessThan(600);
  });
});
