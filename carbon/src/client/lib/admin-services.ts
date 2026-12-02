import {
  IconChartBar as BarChart3,
  type TablerIcon as IconComponent,
  IconChartLine as LineChart,
  IconNetwork as Network,
  IconHierarchy3 as Workflow,
} from '@tabler/icons-react';

export interface AdminService {
  id: string;
  name: string;
  description: string;
  subtitle: string;
  icon: IconComponent;
  /** Where compose and local dev route the panel: `<subdomain>.<domain>`. */
  subdomain: string;
  /** Where k8s routes the panel: this path under the app's own origin. */
  adminPath: string;
  /**
   * The add-on this panel belongs to, by the name `vibecarbon add` knows it by.
   * It shows when the server says the add-on is on (useEnabledServices).
   */
  addon?: string;
  /** The add-on's container: the panel also shows while this one runs. */
  container?: string;
  /** If true, service is always shown (core infrastructure) */
  alwaysEnabled?: boolean;
}

const adminServices: AdminService[] = [
  {
    id: 'gateway',
    name: 'Traefik',
    description: 'Traefik Dashboard',
    subtitle: 'View routes, monitor traffic',
    icon: Network,
    subdomain: 'traefik',
    // Dashboard UI at /admin/traefik/dashboard/ (strip-prefix → api@internal /dashboard/)
    // API calls (/api/version, /api/overview, etc.) routed to api@internal at priority 12.
    adminPath: '/admin/traefik/dashboard/',
    alwaysEnabled: true,
  },
  {
    id: 'monitoring',
    name: 'Grafana',
    description: 'Grafana',
    subtitle: 'Metrics, logs, dashboards',
    icon: BarChart3,
    subdomain: 'grafana',
    adminPath: '/admin/grafana',
    addon: 'observability',
    container: 'grafana',
  },
  {
    id: 'automation',
    name: 'n8n',
    description: 'Workflow Automation',
    subtitle: 'Visual workflows, integrations',
    icon: Workflow,
    subdomain: 'n8n',
    adminPath: '/admin/n8n',
    addon: 'n8n',
    container: 'n8n',
  },
  {
    id: 'analytics',
    name: 'Metabase',
    description: 'Business Intelligence',
    subtitle: 'Business intelligence, reports',
    icon: LineChart,
    subdomain: 'metabase',
    adminPath: '/admin/metabase',
    addon: 'metabase',
    container: 'metabase',
  },
];

/**
 * The URL of an admin panel, or null while the server has not said how this
 * environment routes them (`adminRouting` of the services-status API, which
 * useEnabledServices asks). One app image serves compose and k8s, so the build
 * cannot know.
 *
 * Localhost needs no answer: local dev always routes by subdomain.
 */
export function getServiceUrl(
  service: AdminService,
  routing: 'path' | 'subdomain' | undefined
): string | null {
  const { protocol, hostname, origin } = window.location;

  if (hostname.includes('localhost')) {
    // Dev: subdomain routing via docker-compose (e.g., grafana.localhost).
    // Port-shifted stacks (DEV_PORT_OFFSET, set by `vibecarbon up` when
    // another project holds the defaults) serve traefik at 80+offset — a
    // port-less link would land on whichever OTHER project owns :80.
    // VITE_DEV_PORT_OFFSET is the client-visible twin `vibecarbon up`
    // writes alongside DEV_PORT_OFFSET.
    const offset = Number(import.meta.env.VITE_DEV_PORT_OFFSET || 0);
    const traefikPort = 80 + offset;
    const portSuffix = traefikPort === 80 ? '' : `:${traefikPort}`;
    return `${protocol}//${service.subdomain}.localhost${portSuffix}`;
  }

  if (routing === 'path') return `${origin}${service.adminPath}`;

  // Compose: the app is served at Host(${DOMAIN}) and the panels at
  // <subdomain>.${DOMAIN}, so the current hostname IS the base domain.
  // Stripping a label would break apex domains (example.com).
  if (routing === 'subdomain') return `${protocol}//${service.subdomain}.${hostname}`;

  return null;
}

export { adminServices };
