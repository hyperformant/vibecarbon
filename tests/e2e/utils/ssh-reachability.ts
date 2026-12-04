/**
 * Per-run memo of hosts whose SSH port is provably unreachable, so a verify
 * step stops paying full retry budgets against them. The harness opens :22
 * only to the address detected at run start, so a mid-run change of this
 * machine's public address black-holes it, and cloud firewalls drop: each
 * attempt waits out a full connect timeout.
 *
 * Only a connect timeout (the handshake never completed) is memoized. A banner
 * exchange timeout (sshd answered, then dropped the session under MaxStartups)
 * keeps its retries. No TTL: re-probing on a timer is the serial timeout burn
 * this stops. resetSshReachability() runs per scenario in _run-lifecycle.ts;
 * recovery within a scenario needs an explicit un-condemn.
 * Why: docs/decisions/2026-08-11-an-unreachable-ssh-host-is-memoized-for-the-scenario.md
 */

/** host -> the connect-timeout error text that first proved it unreachable. */
const unreachable = new Map<string, string>();

/**
 * Whether the current verify phase's HTTP checks are green. Recorded centrally
 * rather than threaded through every check signature, because the diagnosis is
 * built four layers down (inside the replication retry loop) and the evidence
 * is gathered at the top. Defaults to false — absent evidence, the diagnosis
 * stays neutral rather than blaming the firewall.
 */
let httpEvidenceHealthy = false;

/**
 * Record whether the HTTP surface is serving, for use as evidence in
 * `sshUnreachableDiagnosis`. Call once per verify phase, after the health
 * checks and before any SSH-gated check.
 */
export function noteHttpEvidence(healthy: boolean): void {
  httpEvidenceHealthy = healthy;
}

/**
 * True only for a TCP CONNECT timeout to the SSH port — "ssh: connect to host
 * H port 22: Connection timed out", or a raw ETIMEDOUT/EHOSTUNREACH from the
 * connect syscall.
 *
 * Deliberately NOT true for "Connection timed out during banner exchange"
 * (sshd is up and answering; that is a MaxStartups penalty worth retrying) or
 * for "Connection refused" (something answered — the host is reachable and the
 * firewall is not the story).
 */
export function isSshConnectTimeout(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = text.toLowerCase();
  if (t.includes('banner exchange')) return false;
  if (/connect to host \S+ port \d+: connection timed out/.test(t)) return true;
  if (t.includes('etimedout') && t.includes('connect')) return true;
  return t.includes('no route to host') || t.includes('ehostunreach');
}

/** Record that `host` proved its SSH port unreachable. */
export function noteSshConnectTimeout(host: string, errorText: string): void {
  if (!unreachable.has(host)) unreachable.set(host, errorText.trim());
}

/** The recorded error text if `host` is known-unreachable, else null. */
export function sshUnreachableSince(host: string): string | null {
  return unreachable.get(host) ?? null;
}

/**
 * The diagnosis to attach to every short-circuited check.
 *
 * The operator-CIDR headline is only justified when there is EVIDENCE the node
 * itself is alive — a node that is merely down also black-holes :22, and
 * leading with "your SSH grant is stale" would send triage chasing a firewall
 * while the box is off. Passing HTTP checks against the same deployment are
 * that evidence: serving traffic while :22 is dark is the signature of an
 * access-scoping problem, not an outage. Without it, stay neutral and let the
 * reader weigh both.
 */
export function sshUnreachableDiagnosis(
  host: string,
  httpHealthy: boolean = httpEvidenceHealthy,
): string {
  const head =
    `SSH to ${host}:22 is black-holed (TCP connect timeout) — skipping the remaining ` +
    `SSH-gated checks against it rather than paying another full retry budget. `;
  if (!httpHealthy) {
    return (
      `${head}The node is unreachable on :22. That is either the node being down/rebooting, ` +
      `or inbound :22 no longer matching the operator CIDRs captured at deploy time ` +
      `(a cloud firewall DROPs, which is why this times out instead of refusing). ` +
      `Check the node is running first, then compare \`curl -s https://api.ipify.org\` ` +
      `against \`operatorCidrs\` in .vibecarbon/state.json and the run's "Runner address" line.`
    );
  }
  return (
    `${head}The HTTP checks against this deployment PASSED at the start of this phase, so the ` +
    `app was serving and the node was up — only operator ACCESS is broken. Inbound :22 is scoped to the operator ` +
    `CIDRs captured at deploy time (the runner's own address, in CI too), so the cause is ` +
    `almost certainly this machine's public IP changing mid-run (a cloud firewall DROPs, ` +
    `which is why this times out instead of refusing). Confirm with ` +
    `\`curl -s https://api.ipify.org\` against \`operatorCidrs\` in .vibecarbon/state.json and the ` +
    `run's "Runner address" line, and repair with \`vibecarbon access add\`.`
  );
}

/** Clear the memo and the HTTP evidence — call between scenarios, and in unit tests. */
export function resetSshReachability(): void {
  unreachable.clear();
  httpEvidenceHealthy = false;
}
