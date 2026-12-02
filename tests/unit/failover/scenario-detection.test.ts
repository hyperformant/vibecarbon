import { describe, expect, it } from 'vitest';
import { detectScenario } from '../../../src/failover.js';
import { DNS_PROVIDERS } from '../../../src/lib/dns-provider.js';
import { recordedEnv } from '../../_shared/recorded-env.js';

/**
 * DNS-seam convergence (2026-08-08): scenario detection collapsed from
 * per-provider strings (ha_cloudflare / ha_hetzner_dns) to one `ha_dns` for
 * ANY registered backend with a persisted zone — which backend flips is a
 * strategy detail (failover.js dnsStrategyFor), not a scenario. The persisted
 * shape is the unified `dns: { provider, zoneId }`. Whether the environment
 * is a pair is the tier registry's answer for the record (isHATier).
 */
const k8sHa = (rest = {}) => recordedEnv('k8s-ha', rest);

describe('detectScenario', () => {
  it('returns ha_dns for EVERY registered DNS backend with a persisted zone', () => {
    for (const id of Object.keys(DNS_PROVIDERS)) {
      expect(detectScenario(k8sHa({ dns: { provider: id, zoneId: 'zone123' } })), id).toBe(
        'ha_dns',
      );
    }
  });

  it('reads both HA tiers as a pair, as each records itself', () => {
    const dns = { provider: 'cloudflare', zoneId: 'zone123' };
    expect(detectScenario(recordedEnv('compose-ha', { dns }))).toBe('ha_dns');
    expect(detectScenario(k8sHa({ dns }))).toBe('ha_dns');
  });

  it('returns ha_manual when the provider is set but the zoneId is missing', () => {
    expect(detectScenario(k8sHa({ dns: { provider: 'hetzner' } }))).toBe('ha_manual');
    expect(detectScenario(k8sHa({ dns: { provider: 'cloudflare' } }))).toBe('ha_manual');
  });

  it('returns ha_manual for manual/absent/unknown DNS (never a silent flip attempt)', () => {
    expect(detectScenario(k8sHa())).toBe('ha_manual');
    expect(detectScenario(k8sHa({ dns: {} }))).toBe('ha_manual');
    expect(detectScenario(k8sHa({ dns: { provider: 'manual' } }))).toBe('ha_manual');
    // Unknown provider ids degrade to manual instructions rather than
    // throwing or (worse, the pre-convergence hazard) flipping via the
    // wrong cloud's API.
    expect(detectScenario(k8sHa({ dns: { provider: 'route53', zoneId: 'z' } }))).toBe('ha_manual');
  });

  it('returns single_server when no HA configured', () => {
    const dns = { provider: 'cloudflare', zoneId: 'zone123' };
    expect(detectScenario({})).toBe('single_server');
    expect(detectScenario({ ha: false })).toBe('single_server');
    expect(detectScenario({ ha: { enabled: false } })).toBe('single_server');
    expect(detectScenario(recordedEnv('compose', { dns }))).toBe('single_server');
    expect(detectScenario(recordedEnv('k8s', { dns }))).toBe('single_server');
  });
});
