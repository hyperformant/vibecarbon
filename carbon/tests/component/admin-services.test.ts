import { describe, expect, it } from 'vitest';
import { adminServices, getServiceUrl } from '@/lib/admin-services';

function service(id: string) {
  const found = adminServices.find((s) => s.id === id);
  if (!found) throw new Error(`unknown admin service id: ${id}`);
  return found;
}

function setLocation(href: string) {
  Object.defineProperty(window, 'location', {
    value: new URL(href),
    writable: true,
    configurable: true,
  });
}

describe('admin services', () => {
  it('lists no database panel: the stack ships no database UI', () => {
    expect(adminServices.map((s) => s.id)).not.toContain('database');
  });
});

describe('getServiceUrl', () => {
  it('compose: panels are subdomains of the domain the app is served at', () => {
    // docker-compose.prod.yml routes the app at Host(`${DOMAIN}`) and the
    // panels at traefik./grafana.${DOMAIN}, so the current hostname
    // IS the base domain. Regression guard: stripping the first label off an
    // apex hostname produced traefik.com / grafana.com.
    setLocation('https://example.com/admin');
    expect(getServiceUrl(service('gateway'), 'subdomain')).toBe('https://traefik.example.com');
    expect(getServiceUrl(service('monitoring'), 'subdomain')).toBe('https://grafana.example.com');
  });

  it('compose: multi-label DOMAIN keeps every label', () => {
    setLocation('https://app.example.co.uk/');
    expect(getServiceUrl(service('gateway'), 'subdomain')).toBe(
      'https://traefik.app.example.co.uk',
    );
  });

  it('dev: localhost uses subdomain routing without the port, whatever the answer', () => {
    setLocation('http://localhost:5173/admin');
    expect(getServiceUrl(service('gateway'), undefined)).toBe('http://traefik.localhost');
    expect(getServiceUrl(service('gateway'), 'path')).toBe('http://traefik.localhost');
  });

  it('k8s: every panel is a path under the origin the app is served at', () => {
    // The paths the IngressRoutes match: carbon/k8s/base/traefik and each
    // add-on's k8s/ingressroute.yaml.
    setLocation('https://example.com/admin');
    expect(getServiceUrl(service('monitoring'), 'path')).toBe('https://example.com/admin/grafana');
    expect(getServiceUrl(service('gateway'), 'path')).toBe(
      'https://example.com/admin/traefik/dashboard/',
    );
    expect(getServiceUrl(service('automation'), 'path')).toBe('https://example.com/admin/n8n');
    expect(getServiceUrl(service('analytics'), 'path')).toBe('https://example.com/admin/metabase');
  });

  it('has no URL until the server has said how this environment routes', () => {
    setLocation('https://example.com/admin');
    expect(getServiceUrl(service('gateway'), undefined)).toBeNull();
    expect(getServiceUrl(service('monitoring'), undefined)).toBeNull();
  });
});
