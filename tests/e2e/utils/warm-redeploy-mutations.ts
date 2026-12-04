/**
 * Source mutations for the `warm-redeploy-change` e2e step.
 *
 * E2E almost always cold-deploys, yet two "the gate said nothing changed"
 * bugs shipped in the state-resumed path (#202 skipped the k3s apply, #234
 * left PGDATA on local-path). This step changes something, redeploys against
 * existing state, and proves the change is live.
 *
 * The mutators are pure string-in/string-out so their anchoring is
 * unit-tested against the real template, and each throws when its anchor is
 * missing: a mutation that quietly no-ops would make the step assert nothing.
 *
 *   - ConfigMap (`k8s/base/config/configmap.yaml`): an additive key on
 *     `vibecarbon-config`, which nothing reconciles away; read with one
 *     jsonpath. Not `spec.replicas`: the HPA owns that field.
 *   - App source (`src/server/routes/health.ts`): an additive Hono route whose
 *     body is the marker, checked with one HTTP GET.
 *
 * Both are ordinary customer edits, no test-only escape hatch.
 */

/** ConfigMap key carrying the marker. Namespaced so it can never collide. */
export const WARM_REDEPLOY_CONFIGMAP_KEY = 'E2E_WARM_REDEPLOY_MARKER';

/** ConfigMap object the key is added to (base/config/configmap.yaml). */
export const WARM_REDEPLOY_CONFIGMAP_NAME = 'vibecarbon-config';

/** Route path appended to the health router; served at /api/health<this>. */
const WARM_REDEPLOY_ROUTE_PATH = '/e2e-warm-marker';

/** Full public path of the marker route. */
export const WARM_REDEPLOY_ROUTE_URL_PATH = `/api/health${WARM_REDEPLOY_ROUTE_PATH}`;

/** Project-relative paths the step mutates. */
export const WARM_REDEPLOY_MANIFEST_FILE = 'k8s/base/config/configmap.yaml';
export const WARM_REDEPLOY_APP_FILE = 'src/server/routes/health.ts';

/**
 * Build the marker value. Constrained to `[a-z0-9-]` on purpose: it is
 * embedded in YAML (unquoted-safe), in a TypeScript string literal, and
 * compared byte-for-byte out of an HTTP body and a kubectl jsonpath — no
 * quoting or escaping anywhere in that chain.
 */
export function warmRedeployMarker(seed: string): string {
  const clean = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `e2e-warm-${clean || 'run'}`;
}

/**
 * Insert `<KEY>: "<marker>"` as the first entry of the ConfigMap's `data:`
 * block. Anchors on the top-level `data:` line rather than on any particular
 * existing key, so re-ordering or renaming the map's contents cannot rot this.
 *
 * Idempotent: re-applying with the same marker returns the input unchanged, so
 * a retried step cannot stack duplicate keys (which YAML would reject).
 */
export function mutateConfigMapManifest(yaml: string, marker: string): string {
  const entry = `  ${WARM_REDEPLOY_CONFIGMAP_KEY}: "${marker}"`;
  if (yaml.includes(`${WARM_REDEPLOY_CONFIGMAP_KEY}: "${marker}"`)) return yaml;

  const lines = yaml.split('\n');
  // Drop a previous marker (different value) so a re-run replaces rather than
  // duplicates the key.
  const deduped = lines.filter((l) => !l.trimStart().startsWith(`${WARM_REDEPLOY_CONFIGMAP_KEY}:`));
  const dataIdx = deduped.indexOf('data:');
  if (dataIdx === -1) {
    throw new Error(
      `mutateConfigMapManifest: no top-level \`data:\` line in ${WARM_REDEPLOY_MANIFEST_FILE} — ` +
        'the template was reshaped and this mutation would have silently no-opped.',
    );
  }
  deduped.splice(dataIdx + 1, 0, entry);
  return deduped.join('\n');
}

/**
 * Append a marker route to the health router, immediately before its export.
 * Anchors on the `export { healthRoutes };` statement — the one line that must
 * exist for the module to be a router at all.
 *
 * Idempotent for the same marker, and replaces a stale marker route rather
 * than appending a second one (Hono would serve the first and the assertion
 * would read a stale body).
 */
export function mutateAppHealthRoute(source: string, marker: string): string {
  const route = `healthRoutes.get('${WARM_REDEPLOY_ROUTE_PATH}', (c) => c.text('${marker}'));`;
  if (source.includes(route)) return source;

  const stripped = source
    .split('\n')
    .filter((l) => !l.includes(`healthRoutes.get('${WARM_REDEPLOY_ROUTE_PATH}'`))
    .join('\n');

  const anchor = 'export { healthRoutes };';
  if (!stripped.includes(anchor)) {
    throw new Error(
      `mutateAppHealthRoute: anchor \`${anchor}\` not found in ${WARM_REDEPLOY_APP_FILE} — ` +
        'the template was reshaped and this mutation would have silently no-opped.',
    );
  }
  return stripped.replace(
    anchor,
    `// e2e warm-redeploy marker route — asserts a warm/state-resumed deploy\n` +
      `// rebuilds and ships changed APP SOURCE, not just changed manifests.\n` +
      `${route}\n\n${anchor}`,
  );
}
