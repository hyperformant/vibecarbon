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
  it('every panel is a path on the origin the app is served at, in every mode', () => {
    // The paths the routes match: the compose routes renderTraefikRoutes
    // writes, the k8s IngressRoutes, and the local dev labels.
    setLocation('https://example.com/admin');
    expect(getServiceUrl(service('monitoring'))).toBe('https://example.com/admin/grafana');
    expect(getServiceUrl(service('gateway'))).toBe('https://example.com/admin/traefik/dashboard/');
    expect(getServiceUrl(service('automation'))).toBe('https://example.com/admin/n8n');
    expect(getServiceUrl(service('analytics'))).toBe('https://example.com/admin/metabase');
  });

  it('dev: the same path on the dev origin, its port included', () => {
    setLocation('http://localhost:5273/admin');
    expect(getServiceUrl(service('monitoring'))).toBe('http://localhost:5273/admin/grafana');
  });
});
