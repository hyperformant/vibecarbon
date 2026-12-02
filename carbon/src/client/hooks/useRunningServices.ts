import { useQuery } from '@tanstack/react-query';
import { fetchServicesStatus, type ServicesStatusResponse } from '@/hooks/api/useServicesStatus';
import { adminServices, getServiceUrl } from '@/lib/admin-services';

interface AddonState {
  /** Add-ons the server says this environment has switched on. */
  enabled: Set<string>;
  /** Containers that are up (healthy or still starting). */
  running: Set<string>;
  /** How this environment routes the panels; undefined when the server did not answer. */
  routing?: ServicesStatusResponse['adminRouting'];
}

/**
 * What the server reports about this environment's add-ons. A failed request
 * counts as nothing enabled and nothing running, so the sidebar never shows
 * an error.
 */
async function fetchAddonState(): Promise<AddonState> {
  try {
    const data = await fetchServicesStatus();
    return {
      enabled: new Set(data.enabledAddons),
      running: new Set(
        data.services
          .filter((s) => s.status === 'healthy' || s.status === 'unknown')
          .map((s) => s.container)
      ),
      routing: data.adminRouting,
    };
  } catch {
    return { enabled: new Set(), running: new Set() };
  }
}

/**
 * The admin services to link to in this environment:
 * 1. the always-on ones (core infrastructure);
 * 2. each add-on the server says is enabled, healthy or not;
 * 3. each one whose container runs (one started by hand in dev).
 *
 * Each comes with the URL this environment routes it at, and one with no URL
 * yet is left out: off localhost that is every one until the server answers.
 *
 * The server is the only source (the services-status API, super admin only).
 * One app image serves every environment and mode, so nothing about add-ons
 * or routing is in the build.
 */
export function useEnabledServices() {
  const { data, isLoading } = useQuery({
    queryKey: ['running-services'],
    queryFn: fetchAddonState,
    staleTime: 30 * 1000, // 30 seconds
    refetchInterval: 60 * 1000, // Refresh every minute
  });

  const services = adminServices
    .filter(
      (service) =>
        service.alwaysEnabled ||
        (service.addon !== undefined && data?.enabled.has(service.addon)) ||
        (service.container !== undefined && data?.running.has(service.container))
    )
    .flatMap((service) => {
      const url = getServiceUrl(service, data?.routing);
      return url ? [{ ...service, url }] : [];
    });

  return { services, isLoading };
}
