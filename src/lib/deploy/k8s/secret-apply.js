/**
 * How the CLI writes a Secret it renders: one manifest (secretManifest),
 * applied server-side under the CLI's own field manager, read from stdin.
 *
 * Never a client-side `kubectl apply`: that one stores everything it
 * applied, values included, in plain text in the object's
 * `kubectl.kubernetes.io/last-applied-configuration` annotation, where any
 * reader of the Secret's metadata sees it and it outlives a rotated value.
 * A server-side apply keeps its record in managedFields, which names the
 * keys and never the values.
 *
 * The values go in `data`, base64, never in `stringData`. A server-side
 * apply removes a field its manager applied before and now leaves out, and
 * `data.<KEY>` is such a field: a key the CLI stops sending leaves the
 * Secret (REDIS_URL after `vibecarbon remove redis`), as compose's app.env,
 * rewritten whole, drops it. `stringData` is write-only: the apiserver folds
 * it into `data` and keeps nothing under it, so the manager owned
 * `stringData.<KEY>`, nobody owned the key it became, and that key stayed
 * for ever.
 *
 * A key another writer put there is that writer's field, and an apply that
 * does not name it leaves it alone: the restore marker `vibecarbon restore`
 * patches into vibecarbon-infra-secrets (a `kubectl patch`) survives every
 * deploy. `--force-conflicts` takes over a key both write (`deploy -restore`
 * applies the marker itself). The patch that then clears the marker changes
 * every value, which makes the keys the patch's again, so a later deploy
 * leaves them empty and in place. A removed key moves the Secret's
 * resourceVersion, which is what rolls the app (readAppSecretVersions in
 * k3s.js); an unchanged apply moves nothing. Each of these is proven on the
 * k3s the CLI installs, tests/integration/docker/k8s-secret-last-applied.test.ts.
 *
 * A Secret that is written whole, whoever owns its keys, is replaced instead
 * (replaceWholeSecret in flux-bootstrap.js, the restored TLS Secret in
 * tls-restore.js). tests/unit/deploy/secret-writer-census.test.ts holds
 * every Secret write in src/ to one of these.
 */
export const SECRET_APPLY_ARGV = Object.freeze([
  'apply',
  '--server-side',
  '--force-conflicts',
  '--field-manager=vibecarbon-cli',
  '-f',
  '-',
]);

/**
 * A Secret manifest for kubectl to read on stdin (`-f -`), never on argv:
 * each value base64 of its UTF-8 bytes under `data`, quoted so YAML reads no
 * encoding as a number or a boolean. The one place src/ spells out a Secret
 * it renders, whatever writes it (an apply, a create, a replace).
 *
 * @param {string} name
 * @param {Record<string, string>} values - plain text, as the pod reads them
 * @param {string} [namespace]
 * @param {string} [type] - Opaque, or a type whose keys Kubernetes checks
 *   (kubernetes.io/dockerconfigjson)
 * @returns {string}
 */
export function secretManifest(name, values, namespace = 'vibecarbon', type = 'Opaque') {
  return [
    'apiVersion: v1',
    'kind: Secret',
    'metadata:',
    `  name: ${name}`,
    `  namespace: ${namespace}`,
    `type: ${type}`,
    'data:',
    ...Object.entries(values).map(([key, value]) => {
      // Never String(value): "undefined" would be stored as the password.
      if (typeof value !== 'string') {
        throw new Error(`Secret ${namespace}/${name}: the value of ${key} is not a string`);
      }
      return `  ${key}: ${JSON.stringify(Buffer.from(value, 'utf8').toString('base64'))}`;
    }),
  ].join('\n');
}
