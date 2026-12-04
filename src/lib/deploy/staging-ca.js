/**
 * Let's Encrypt STAGING root trust for the deploy CLI.
 *
 * Under a staging ACME_CA_SERVER the served chains are signed by a CA no
 * default store trusts. Never answer that with `rejectUnauthorized: false`:
 * it lets self-signed, expired and wrong-host certificates pass, which the
 * probe exists to catch. Instead the four vendored staging roots are added to
 * the system store (intermediates arrive in the handshake).
 *
 * The bundle has two copies, refreshed together (procedure in the PEM
 * header): tests/e2e/certs/ for the e2e harness's NODE_EXTRA_CA_CERTS, and
 * src/lib/deploy/certs/ for this module. Lockstep pinned by
 * tests/unit/deploy/staging-probe-ca.test.ts.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const PEM_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'certs',
  'letsencrypt-staging-roots.pem',
);

/** The vendored staging-roots bundle, verbatim. */
export function stagingRootsPem() {
  return readFileSync(PEM_PATH, 'utf8');
}

/**
 * CA set for the staging-mode health probe: the system roots PLUS the
 * staging roots. Passing `ca` to a TLS connection replaces the default
 * store, so the system roots are included explicitly — an iter-step probe
 * against a rig that already holds a production certificate must keep
 * validating too.
 *
 * @returns {string[]}
 */
export function stagingProbeCa() {
  return [...tls.rootCertificates, stagingRootsPem()];
}
