import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEnabledServices } from '@/hooks/useRunningServices';

// Which admin links show (the sidebar, the Grafana link on the Logs page).
// The app server says which add-ons are on, at request time: one app image
// serves every environment of a project, so nothing about them is in the
// build. Enabled means shown, whatever the add-on's health; a container that
// runs with no flag set (started by hand in dev) shows too.
//
// The same answer says where each link goes: k8s routes a panel by path,
// compose by subdomain. Until it arrives there is no link to show, except on
// localhost, where local dev always routes by subdomain.

type Status = 'healthy' | 'unhealthy' | 'unknown';
type Routing = 'path' | 'subdomain';

const jsdomLocation = window.location;

function setLocation(href: string) {
  Object.defineProperty(window, 'location', {
    value: new URL(href),
    writable: true,
    configurable: true,
  });
}

function mount() {
  return renderHook(() => useEnabledServices(), { wrapper: makeWrapper() });
}

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

/** The ids of the services shown once the server has answered `response`. */
async function shown(response: Response): Promise<string[]> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
  const { result } = mount();
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(fetch).toHaveBeenCalledWith('/api/_internal/services/status', expect.anything());
  return result.current.services.map((s) => s.id);
}

function status(
  enabledAddons: string[],
  rows: Record<string, Status> = {},
  adminRouting: Routing = 'subdomain',
): Response {
  const services = Object.entries(rows).map(([container, state]) => ({
    name: container,
    container,
    status: state,
  }));
  return Response.json({
    summary: { healthy: 0, unhealthy: 0, total: services.length },
    services,
    enabledAddons,
    adminRouting,
    environment: 'production',
    timestamp: '2026-12-02T00:00:00Z',
  });
}

/** Each link shown at https://example.com once the server has answered `response`. */
async function links(response: Response): Promise<Array<[string, string]>> {
  setLocation('https://example.com/admin');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
  const { result } = mount();
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  return result.current.services.map((s) => [s.id, s.url]);
}

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', { value: jsdomLocation, configurable: true });
});

describe('useEnabledServices', () => {
  it('shows an add-on the server says is enabled, with nothing in the build', async () => {
    expect(await shown(status(['observability']))).toEqual(['gateway', 'monitoring']);
  });

  it('shows an enabled add-on that is unhealthy or still starting', async () => {
    const down = status(['observability'], { grafana: 'unhealthy', prometheus: 'unhealthy' });
    expect(await shown(down)).toEqual(['gateway', 'monitoring']);
  });

  it('hides an add-on the server does not name', async () => {
    expect(await shown(status([]))).toEqual(['gateway']);
    expect(await shown(status(['redis']))).toEqual(['gateway']);
    expect(await shown(status([], { grafana: 'unhealthy' }))).toEqual(['gateway']);
  });

  it('shows an add-on whose container runs though no flag names it', async () => {
    expect(await shown(status([], { grafana: 'healthy' }))).toEqual(['gateway', 'monitoring']);
    expect(await shown(status([], { n8n: 'unknown' }))).toEqual(['gateway', 'automation']);
  });

  it('shows each parked add-on only when the server names it', async () => {
    expect(await shown(status(['n8n', 'metabase']))).toEqual(['gateway', 'automation', 'analytics']);
  });

  it('shows only the always-on services when the status request is refused', async () => {
    expect(await shown(Response.json({ error: 'Forbidden' }, { status: 403 }))).toEqual(['gateway']);
  });
});

describe('useEnabledServices: where each link goes', () => {
  it('links to the paths k8s routes when the server says path', async () => {
    expect(await links(status(['observability'], {}, 'path'))).toEqual([
      ['gateway', 'https://example.com/admin/traefik/dashboard/'],
      ['monitoring', 'https://example.com/admin/grafana'],
    ]);
  });

  it('links to the subdomains compose routes when the server says subdomain', async () => {
    expect(await links(status(['observability'], {}, 'subdomain'))).toEqual([
      ['gateway', 'https://traefik.example.com'],
      ['monitoring', 'https://grafana.example.com'],
    ]);
  });

  it('shows no link before the answer arrives', () => {
    setLocation('https://example.com/admin');
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const { result } = mount();
    expect(result.current.isLoading).toBe(true);
    expect(result.current.services).toEqual([]);
  });

  it('shows no link when the status request is refused', async () => {
    expect(await links(Response.json({ error: 'Forbidden' }, { status: 403 }))).toEqual([]);
  });

  it('links the always-on panel on localhost before the answer arrives', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const { result } = mount();
    expect(result.current.services.map((s) => [s.id, s.url])).toEqual([
      ['gateway', 'http://traefik.localhost'],
    ]);
  });
});
