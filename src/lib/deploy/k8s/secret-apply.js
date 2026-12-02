/**
 * How the CLI writes a Secret it renders: a server-side apply under the
 * CLI's own field manager, read from stdin.
 *
 * Never a client-side `kubectl apply`: that one stores everything it
 * applied, values included, in plain text in the object's
 * `kubectl.kubernetes.io/last-applied-configuration` annotation, where any
 * reader of the Secret's metadata sees it and it outlives a rotated value.
 * A server-side apply keeps its record in managedFields, which names the
 * keys and never the values.
 *
 * `--force-conflicts` takes over fields an earlier client-side apply (or a
 * `kubectl patch`, such as the restore marker's) owns, the way the cloud
 * Secrets moved over (applyCloudSecrets). A server-side apply prunes no key a
 * manifest leaves out (stringData is write-only), the same as the client-side
 * apply it replaces. A Secret that is written whole, keys removed included,
 * is replaced instead (replaceWholeSecret in flux-bootstrap.js, the restored
 * TLS Secret in tls-restore.js). tests/unit/deploy/secret-writer-census.test.ts
 * holds every Secret write in src/ to one of these.
 */
export const SECRET_APPLY_ARGV = Object.freeze([
  'apply',
  '--server-side',
  '--force-conflicts',
  '--field-manager=vibecarbon-cli',
  '-f',
  '-',
]);

/** kubectl's record of what a client-side `kubectl apply` applied, values and all. */
export const LAST_APPLIED_ANNOTATION = 'kubectl.kubernetes.io/last-applied-configuration';

/**
 * kubectl's argv that removes the last-applied annotation from Secrets in one
 * namespace: an earlier CLI applied them client-side, and the annotation
 * still holds the values it applied. kubectl moves a client-side apply's
 * fields over on the first server-side apply and usually drops the
 * annotation then; this removes it whatever kubectl did. A no-op on a Secret
 * without it (the object is not written), an error on one that does not
 * exist.
 *
 * @param {string} namespace
 * @param {string[]} names
 * @returns {string[]}
 */
export function dropLastAppliedArgv(namespace, names) {
  return ['-n', namespace, 'annotate', 'secret', ...names, `${LAST_APPLIED_ANNOTATION}-`];
}
