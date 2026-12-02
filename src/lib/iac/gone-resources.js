/**
 * The resources a `pulumi refresh` cannot drop when they are gone, found
 * before it so they can be dropped first (pruneGoneResources in ./index.js).
 *
 * Some bridged Terraform providers read a resource as gone only when the
 * API's error holds one exact phrase, and for some types the API says
 * something else, so the refresh fails on a resource that is already gone
 * instead of dropping it. A provider class lists those types, with how to
 * read one by id and the API's own not-found wording, in its
 * STATE_GONE_PROBES (Vultr's, and the measurements behind it:
 * ./vultr-gone-resources.js).
 *
 * Only the API's own not-found for that id counts: an HTTP 404 whose `error`
 * is the type's wording. Any other answer (2xx, 401, 403, another 404, a 5xx
 * fetchWithRetry could not get past, a network error) leaves the resource in
 * state for the refresh to read.
 */

/**
 * @typedef {Object} GoneProbe
 * @property {(r: object) => string|null} path - the API path that reads the resource by id, or null when its id cannot be put in one
 * @property {string} readLooksFor - the phrase the provider's Read looks for, which the API's 404 does not contain
 * @property {RegExp} notFound - the API's own not-found wording for the type
 */

/**
 * @typedef {Object} GoneResource
 * @property {string} urn
 * @property {string} type
 * @property {string} name - the logical name (the URN's last segment)
 * @property {string} id
 * @property {string} said - the API's own not-found text
 */

/**
 * The resources of `state` the provider's API says are gone: each one of a
 * type in `probes` is read by id (`provider.readResourceStatus`, all at
 * once), and only an HTTP 404 whose `error` is that type's not-found wording
 * counts. A resource whose URN another state entry shares (the older copy
 * of a replacement, awaiting its delete) counts only when every entry with
 * that URN is gone, since the drop goes by URN. Never throws: a read that
 * throws (the network) leaves its resource in state.
 *
 * @param {{ deployment?: { resources?: object[] } }} state - exportStack's result
 * @param {{ readResourceStatus: (endpoint: string) => Promise<{status: number, error: string|null}> }} provider
 * @param {Readonly<Record<string, GoneProbe>>} probes - the provider class's STATE_GONE_PROBES
 * @returns {Promise<GoneResource[]>} in state order, one per URN
 */
export async function findGoneResources(state, provider, probes) {
  const resources = state?.deployment?.resources ?? [];
  const asked = resources.map((r) => {
    const probe = probes[r?.type];
    const endpoint = probe?.path(r) ?? null;
    return { r, probe, endpoint };
  });
  const answers = await Promise.all(
    asked.map(async ({ probe, endpoint }) => {
      if (!endpoint) return null;
      try {
        const { status, error } = await provider.readResourceStatus(endpoint);
        if (status !== 404 || typeof error !== 'string') return null;
        return probe.notFound.test(error.trim()) ? error.trim() : null;
      } catch {
        return null;
      }
    }),
  );
  const entriesOf = new Map();
  for (const { r } of asked) entriesOf.set(r?.urn, (entriesOf.get(r?.urn) ?? 0) + 1);
  const goneOf = new Map();
  asked.forEach(({ r }, i) => {
    if (answers[i] !== null) goneOf.set(r.urn, [...(goneOf.get(r.urn) ?? []), i]);
  });
  const gone = [];
  for (const [urn, indexes] of goneOf) {
    if (indexes.length !== entriesOf.get(urn)) continue;
    const { r } = asked[indexes[0]];
    gone.push({
      urn,
      type: r.type,
      name: String(urn).split('::').pop(),
      id: r.id,
      said: answers[indexes[0]],
    });
  }
  return gone;
}
