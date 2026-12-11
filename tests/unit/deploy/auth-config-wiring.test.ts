/**
 * Auth config wiring: OAuth, SMTP and the session secret must reach the app
 * on every deploy mode. Auth runs inside the app (carbon/src/server/auth/),
 * so the app container itself reads every configure-managed key; there is no
 * separate auth service to map them onto.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { APP_RUNTIME_KEYS } from '../../../src/lib/deploy/app-runtime-env.js';
import { COMPOSE_REQUIRED_ENV_FALLBACK } from '../../../src/lib/project.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

type ComposeService = { env_file?: string[]; environment?: string[] };
// Compose's merge tags (`!reset`, `!override`) are not YAML core; drop them.
const services = (rel: string) =>
  (
    loadYaml(readRepoFile(rel).replace(/!(reset|override)\b/g, '')) as {
      services: Record<string, ComposeService>;
    }
  ).services;

describe('compose: the app reads auth config from its own environment', () => {
  const base = services('carbon/docker-compose.yml');
  const prod = services('carbon/docker-compose.prod.yml');

  it('runs no separate auth service', () => {
    expect(base.auth).toBeUndefined();
    expect(prod.auth).toBeUndefined();
  });

  it('gets the configure-managed keys (OAuth, SMTP, admin) through env_file .env', () => {
    expect(base.app.env_file).toContain('.env');
  });

  it('passes the session secret and pins the auth URL to SITE_URL', () => {
    const env = base.app.environment ?? [];
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose interpolation
    expect(env).toContain('BETTER_AUTH_SECRET=${BETTER_AUTH_SECRET:-}');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose interpolation
    expect(env).toContain('BETTER_AUTH_URL=${SITE_URL:-http://localhost:5173}');
  });

  it('refuses to start in production without the session secret', () => {
    const env = prod.app.environment ?? [];
    expect(env.some((e) => /^BETTER_AUTH_SECRET=\$\{BETTER_AUTH_SECRET:\?/.test(e))).toBe(true);
  });

  // The app bootstraps the super admin from these, and every deploy waits for
  // it (wait-admin-ready). `:?` makes deploy's required-env preflight
  // (findMissingRequiredEnv) refuse a .env without them before anything is
  // provisioned, instead of a deploy that times out waiting for an admin.
  it('requires the admin credentials in production, so the preflight catches a missing one', () => {
    const env = prod.app.environment ?? [];
    for (const key of ['ADMIN_EMAIL', 'ADMIN_PASSWORD']) {
      const required = `${key}=\${${key}:?`;
      expect(
        env.some((e) => e.startsWith(required)),
        key,
      ).toBe(true);
    }
  });

  it('the preflight fallback list (no docker-compose.prod.yml) carries the auth keys too', () => {
    for (const key of ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'BETTER_AUTH_SECRET']) {
      expect(COMPOSE_REQUIRED_ENV_FALLBACK).toContain(key);
    }
  });
});

describe('k8s: the app pod reads auth config from carbon8-app-secrets', () => {
  const deployment = readRepoFile('carbon/k8s/base/app/deployment.yaml');

  it('takes every secret key (OAuth, SMTP, BETTER_AUTH_SECRET) via envFrom', () => {
    expect(deployment).toMatch(/envFrom:[\s\S]*?- secretRef:\s+name: carbon8-app-secrets/);
  });

  // SITE_URL is per environment, so it is in the Secret the deploy writes
  // (buildAppSecretData), never in the k8s/base every environment on a Flux
  // branch shares.
  it('pins SITE_URL and BETTER_AUTH_URL to the SITE_URL key of carbon8-app-secrets', () => {
    for (const name of ['SITE_URL', 'BETTER_AUTH_URL']) {
      expect(deployment).toMatch(
        new RegExp(
          `- name: ${name}\\s+valueFrom:\\s+secretKeyRef:\\s+name: carbon8-app-secrets\\s+key: SITE_URL`,
        ),
      );
    }
    expect(readRepoFile('carbon/k8s/base/config/configmap.yaml')).not.toMatch(/^\s*SITE_URL:/m);
  });

  // A key reference the ConfigMap lacks keeps the pod from starting
  // (CreateContainerConfigError): when SITE_URL left carbon8-config, the
  // n8n and Metabase add-ons still read it there.
  it('every carbon8-config key a Deployment reads is in the ConfigMap', () => {
    const cm = loadYaml(readRepoFile('carbon/k8s/base/config/configmap.yaml')) as {
      data: Record<string, string>;
    };
    const files = [
      'carbon/k8s/base/app/deployment.yaml',
      'carbon/k8s/base/redis/deployment.yaml',
      ...readdirSync(join(REPO_ROOT, 'services'))
        .map((addon) => `services/${addon}/k8s/deployment.yaml`)
        .filter((rel) => existsSync(join(REPO_ROOT, rel))),
    ];
    const refs = files.flatMap((rel) =>
      [...readRepoFile(rel).matchAll(/configMapKeyRef:\s+name: carbon8-config\s+key: (\S+)/g)].map(
        (m) => `${rel}: ${m[1]}`,
      ),
    );
    expect(files.length).toBeGreaterThan(3);
    expect(refs.filter((ref) => !(ref.split(': ')[1] in cm.data))).toEqual([]);
    // SITE_URL is the add-ons' too, from the app Secret by that key alone.
    for (const rel of [
      'services/n8n/k8s/deployment.yaml',
      'services/metabase/k8s/deployment.yaml',
    ]) {
      expect(readRepoFile(rel), rel).toMatch(
        /secretKeyRef:\s+name: carbon8-app-secrets\s+key: SITE_URL/,
      );
    }
  });

  // carbon8-app-secrets is built from APP_RUNTIME_KEYS by every deploy, a
  // GitOps cluster's too. It must carry what the app's auth reads, or the pod
  // boots without a session key or the deploy waits forever for an admin
  // that cannot be created.
  it('carbon8-app-secrets carries the session secret and the admin credentials', () => {
    for (const key of ['BETTER_AUTH_SECRET', 'ADMIN_EMAIL', 'ADMIN_PASSWORD']) {
      expect(APP_RUNTIME_KEYS, key).toContain(key);
    }
    expect(APP_RUNTIME_KEYS).not.toContain('ADMIN_PASSWORD_HASH');
  });

  it('no retired auth-provider keys are rendered', () => {
    const k3s = readRepoFile('src/lib/deploy/k8s/k3s.js');
    expect(k3s).not.toMatch(/AZURE_TENANT_URL/);
  });
});
