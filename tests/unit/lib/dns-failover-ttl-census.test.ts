import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

/**
 * Failover-record TTL census (mitigation-audit cluster 6, 2026-08-16).
 *
 * The customer-visible failover tail is bounded by the record TTL — the
 * measured RTO in docs/rto-rpo.md leans on "the 60s record TTL". The audit
 * found the DNS cluster's fix history was budget-guessing around windows
 * (the verify-failover gate was added and its budget raised past the TTL the
 * SAME DAY, 2026-07-09) until condition-probing landed; the surviving
 * time-shaped dependency is the TTL itself, declared per provider DNS module.
 *
 * This census keeps that dependency honest. One constant, RECORD_TTL in
 * dns-backend-helpers.js, is the TTL every backend writes at, and it stays at
 * or below 60 s. No backend declares a TTL of its own, so a new provider
 * cannot ship failover records at its own number or at a provider default
 * (often 3600 s) that silently multiplies the RTO by 60. The failover flip
 * (upsertApexAndWildcard) writes both records at RECORD_TTL: through the
 * shared apexAndWildcard, from dnsBackend or from a backend's own upsert.
 *
 * Cloudflare is the documented exception: it creates its records with
 * `ttl: 1` (= auto) — flips propagate at the edge, not via resolver caches,
 * so a numeric TTL would be meaningless there.
 */

const DNS_DIR = join(REPO_ROOT, 'src', 'lib');
const helpers = readFileSync(join(DNS_DIR, 'dns-backend-helpers.js'), 'utf-8');

// `*-dns.js` matches exactly the six provider record-writers; the shared
// helpers (dns-propagation.js, dns-provider.js) don't carry the suffix.
const dnsModules = () =>
  readdirSync(DNS_DIR)
    .filter((f) => f.endsWith('-dns.js'))
    .sort();

/** A top-level function's body, from its declaration to its closing brace. */
const bodyOf = (src: string, head: string) => {
  const start = src.indexOf(head);
  if (start === -1) return '';
  const rest = src.slice(start);
  const end = rest.indexOf('\n}\n');
  return end === -1 ? rest : rest.slice(0, end);
};

describe('failover-record TTL census', () => {
  it('one RECORD_TTL, at or below 60s, and no backend declares a TTL of its own', () => {
    const m = helpers.match(/export const RECORD_TTL = (\d+);/);
    expect(m, 'dns-backend-helpers.js declares RECORD_TTL').not.toBeNull();
    expect(
      Number(m?.[1]),
      'RECORD_TTL must stay <= 60s — it bounds the failover RTO',
    ).toBeLessThanOrEqual(60);
    for (const file of dnsModules()) {
      const src = readFileSync(join(DNS_DIR, file), 'utf-8');
      expect(src, `${file}: a TTL constant of its own`).not.toMatch(/const \w*TTL\w* = \d+;/);
      if (file === 'cloudflare-dns.js') expect(src).toContain('ttl = 1');
      else expect(src, `${file} writes at RECORD_TTL`).toMatch(/\bttl = RECORD_TTL\b/);
    }
  });

  it('the failover flip writes both records at RECORD_TTL, never a literal', () => {
    // upsertApexAndWildcard is the failover flip itself: a literal there would
    // leave the census above pinning a constant the flip no longer reads.
    const pair = bodyOf(helpers, 'export function apexAndWildcard(');
    expect(pair).not.toMatch(/\bttl:\s*\d/);
    expect(pair.match(/\bttl:\s*RECORD_TTL\b/g), 'both records at RECORD_TTL').toHaveLength(2);
    // dnsBackend's flip writes that pair.
    const factory = bodyOf(helpers, 'export function dnsBackend(');
    expect(bodyOf(factory, 'async upsertApexAndWildcard(')).toMatch(
      /apexAndWildcard\(domain, ip\)/,
    );
    const own: string[] = [];
    for (const file of dnsModules()) {
      const src = readFileSync(join(DNS_DIR, file), 'utf-8');
      if (file === 'cloudflare-dns.js') continue;
      const body = bodyOf(src, 'export async function upsertApexAndWildcard(');
      if (!body) {
        expect(src, `${file} takes upsertApexAndWildcard from dnsBackend`).toMatch(
          /export const \{[^}]*\bupsertApexAndWildcard\b[^}]*\} = dnsBackend\(/,
        );
        continue;
      }
      own.push(file);
      expect(body, `${file}: upsertApexAndWildcard passes a literal ttl`).not.toMatch(
        /\bttl:\s*\d/,
      );
      expect(body, `${file}: both records through apexAndWildcard`).toMatch(
        /apexAndWildcard\(domain, ip\)/,
      );
    }
    // Hetzner's rrset upsert is the one override; a new one surfaces here.
    expect(own).toEqual(['hetzner-dns.js']);
  });

  it('the census walks real modules (not vacuously green)', () => {
    expect(dnsModules().length).toBeGreaterThanOrEqual(6);
  });
});
