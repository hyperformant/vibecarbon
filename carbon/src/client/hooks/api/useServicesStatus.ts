import { useQuery } from '@tanstack/react-query';
import { apiJson } from '@/lib/api';

export interface ServiceStatus {
  name: string;
  container: string;
  status: 'healthy' | 'unhealthy' | 'unknown';
  latencyMs?: number;
  error?: string;
  /** The dashboard can restart this container in this deployment. */
  restartable?: boolean;
}

export interface ServicesStatusResponse {
  summary: {
    healthy: number;
    unhealthy: number;
    total: number;
  };
  services: ServiceStatus[];
  /** The add-ons this environment has switched on (`observability`, `redis`), healthy or not. */
  enabledAddons: string[];
  /** How this environment routes the admin panels: k8s by path, compose by subdomain. */
  adminRouting: 'path' | 'subdomain';
  /** The operator's name for this environment (`production`, `staging`). */
  environment: string;
  timestamp: string;
}

export const servicesStatusQueryKey = ['services-status'] as const;

export function fetchServicesStatus(): Promise<ServicesStatusResponse> {
  return apiJson<ServicesStatusResponse>(
    '/api/_internal/services/status',
    {},
    'Failed to fetch services status'
  );
}

/**
 * Health of every container, refreshed every 30 seconds. The admin Overview,
 * the Infrastructure page and the services panel on both read this one cache
 * entry.
 */
export function useServicesStatus() {
  return useQuery({
    queryKey: servicesStatusQueryKey,
    queryFn: fetchServicesStatus,
    refetchInterval: 30_000,
    staleTime: 10_000,
  });
}
