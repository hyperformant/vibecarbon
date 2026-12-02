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

type Status = 'healthy' | 'unhealthy' | 'unknown';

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
  const { result } = renderHook(() => useEnabledServices(), { wrapper: makeWrapper() });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(fetch).toHaveBeenCalledWith('/api/_internal/services/status', expect.anything());
  return result.current.services.map((s) => s.id);
}

function status(enabledAddons: string[], rows: Record<string, Status> = {}): Response {
  const services = Object.entries(rows).map(([container, state]) => ({
    name: container,
    container,
    status: state,
  }));
  return Response.json({
    summary: { healthy: 0, unhealthy: 0, total: services.length },
    services,
    enabledAddons,
    timestamp: '2026-12-02T00:00:00Z',
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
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
