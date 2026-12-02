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
 * `--force-conflicts` takes over fields another manager owns (a `kubectl
 * patch`, such as the restore marker's). A server-side apply prunes no key a
 * manifest leaves out (stringData is write-only). A Secret that is written
 * whole, keys removed included, is replaced instead (replaceWholeSecret in
 * flux-bootstrap.js, the restored TLS Secret in tls-restore.js).
 * tests/unit/deploy/secret-writer-census.test.ts holds every Secret write in
 * src/ to one of these.
 */
export const SECRET_APPLY_ARGV = Object.freeze([
  'apply',
  '--server-side',
  '--force-conflicts',
  '--field-manager=vibecarbon-cli',
  '-f',
  '-',
]);
