import { pollUntil } from '../../retry.js';

// A kubelet renews its node Lease every 10 s, so two renewals past the first
// read mean it has been up for at least that long. One is not enough: the
// first can land seconds after the kubelet starts, before it has told the API
// that its pods died with the reboot.
const RENEWALS_REQUIRED = 2;
const BUDGET_MS = 300_000;
const INTERVAL_MS = 3000;

/**
 * Wait until every node's kubelet renews its Lease: after a resize the API
 * shows a dead node and its pods Ready for about 40 s, and a renewal is what
 * a dead kubelet cannot fake. The first read is the baseline.
 * Why: docs/decisions/2026-11-06-scale-waits-for-kubelets-to-check-in.md
 *
 * @param {object} options
 * @param {() => string|Promise<string>} options.readLeases `kubectl get leases
 *   -n kube-node-lease -o json` output. May throw while the API comes back.
 * @param {number} [options.budgetMs]
 * @param {number} [options.intervalMs] Must stay under the 10 s renew period,
 *   or two renewals can fall between reads and count as one.
 * @param {() => number} [options.now] clock seam for pollUntil
 * @param {(ms: number) => Promise<unknown>} [options.sleep] sleep seam for pollUntil
 * @returns {Promise<{settled: boolean, pending: string[]}>} Never throws at the
 *   budget: the pod wait that follows reports the real state better.
 */
export async function waitForKubeletsRenewing({
  readLeases,
  budgetMs = BUDGET_MS,
  intervalMs = INTERVAL_MS,
  now,
  sleep,
}) {
  /** @type {Map<string, {renewTime: string, renewals: number}>} */
  const nodes = new Map();
  const pending = () =>
    [...nodes].filter(([, n]) => n.renewals < RENEWALS_REQUIRED).map(([name]) => name);

  const probe = async () => {
    const { items } = JSON.parse(await readLeases());
    const current = new Map(items.map((l) => [l.metadata.name, l.spec.renewTime]));
    for (const name of nodes.keys()) if (!current.has(name)) nodes.delete(name);
    for (const [name, renewTime] of current) {
      const node = nodes.get(name);
      if (!node) nodes.set(name, { renewTime, renewals: 0 });
      else if (node.renewTime !== renewTime) {
        node.renewTime = renewTime;
        node.renewals += 1;
      }
    }
    return nodes.size > 0 && pending().length === 0;
  };

  try {
    await pollUntil(probe, {
      budgetMs,
      initialDelayMs: intervalMs,
      backoffFactor: 1,
      description: 'kubelets renewing their node leases',
      now,
      sleep,
    });
    return { settled: true, pending: [] };
  } catch {
    return { settled: false, pending: pending() };
  }
}
