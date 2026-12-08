/**
 * The deleteServer body four providers share (Hetzner, DigitalOcean, Linode,
 * Vultr): one REST resource per server, DELETEd, then optionally polled
 * until it is gone. Scaleway's delete is a different flow (volumes and
 * flexible IPs) and keeps its own.
 *
 * Each provider passes what is its own: the server's path, how long to wait,
 * and whether its no-wait DELETE goes through apiRequest or bare; a refusal
 * is read through the class's errorReason (refusalReason). The transports are each provider's on purpose
 * (see HetznerProvider.deleteServer): apiRequest adds a JSON Content-Type,
 * the wait path's bareRequest does not, and the poll probe is a plain,
 * un-retried fetch.
 */

import { pollUntil } from '../retry.js';
import { refusalReason } from './base.js';
// For its dispatcher: a connection still opening is closed when the command ends.
import '../fetch-retry.js';

/**
 * DELETE a server; refuse unless the answer is ok or a 404 (already gone);
 * with `waitUntilGone`, poll GET until it 404s.
 *
 * @param {{apiRequest: Function, bareRequest: Function, authHeaders: () => Record<string, string>, constructor: {API_BASE: string}}} provider
 * @param {string} path - the server's path under the provider's API_BASE
 * @param {number|string} serverId - named in the poll's description
 * @param {object} how
 * @param {boolean} how.waitUntilGone
 * @param {number} [how.budgetMs] - how long to wait for the 404 (default 60 s)
 * @param {boolean} [how.bareDelete] - the no-wait DELETE is bare too (Vultr)
 * @returns {Promise<void|boolean>} undefined without waitUntilGone; with it,
 *   true if the server was there at DELETE time, false if already gone
 */
export async function deleteServerAt(
  provider,
  path,
  serverId,
  { waitUntilGone, budgetMs = 60_000, bareDelete = false },
) {
  const response =
    waitUntilGone || bareDelete
      ? await provider.bareRequest(path, { method: 'DELETE' })
      : await provider.apiRequest(path, { method: 'DELETE' });

  if (!response.ok && response.status !== 404) {
    throw new Error(
      `Failed to delete server: ${await refusalReason(provider.constructor, response)}`,
    );
  }
  if (!waitUntilGone) return;

  if (response.status !== 404) {
    // A throwing probe (transient) is treated as falsy and retried; on budget
    // exhaustion we simply stop waiting — the return value below is unaffected.
    await pollUntil(
      async () => {
        const probe = await fetch(`${provider.constructor.API_BASE}${path}`, {
          headers: provider.authHeaders(),
        });
        return probe.status === 404;
      },
      {
        budgetMs,
        initialDelayMs: 2_000,
        backoffFactor: 1,
        description: `server ${serverId} deletion`,
      },
    ).catch(() => {});
  }

  return response.status !== 404;
}
