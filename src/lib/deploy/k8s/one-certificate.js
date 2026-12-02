/**
 * One certificate per name on k8s.
 *
 * `vibecarbon-tls` (carbon/k8s/base/traefik/certificate.yaml) is the only
 * certificate the cluster carries for the app's names. Traefik's certificate
 * store is global across namespaces and picks a certificate by SNI alone, so
 * a router in another namespace (the observability add-on's Grafana route)
 * declares `tls: {}` and is served `vibecarbon-tls`, which the app's own
 * IngressRoute loads into the store.
 *
 * The observability add-on used to issue a second certificate, `grafana-tls`,
 * for the bare app domain. With two certificates matching the same SNI,
 * Traefik served whichever it picked at start, and a correct restore of
 * `vibecarbon-tls` could still leave the domain serving the other serial
 * (DigitalOcean k8s-ha e2e, verify-restore `tls_reused`).
 * tests/unit/deploy/one-certificate-per-name-census.test.ts keeps every
 * shipped manifest to one certificate per name.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const OBSERVABILITY_DIR = 'k8s/base/observability';
const ISSUERS_DIR = 'k8s/infra/cert-manager-resources';
const ISSUERS_FILE = 'cluster-issuers.yaml';

/** The text without its YAML comments, so a mention in a comment is no evidence. */
function withoutComments(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .join('\n');
}

function readOrEmpty(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Why this project's observability files cannot be deployed by this CLI, or
 * null when they can: the project's copy of the add-on (k8s/base/
 * observability, written by `vibecarbon add`) still issues grafana-tls, and
 * `vibecarbon upgrade` refreshes add-on files from the CLI's bundled copy.
 * Positive evidence only: the kustomization lists the Certificate's file,
 * or the IngressRoute names its secret.
 *
 * @param {string} projectDir
 * @returns {string|null}
 */
export function staleObservabilityTlsProblem(projectDir) {
  const dir = join(projectDir, OBSERVABILITY_DIR);
  if (!existsSync(join(dir, 'kustomization.yaml'))) return null;
  const kustomization = withoutComments(readOrEmpty(join(dir, 'kustomization.yaml')));
  const ingressRoute = withoutComments(readOrEmpty(join(dir, 'ingressroute.yaml')));
  const listsCertificate = /^\s*-\s*grafana-tls-certificate\.yaml\s*$/m.test(kustomization);
  const namesSecret = /^\s*secretName:\s*["']?grafana-tls["']?\s*$/m.test(ingressRoute);
  if (!listsCertificate && !namesSecret) return null;
  return 'Your observability add-on files are out of date. Run `vibecarbon upgrade`, then deploy again.';
}

/**
 * Why this project's cluster issuers cannot serve this CLI's Certificate, or
 * null when they can. The CLI renders `issuerRef.name: letsencrypt-prod` from
 * its own code, while the ClusterIssuers come from the project's copy of
 * k8s/infra/cert-manager-resources. A copy made before HTTP-01 certificates
 * lists only the provider-suffixed issuers files, so the Certificate would
 * name an issuer that does not exist and nothing would ever renew it.
 * `vibecarbon upgrade` refreshes the copy. A project with no such kustomization
 * is not k8s scaffold this check can judge, so it passes.
 *
 * @param {string} projectDir
 * @returns {string|null}
 */
export function staleClusterIssuersProblem(projectDir) {
  const dir = join(projectDir, ISSUERS_DIR);
  if (!existsSync(join(dir, 'kustomization.yaml'))) return null;
  const kustomization = withoutComments(readOrEmpty(join(dir, 'kustomization.yaml')));
  const listsIssuers = new RegExp(`^\\s*-\\s*${ISSUERS_FILE.replace('.', '\\.')}\\s*$`, 'm').test(
    kustomization,
  );
  const issuers = withoutComments(readOrEmpty(join(dir, ISSUERS_FILE)));
  const definesProd = /^\s*name:\s*["']?letsencrypt-prod["']?\s*$/m.test(issuers);
  if (listsIssuers && definesProd) return null;
  return "This project's cluster issuers predate HTTP-01 certificates. Run `vibecarbon upgrade`, then deploy again. Nothing was provisioned.";
}
