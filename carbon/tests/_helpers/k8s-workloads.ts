/**
 * The k8s workloads a project's manifests define, and every way in to each one
 * from outside the cluster, for tests/structural/security-invariants.test.ts.
 *
 * Plain functions over parsed YAML documents, with no YAML library and no
 * imports, so the vibecarbon CLI's own tests run this same reading over each
 * add-on's bundle before it ships.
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
  file: string;
  podLabels: Record<string, string>;
  /** The pod binds a port on its node (hostPort or hostNetwork). */
  onHostNetwork: boolean;
}

/** One way in from outside the cluster, and whether it passes admin-auth first. */
export interface WayIn {
  via: string;
  behindAdminAuth: boolean;
}

/**
 * The `{{TOKEN}}` placeholders the deploy fills in, as plain words, so a YAML
 * parser reads each file as the cluster will.
 */
export const neutralizePlaceholders = (text: string) =>
  text.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g, '$1');

const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'HelmRelease']);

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
    if (!kind || !name || !WORKLOAD_KINDS.has(kind)) return [];
    const pod = at(d.doc, 'spec', 'template');
    const containers = [
      ...list(at(pod, 'spec', 'containers')),
      ...list(at(pod, 'spec', 'initContainers')),
    ];
    const hostPort = containers.some((c) =>
      list(at(c, 'ports')).some((p) => at(p, 'hostPort') !== undefined)
    );
    return [
      {
        id: `${kind}/${name}`,
        file: d.file,
        podLabels: labelsOf(at(pod, 'metadata', 'labels')),
        onHostNetwork: hostPort || at(pod, 'spec', 'hostNetwork') === true,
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
 * Every way in to `w` from outside the cluster: a Traefik route (IngressRoute
 * or IngressRouteTCP) or a k8s Ingress to a Service that selects its pods, a
 * LoadBalancer or NodePort Service that does, or a port on its node. Only an
 * IngressRoute route can carry the admin-auth middleware.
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
  }
  for (const d of docs) {
    const kind = kindOf(d);
    if (kind === 'IngressRoute' || kind === 'IngressRouteTCP') {
      for (const route of list(at(d.doc, 'spec', 'routes'))) {
        const targets = list(at(route, 'services')).map((s) => str(at(s, 'name')));
        if (!targets.some((t) => t && serviceNames.has(t))) continue;
        const middlewares = list(at(route, 'middlewares')).map((m) => str(at(m, 'name')));
        ways.push({
          via: `${kind}/${nameOf(d)} ${str(at(route, 'match')) ?? ''} (${d.file})`.trim(),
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
  if (w.onHostNetwork) ways.push({ via: `a port on its node (${w.file})`, behindAdminAuth: false });
  return ways;
}

/**
 * What is wrong with how an add-on's declared workloads can be reached. A
 * workload it does not declare public has no way in from outside the cluster.
 * One it declares public says why, and every way in to it passes admin-auth
 * (the app's super_admin check) first. Empty when all is well.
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
 * Every admin-auth middleware the documents define, with the address it sends
 * each request to for the verdict.
 */
export function adminAuthMiddlewares(docs: K8sDoc[]): { file: string; address?: string }[] {
  return docs
    .filter((d) => kindOf(d) === 'Middleware' && nameOf(d) === 'admin-auth')
    .map((d) => ({ file: d.file, address: str(at(d.doc, 'spec', 'forwardAuth', 'address')) }));
}
