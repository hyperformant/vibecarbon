/**
 * Resolution pinning for post-failover verification. Inside a pinned scope
 * every HTTP check connects to the promoted node's IP but keeps the domain as
 * `Host` and TLS SNI, so the node must still present the domain's certificate
 * and route by name. Whether the flip published is `dns_failover_flip`'s job
 * (checks/dns-flip.ts).
 *
 * Pinned: `verify-failover` and `verify-failback` on both HA modes
 * (postFailoverResolutionPin), the observability checks of k8s-ha's
 * `reconverge-deploy`, `verify-scale` on compose modes, and `verify-restore`
 * (to what the authoritative servers publish). Never `verify-deploy`, the
 * customer's cold path. The scope lives in an AsyncLocalStorage, like
 * `scenarioContext` in cli-runner.ts, so a pin cannot outlive its step.
 * Why: docs/decisions/2026-08-11-post-failover-checks-dial-the-promoted-address.md
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { hasAutomatedDns } from '../../../src/lib/dns-provider.js';

export interface ResolutionPin {
  /** Apex domain whose records are pinned. Subdomains match too (the flip is apex + wildcard). */
  domain: string;
  /** Address every pinned request connects to. TLS SNI / Host stay on `domain`. */
  ip: string;
  /** Short human reason, logged when the scope is entered. */
  reason: string;
}

const pinStore = new AsyncLocalStorage<ResolutionPin>();

/**
 * Run `fn` with `pin` active. A null/undefined pin runs `fn` unchanged, so
 * callers can compute the pin conditionally without branching at the call site.
 */
export function withResolutionPin<T>(
  pin: ResolutionPin | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!pin) return fn();
  return pinStore.run(pin, fn);
}

/** The pin governing the current async scope, or null outside any pinned scope. */
export function currentResolutionPin(): ResolutionPin | null {
  return pinStore.getStore() ?? null;
}

/** Case/trailing-dot-insensitive: is `hostname` the pinned domain or a subdomain of it? */
export function pinMatchesHost(pin: ResolutionPin, hostname: string): boolean {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/\.$/, '');
  const host = normalize(hostname);
  const domain = normalize(pin.domain);
  if (!host || !domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * The address `hostname` must be dialed at under the active pin, or null when
 * unpinned / out of the pin's domain. Callers fall back to real resolution on
 * null — the pin narrows, it never broadens.
 */
export function pinnedIpFor(hostname: string): string | null {
  const pin = currentResolutionPin();
  if (!pin) return null;
  return pinMatchesHost(pin, hostname) ? pin.ip : null;
}

/**
 * Chromium's `--host-resolver-rules` equivalent of the pin, or null when
 * unpinned. The browser check (checks/frontend-smoke.ts) cannot go through
 * `dnsSafeFetch` — it drives a real browser — so it gets the same pin through
 * the browser's own resolver override. Both the apex and the wildcard are
 * mapped, mirroring what the failover flip writes.
 */
export function chromeHostResolverRules(hostname: string): string | null {
  const pin = currentResolutionPin();
  if (!pin || !pinMatchesHost(pin, hostname)) return null;
  return `MAP ${pin.domain} ${pin.ip},MAP *.${pin.domain} ${pin.ip}`;
}

/**
 * Whether a failover rewrites the environment's apex + wildcard A records. It
 * does in BOTH HA modes whenever the DNS is automated, the same test the CLI
 * makes (src/failover.js detectScenario's 'ha_dns', compose's
 * failoverComposeHA): compose-ha points them at the promoted node, k8s-ha at
 * the promoted cluster's ingress IP. Manual DNS flips nothing.
 *
 * After a flip every resolver that answered before it keeps the old address
 * for the record's TTL, up to 300 s on Linode (src/lib/linode-dns.js), and the
 * retired side answers 404 meanwhile. Steps that probe the domain then must
 * pin (postFailoverResolutionPin) or, for the real CLI, which the pin cannot
 * reach, keep observing past that TTL (checkStatusHealth's recordJustMoved).
 */
export function failoverFlipsRecord(dnsProvider: string | null | undefined): boolean {
  return hasAutomatedDns(dnsProvider);
}

/**
 * The pin for checks that follow a failover or failback, on either HA mode:
 * every request dials `servingIp`, the address the flip wrote (readServingIp:
 * the promoted node on compose-ha, the promoted cluster's ingress IP on
 * k8s-ha), with Host and SNI kept on the domain. Null when no record moved or
 * the address is unknown, so the checks fall back to the public resolvers.
 */
export function postFailoverResolutionPin(opts: {
  stepName: string;
  domain: string;
  envPrefix: string;
  dnsProvider: string | null | undefined;
  servingIp: string | null;
}): ResolutionPin | null {
  if (!failoverFlipsRecord(opts.dnsProvider) || !opts.servingIp) return null;
  return {
    domain: opts.domain,
    ip: opts.servingIp,
    reason: `${opts.stepName}: promoted serving address for ${opts.envPrefix}`,
  };
}
