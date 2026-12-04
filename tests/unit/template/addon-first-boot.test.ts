import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll, load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8');

interface Probe {
  periodSeconds: number;
  failureThreshold: number;
  initialDelaySeconds?: number;
}

/**
 * Grafana runs its database migrations before /api/health answers. 13.3.0 on a
 * DigitalOcean s-2vcpu-4gb passed a minute of them, so compose called it
 * unhealthy and the add-on failed on a healthy deploy. The allowance has to
 * cover a slow first boot in every mode, and a pass ends it early either way.
 * n8n and Metabase migrate before their health endpoints answer too, so they
 * get the same allowance.
 */
const FIRST_BOOT_S = 300;

const MIGRATE_ON_FIRST_BOOT = [
  { name: 'grafana', dir: 'observability', k8s: 'grafana-deployment.yaml' },
  { name: 'n8n', dir: 'n8n', k8s: 'deployment.yaml' },
  { name: 'metabase', dir: 'metabase', k8s: 'deployment.yaml' },
];

describe.each(MIGRATE_ON_FIRST_BOOT)('$name first boot', ({ name, dir, k8s }) => {
  it('compose allows the first boot before a failed check counts', () => {
    const compose = loadYaml(read(`services/${dir}/compose/docker-compose.yml`)) as {
      services: Record<string, { healthcheck: { start_period: string } }>;
    };
    expect(
      Number.parseInt(compose.services[name].healthcheck.start_period, 10),
    ).toBeGreaterThanOrEqual(FIRST_BOOT_S);
  });

  it('k8s holds liveness behind a startup probe, so migrations are not killed', () => {
    const docs = loadAll(read(`services/${dir}/k8s/${k8s}`)) as {
      kind?: string;
      spec?: {
        template: {
          spec: {
            containers: {
              name: string;
              startupProbe?: Probe;
              livenessProbe?: Probe;
            }[];
          };
        };
      };
    }[];
    const deployment = docs.find((d) => d?.kind === 'Deployment');
    const container = deployment?.spec?.template.spec.containers.find((c) => c.name === name);
    const startup = container?.startupProbe;
    expect(startup, `a startupProbe on the ${name} container`).toBeDefined();
    expect((startup?.periodSeconds ?? 0) * (startup?.failureThreshold ?? 0)).toBeGreaterThanOrEqual(
      FIRST_BOOT_S,
    );
    expect(container?.livenessProbe?.initialDelaySeconds).toBeUndefined();
  });
});
