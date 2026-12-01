/**
 * The k8s workloads a project's manifests define, and every way in to each one
 * from outside the cluster, for tests/structural/security-invariants.test.ts.
 *
 * Plain functions over parsed YAML documents, with no imports: the caller
 * hands in the `yaml` package's parseAllDocuments, so the vibecarbon CLI's
 * own tests read each add-on's bundle with this same code and parser before
 * it ships.
 */

/** A parsed manifest document and the file it came from. */
export interface K8sDoc {
  file: string;
  doc: unknown;
}

/** A workload an add-on declares in its addon-workloads.json. */
export interface DeclaredWorkload {
  kind: string;
  name: string;
  /** Why it is reachable from outside the cluster. Absent: it is not. */
  public?: string;
}

export interface Workload {
  /** `<Kind>/<name>`, as the security test lists workloads. */
  id: string;
  kind: string;
  file: string;
  /** False for a HelmRelease: its pods come from a chart the manifests do not hold. */
  podsInManifests: boolean;
  podLabels: Record<string, string>;
  /** Each port the pod binds on its node, with the address it binds. */
  hostPorts: { port: string; hostIP?: string }[];
  /** The pod shares its node's network, so every port it listens on is the node's. */
  hostNetwork: boolean;
}

/** One way in from outside the cluster, and whether it passes admin-auth first. */
export interface WayIn {
  via: string;
  behindAdminAuth: boolean;
}

/** Just what yaml's parseAllDocuments returns that this reads. */
type ParseAllDocuments = (
  source: string
) => Iterable<{ errors: { message: string }[]; toJS(): unknown }>;

/**
 * The `{{TOKEN}}` placeholders the deploy fills in, as plain words, so a YAML
 * parser reads each file as the cluster will.
 */
export const neutralizePlaceholders = (text: string) =>
  text.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g, '$1');

/**
 * Every document in one manifest file, placeholders read as words. A file
 * that does not parse throws, naming the file, so it never drops out of a
 * check unseen.
 */
export function k8sDocsOf(
  file: string,
  text: string,
  parseAllDocuments: ParseAllDocuments
): K8sDoc[] {
  return [...parseAllDocuments(neutralizePlaceholders(text))].flatMap((d) => {
    if (d.errors.length > 0) throw new Error(`${file}: ${d.errors[0].message}`);
    const doc = d.toJS();
    return doc == null ? [] : [{ file, doc }];
  });
}

/**
 * Where each kind keeps the pod it runs: the path to the pod template, or
 * null for a HelmRelease, whose pods the manifests do not show.
 */
