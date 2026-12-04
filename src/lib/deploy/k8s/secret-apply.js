/**
 * How the CLI writes a Secret it renders: one manifest (secretManifest),
 * applied server-side under the CLI's own field manager, read from stdin.
 *
 * Never a client-side `kubectl apply`: it stores the values in plain text in
 * the `last-applied-configuration` annotation. Values go in `data`, never
 * `stringData` (write-only, so its keys were never removed): a key the CLI
 * stops sending then leaves the Secret. A key another writer put there (the
 * restore marker `vibecarbon restore` patches in) is that writer's and
 * survives; `--force-conflicts` takes over a key both write. An unchanged
 * apply moves no resourceVersion (tests/integration/docker/k8s-secret-last-applied.test.ts).
 * A Secret written whole is replaced instead (replaceWholeSecret,
 * tls-restore.js). tests/unit/deploy/secret-writer-census.test.ts holds
 * every Secret write in src/ to one of these.
 * Why: docs/decisions/2026-12-02-a-secret-the-cli-applies-holds-the-keys-of-the-last-apply.md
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
