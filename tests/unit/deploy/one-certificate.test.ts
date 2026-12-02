/**
 * One certificate per name on k8s: the observability add-on no longer issues
 * its own `grafana-tls` for the app domain (see
 * one-certificate-per-name-census.test.ts for the RCA). One thing remains for
 * a project that still has it: `vibecarbon add` copied the add-on's k8s files
 * into k8s/base/observability, and `vibecarbon upgrade` refreshes them. A
 * deploy of a project whose copy still issues grafana-tls is refused before
 * anything is provisioned, naming `vibecarbon upgrade`
 * (staleObservabilityTlsProblem).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  staleClusterIssuersProblem,
  staleObservabilityTlsProblem,
} from '../../../src/lib/deploy/k8s/one-certificate.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const SHIPPED = join(REPO_ROOT, 'services', 'observability', 'k8s');

function projectWith(files: Record<string, string>): string {
  const dir = createTempDir('vc-one-cert-');
  const obs = join(dir, 'k8s', 'base', 'observability');
  mkdirSync(obs, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(obs, name), text);
  return dir;
}

const shipped = (name: string) => readFileSync(join(SHIPPED, name), 'utf8');

const STALE_KUSTOMIZATION = `namespace: vibecarbon-observability
resources:
  - middleware.yaml
  - grafana-tls-certificate.yaml
  - ingressroute.yaml
`;
const STALE_INGRESSROUTE = `apiVersion: traefik.io/v1alpha1
kind: IngressRoute
metadata:
  name: vibecarbon-grafana
spec:
  entryPoints:
    - websecure
  routes: []
  tls:
    secretName: grafana-tls
`;

describe('staleObservabilityTlsProblem', () => {
  it('passes a project without the observability add-on', () => {
    const dir = createTempDir('vc-one-cert-');
    expect(staleObservabilityTlsProblem(dir)).toBeNull();
  });

  it('passes the files the add-on ships today', () => {
    const dir = projectWith({
      'kustomization.yaml': shipped('kustomization.yaml'),
      'ingressroute.yaml': shipped('ingressroute.yaml'),
    });
    expect(staleObservabilityTlsProblem(dir)).toBeNull();
  });

  it('refuses a copy that still lists grafana-tls-certificate.yaml: one line, run upgrade', () => {
    const dir = projectWith({
      'kustomization.yaml': STALE_KUSTOMIZATION,
      'ingressroute.yaml': STALE_INGRESSROUTE,
      'grafana-tls-certificate.yaml': 'kind: Certificate\n',
    });
    expect(staleObservabilityTlsProblem(dir)).toBe(
      'Your observability add-on files are out of date. Run `vibecarbon upgrade`, then deploy again.',
    );
  });

  it('refuses an IngressRoute that still names the grafana-tls secret on its own', () => {
    const dir = projectWith({
      'kustomization.yaml': shipped('kustomization.yaml'),
      'ingressroute.yaml': STALE_INGRESSROUTE,
    });
    expect(staleObservabilityTlsProblem(dir)).toContain('`vibecarbon upgrade`');
  });

  it('ignores the name in a comment', () => {
    const dir = projectWith({
      'kustomization.yaml': `${shipped('kustomization.yaml')}\n# grafana-tls-certificate.yaml was retired\n`,
      'ingressroute.yaml': `${shipped('ingressroute.yaml')}\n# secretName: grafana-tls\n`,
    });
    expect(staleObservabilityTlsProblem(dir)).toBeNull();
  });
});

const TEMPLATE_ISSUERS = join(REPO_ROOT, 'carbon', 'k8s', 'infra', 'cert-manager-resources');
const ISSUERS_REFUSAL =
  "This project's cluster issuers predate HTTP-01 certificates. Run `vibecarbon upgrade`, then deploy again. Nothing was provisioned.";

function projectWithIssuers(files: Record<string, string>): string {
  const dir = createTempDir('vc-issuers-');
  const d = join(dir, 'k8s', 'infra', 'cert-manager-resources');
  mkdirSync(d, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return dir;
}

const OLD_ISSUERS_KUSTOMIZATION = `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - cluster-issuers-manual.yaml
  - cluster-issuers-cloudflare.yaml
  - cluster-issuers-hetzner.yaml
  - cluster-issuers-digitalocean.yaml
`;

describe('staleClusterIssuersProblem', () => {
  it('refuses a project from before HTTP-01 certificates: only provider-suffixed issuer files listed', () => {
    const dir = projectWithIssuers({
      'kustomization.yaml': OLD_ISSUERS_KUSTOMIZATION,
      'cluster-issuers-manual.yaml': 'metadata:\n  name: letsencrypt-prod-manual\n',
      'cluster-issuers-digitalocean.yaml': 'metadata:\n  name: letsencrypt-prod-digitalocean\n',
    });
    expect(staleClusterIssuersProblem(dir)).toBe(ISSUERS_REFUSAL);
  });

  it('refuses a kustomization that lists cluster-issuers.yaml when the file defines no letsencrypt-prod', () => {
    const dir = projectWithIssuers({
      'kustomization.yaml': readFileSync(join(TEMPLATE_ISSUERS, 'kustomization.yaml'), 'utf8'),
      'cluster-issuers.yaml': 'metadata:\n  name: letsencrypt-prod-manual\n',
    });
    expect(staleClusterIssuersProblem(dir)).toBe(ISSUERS_REFUSAL);
  });

  it('ignores the file name in a comment', () => {
    const dir = projectWithIssuers({
      'kustomization.yaml': `${OLD_ISSUERS_KUSTOMIZATION}\n# - cluster-issuers.yaml\n`,
      'cluster-issuers.yaml': readFileSync(join(TEMPLATE_ISSUERS, 'cluster-issuers.yaml'), 'utf8'),
    });
    expect(staleClusterIssuersProblem(dir)).toBe(ISSUERS_REFUSAL);
  });

  it('passes the files the template ships today', () => {
    const dir = projectWithIssuers({
      'kustomization.yaml': readFileSync(join(TEMPLATE_ISSUERS, 'kustomization.yaml'), 'utf8'),
      'cluster-issuers.yaml': readFileSync(join(TEMPLATE_ISSUERS, 'cluster-issuers.yaml'), 'utf8'),
    });
    expect(staleClusterIssuersProblem(dir)).toBeNull();
  });

  it('never judges a project with no k8s issuer scaffold (a compose project)', () => {
    expect(staleClusterIssuersProblem(createTempDir('vc-issuers-'))).toBeNull();
  });

  it('is called in the k8s-only branch of the deploy preflight, before the operator-IP step', () => {
    const orch = readRepoFile('src', 'lib', 'deploy', 'orchestrator.js');
    const tierGate = orch.indexOf('assertTierSupported(providerFor(config), tier);');
    const call = orch.indexOf('staleClusterIssuersProblem(process.cwd())');
    const operatorIp = orch.indexOf('// Operator-IP access:');
    expect(call).toBeGreaterThan(tierGate);
    expect(call).toBeLessThan(operatorIp);
    expect(orch.slice(tierGate, call)).toContain('if (isK8sTier(tier)) {');
    expect(orch.slice(call, operatorIp)).toMatch(/throw new Error\(staleClusterIssuers\)/);
  });
});

describe('a k8s deploy refuses a stale add-on copy before anything is provisioned', () => {
  const k3s = readRepoFile('src', 'lib', 'deploy', 'k8s', 'k3s.js');
  const orch = readRepoFile('src', 'lib', 'deploy', 'orchestrator.js');

  it('checks the project in the preflight, k8s tiers only, before the operator-IP step', () => {
    const tierGate = orch.indexOf('assertTierSupported(providerFor(config), tier);');
    const check = orch.indexOf('staleObservabilityTlsProblem(process.cwd())');
    const operatorIp = orch.indexOf('// Operator-IP access:');
    expect(tierGate).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(tierGate);
    expect(check).toBeLessThan(operatorIp);
    expect(orch.slice(tierGate, check)).toContain('if (isK8sTier(tier)) {');
    expect(orch.slice(check, operatorIp)).toMatch(/throw new Error\(staleObservabilityTls\)/);
  });

  it('no longer patches or issues grafana-tls anywhere in the deploy', () => {
    expect(k3s).not.toMatch(/'patch',\s*'certificate',\s*'grafana-tls'/);
    expect(k3s).not.toContain('observabilityCertificateDnsNames');
  });
});