const POD_PATH: Record<string, string[] | null> = {
  Pod: [],
  Deployment: ['spec', 'template'],
  StatefulSet: ['spec', 'template'],
  DaemonSet: ['spec', 'template'],
  ReplicaSet: ['spec', 'template'],
  Job: ['spec', 'template'],
  CronJob: ['spec', 'jobTemplate', 'spec', 'template'],
  HelmRelease: null,
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const at = (v: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((cur, key) => obj(cur)[key], v);
const labelsOf = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(obj(v)).map(([k, val]) => [k, String(val)]));

const kindOf = (d: K8sDoc) => str(at(d.doc, 'kind'));
const nameOf = (d: K8sDoc) => str(at(d.doc, 'metadata', 'name'));

/** Every workload (and Helm release) the documents define. */
export function workloadsOf(docs: K8sDoc[]): Workload[] {
  return docs.flatMap((d) => {
    const kind = kindOf(d);
    const name = nameOf(d);
    if (!kind || !name || !Object.hasOwn(POD_PATH, kind)) return [];
    const path = POD_PATH[kind];
    const pod = path === null ? undefined : at(d.doc, ...path);
    const containers = [
      ...list(at(pod, 'spec', 'containers')),
      ...list(at(pod, 'spec', 'initContainers')),
    ];
    return [
      {
        id: `${kind}/${name}`,
        kind,
        file: d.file,
        podsInManifests: path !== null,
        podLabels: labelsOf(at(pod, 'metadata', 'labels')),
        hostPorts: containers.flatMap((c) =>
          list(at(c, 'ports'))
            .filter((p) => at(p, 'hostPort') !== undefined)
            .map((p) => ({ port: String(at(p, 'hostPort')), hostIP: str(at(p, 'hostIP')) }))
        ),
        hostNetwork: at(pod, 'spec', 'hostNetwork') === true,
      },
    ];
  });
}

/** The Services whose selector picks this workload's pods. */
function servicesSelecting(w: Workload, docs: K8sDoc[]): K8sDoc[] {
  return docs.filter((d) => {
    if (kindOf(d) !== 'Service') return false;
    const selector = labelsOf(at(d.doc, 'spec', 'selector'));
    const keys = Object.keys(selector);
    return keys.length > 0 && keys.every((k) => w.podLabels[k] === selector[k]);
  });
}

/**
 * The Services a Traefik route target reaches: a Service by its name, or a
 * TraefikService through every service it weighs or mirrors, followed down.
 */
function serviceTargets(target: unknown, docs: K8sDoc[], seen = new Set<string>()): string[] {
  const name = str(at(target, 'name'));
  if (!name) return [];
  if ((str(at(target, 'kind')) ?? 'Service') !== 'TraefikService') return [name];
  if (seen.has(name)) return [];
  seen.add(name);
  return docs
    .filter((d) => kindOf(d) === 'TraefikService' && nameOf(d) === name)
    .flatMap((d) => {
      const mirroring = at(d.doc, 'spec', 'mirroring');
      return [
        ...list(at(d.doc, 'spec', 'weighted', 'services')),
        ...(mirroring === undefined ? [] : [mirroring]),
        ...list(at(mirroring, 'mirrors')),
      ].flatMap((t) => serviceTargets(t, docs, seen));
    });
}

const TRAEFIK_ROUTES = new Set(['IngressRoute', 'IngressRouteTCP', 'IngressRouteUDP']);

/**
 * Every way in to `w` from outside the cluster:
 * - a Traefik route (IngressRoute, IngressRouteTCP, IngressRouteUDP), straight
 *   to a Service that selects its pods or through a TraefikService;
 * - a k8s Ingress to such a Service;
 * - such a Service of type LoadBalancer or NodePort, or with externalIPs;
 * - a port on its node: a hostPort, or the node's own network.
 * Only an IngressRoute route can carry the admin-auth middleware.
 */
export function waysInTo(w: Workload, docs: K8sDoc[]): WayIn[] {
  const services = servicesSelecting(w, docs);
  const serviceNames = new Set(services.map(nameOf));
  const ways: WayIn[] = [];
  for (const s of services) {
    const type = str(at(s.doc, 'spec', 'type'));
    if (type === 'LoadBalancer' || type === 'NodePort') {
      ways.push({ via: `${type} Service/${nameOf(s)} (${s.file})`, behindAdminAuth: false });
    }
    if (list(at(s.doc, 'spec', 'externalIPs')).length > 0) {
      ways.push({ via: `externalIPs on Service/${nameOf(s)} (${s.file})`, behindAdminAuth: false });
    }
  }
  for (const d of docs) {
    const kind = kindOf(d) ?? '';
    if (TRAEFIK_ROUTES.has(kind)) {
      for (const route of list(at(d.doc, 'spec', 'routes'))) {
        const targets = list(at(route, 'services')).flatMap((t) => serviceTargets(t, docs));
        if (!targets.some((t) => serviceNames.has(t))) continue;
        const middlewares = list(at(route, 'middlewares')).map((m) => str(at(m, 'name')));
        const match = str(at(route, 'match'));
        ways.push({
          via: `${kind}/${nameOf(d)}${match ? ` ${match}` : ''} (${d.file})`,
          behindAdminAuth: kind === 'IngressRoute' && middlewares.includes('admin-auth'),
        });
      }
    } else if (kind === 'Ingress') {
      const backends = [
        at(d.doc, 'spec', 'defaultBackend'),
        ...list(at(d.doc, 'spec', 'rules')).flatMap((r) =>
          list(at(r, 'http', 'paths')).map((p) => at(p, 'backend'))
        ),
      ].map((b) => str(at(b, 'service', 'name')));
      if (backends.some((b) => b && serviceNames.has(b))) {
        ways.push({ via: `Ingress/${nameOf(d)} (${d.file})`, behindAdminAuth: false });
      }
    }
  }
  for (const { port, hostIP } of w.hostPorts) {
    ways.push({
      via: `hostPort ${port}${hostIP ? ` on ${hostIP}` : ''} (${w.file})`,
      behindAdminAuth: false,
    });
  }
  if (w.hostNetwork) ways.push({ via: `hostNetwork (${w.file})`, behindAdminAuth: false });
  return ways;
}

/**
 * What is wrong with how an add-on's declared workloads can be reached. A
 * workload it does not declare public has no way in from outside the cluster.
 * One it declares public says why, and every way in to it passes admin-auth
 * (the app's super_admin check) first. A HelmRelease is declared public or
 * not at all: its pods are not in the manifests, so nothing here can show
 * they cannot be reached. Empty when all is well.
 */
export function exposureProblems(
  addon: string,
  declared: DeclaredWorkload[],
  docs: K8sDoc[]
): string[] {
  const workloads = workloadsOf(docs);
  return declared.flatMap((d) => {
    const id = `${d.kind}/${d.name}`;
    const w = workloads.find((x) => x.id === id);
    if (!w) return [`${addon} declares ${id}, which no manifest defines`];
    const ways = waysInTo(w, docs);
    if (d.public === undefined) {
      if (!w.podsInManifests) {
        return [
          `${id} (${addon}) runs pods from a chart the manifests do not hold, so it is ` +
            'declared public, with why, or not at all',
        ];
      }
      return ways.map(
        (way) =>
          `${id} (${addon}) is reachable from outside the cluster through ${way.via}, ` +
          `and ${addon} does not declare it public`
      );
    }
    const problems = d.public.trim() ? [] : [`${addon} declares ${id} public without saying why`];
    for (const way of ways.filter((x) => !x.behindAdminAuth)) {
      problems.push(`${id} (${addon}) is public, and ${way.via} reaches it without admin-auth`);
    }
    return problems;
  });
}

/**
 * The one address an admin-auth middleware may ask for its verdict: the
 * app's role check for a super_admin, at the app Service's name, bare or
 * qualified with its namespace (for an add-on in a namespace of its own).
 */
const ADMIN_AUTH_ADDRESS =
  /^http:\/\/app(?:\.vibecarbon(?:\.svc(?:\.cluster\.local)?)?)?:3000\/api\/_internal\/verify-role\?role=super_admin$/;

/** The files that define an admin-auth middleware. */
export function adminAuthFiles(docs: K8sDoc[]): string[] {
  return docs
    .filter((d) => kindOf(d) === 'Middleware' && nameOf(d) === 'admin-auth')
    .map((d) => d.file);
}

/**
 * Each admin-auth middleware that asks anything but the app's super_admin
 * check, as one line. Empty when all is well.
 */
export function adminAuthProblems(docs: K8sDoc[]): string[] {
  return docs
    .filter((d) => kindOf(d) === 'Middleware' && nameOf(d) === 'admin-auth')
    .flatMap((d) => {
      const address = str(at(d.doc, 'spec', 'forwardAuth', 'address'));
      return address && ADMIN_AUTH_ADDRESS.test(address)
        ? []
        : [`${d.file}: admin-auth asks ${address ?? 'nothing'}, not the app's super_admin check`];
    });
}
