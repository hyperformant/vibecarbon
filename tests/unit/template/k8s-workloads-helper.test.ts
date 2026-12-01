/**
 * carbon/tests/_helpers/k8s-workloads.ts against synthetic manifests: each
 * way in from outside the cluster, each kind of workload, and each rule a
 * declared add-on workload is held to, one failing case per branch. In a real
 * project every caller expects no problems, so without these a branch that
 * stopped finding anything would pass everywhere.
 */
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';
import {
  adminAuthProblems,
  type DeclaredWorkload,
  exposureProblems,
  type K8sDoc,
  k8sDocsOf,
  waysInTo,
  workloadsOf,
} from '../../../carbon/tests/_helpers/k8s-workloads.js';

const FILE = 'k8s/base/console/x.yaml';
const docs = (...objects: object[]): K8sDoc[] => objects.map((doc) => ({ file: FILE, doc }));

const LABELS = { app: 'console' };
const deployment = (pod: object = {}) => ({
  kind: 'Deployment',
  metadata: { name: 'console' },
  spec: {
    template: {
      metadata: { labels: LABELS },
      spec: { containers: [{ name: 'console', ports: [{ containerPort: 8080 }] }], ...pod },
    },
  },
});
const service = (spec: object = {}) => ({
  kind: 'Service',
  metadata: { name: 'console' },
  spec: { selector: LABELS, ports: [{ port: 80 }], ...spec },
});
const route = (kind: string, target: object, middlewares: string[] = []) => ({
  kind,
  metadata: { name: 'console-route' },
  spec: {
    routes: [
      {
        match: 'PathPrefix(`/admin/console`)',
        services: [target],
        middlewares: middlewares.map((name) => ({ name })),
      },
    ],
  },
});
const toService = { name: 'console', port: 80 };
const toTraefikService = { name: 'console-weighted', kind: 'TraefikService' };

const PRIVATE: DeclaredWorkload[] = [{ kind: 'Deployment', name: 'console' }];
const PUBLIC: DeclaredWorkload[] = [
  { kind: 'Deployment', name: 'console', public: 'the console, for super admins' },
];

describe('a declared workload that is not public has no way in', () => {
  const cases: Array<[string, K8sDoc[], string]> = [
    [
      'a LoadBalancer Service',
      docs(deployment(), service({ type: 'LoadBalancer' })),
      'LoadBalancer Service/console',
    ],
    ['a NodePort Service', docs(deployment(), service({ type: 'NodePort' })), 'NodePort Service'],
    [
      'a Service with externalIPs',
      docs(deployment(), service({ externalIPs: ['203.0.113.7'] })),
      'externalIPs on Service/console',
    ],
    [
      'an IngressRoute',
      docs(deployment(), service(), route('IngressRoute', toService)),
      'IngressRoute/',
    ],
    [
      'an IngressRouteTCP',
      docs(deployment(), service(), route('IngressRouteTCP', toService)),
      'IngressRouteTCP/',
    ],
    [
      'an IngressRouteUDP',
      docs(deployment(), service(), route('IngressRouteUDP', toService)),
      'IngressRouteUDP/',
    ],
    [
      'an IngressRoute through a weighted TraefikService',
      docs(deployment(), service(), route('IngressRoute', toTraefikService), {
        kind: 'TraefikService',
        metadata: { name: 'console-weighted' },
        spec: { weighted: { services: [{ name: 'console', port: 80 }] } },
      }),
      'IngressRoute/',
    ],
    [
      'an IngressRoute through a mirroring TraefikService, two deep',
      docs(
        deployment(),
        service(),
        route('IngressRoute', toTraefikService),
        {
          kind: 'TraefikService',
          metadata: { name: 'console-weighted' },
          spec: {
            mirroring: { name: 'other', mirrors: [{ name: 'inner', kind: 'TraefikService' }] },
          },
        },
        {
          kind: 'TraefikService',
          metadata: { name: 'inner' },
          spec: { weighted: { services: [{ name: 'console' }] } },
        },
      ),
      'IngressRoute/',
    ],
    [
      'an Ingress rule',
      docs(deployment(), service(), {
        kind: 'Ingress',
        metadata: { name: 'console' },
        spec: {
          rules: [{ http: { paths: [{ path: '/', backend: { service: { name: 'console' } } }] } }],
        },
      }),
      'Ingress/console',
    ],
    [
      "an Ingress's default backend",
      docs(deployment(), service(), {
        kind: 'Ingress',
        metadata: { name: 'console' },
        spec: { defaultBackend: { service: { name: 'console' } } },
      }),
      'Ingress/console',
    ],
    [
      'a hostPort',
      docs(
        deployment({
          containers: [{ name: 'console', ports: [{ containerPort: 8080, hostPort: 8080 }] }],
        }),
      ),
      'hostPort 8080',
    ],
    ['the node network', docs(deployment({ hostNetwork: true })), 'hostNetwork'],
  ];

  it.each(cases)('%s', (_, manifests, via) => {
    const problems = exposureProblems('console-addon', PRIVATE, manifests);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(via);
    expect(problems[0]).toContain('does not declare it public');
  });

  it('a Service of its own with no route out is no way in (the control)', () => {
    expect(exposureProblems('console-addon', PRIVATE, docs(deployment(), service()))).toEqual([]);
  });

  it('a route to some other Service is no way in to it', () => {
    const other = route('IngressRoute', { name: 'something-else' });
    expect(
      exposureProblems('console-addon', PRIVATE, docs(deployment(), service(), other)),
    ).toEqual([]);
  });
});

describe('a declared public workload says why, and every way in passes admin-auth', () => {
  const behindAuth = route('IngressRoute', toService, ['admin-auth', 'security-headers']);

  it('passes with a reason and admin-auth on its one route', () => {
    expect(
      exposureProblems('console-addon', PUBLIC, docs(deployment(), service(), behindAuth)),
    ).toEqual([]);
  });

  it('fails without a reason', () => {
    const noReason = [{ ...PUBLIC[0], public: '  ' }];
    expect(
      exposureProblems('console-addon', noReason, docs(deployment(), service(), behindAuth)),
    ).toEqual(['console-addon declares Deployment/console public without saying why']);
  });

  it('fails on a route without admin-auth', () => {
    const open = route('IngressRoute', toService, ['security-headers']);
    const problems = exposureProblems('console-addon', PUBLIC, docs(deployment(), service(), open));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('without admin-auth');
  });

  it('fails on a TCP route, which cannot carry admin-auth', () => {
    const tcp = route('IngressRouteTCP', toService, ['admin-auth']);
    expect(
      exposureProblems('console-addon', PUBLIC, docs(deployment(), service(), tcp)),
    ).toHaveLength(1);
  });

  it('fails on a second way in beside the authenticated route', () => {
    const problems = exposureProblems(
      'console-addon',
      PUBLIC,
      docs(deployment(), service({ type: 'LoadBalancer' }), behindAuth),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('LoadBalancer');
  });
});

describe('what a declaration has to match', () => {
  it('a declared workload no manifest defines', () => {
    expect(exposureProblems('console-addon', PRIVATE, docs(service()))).toEqual([
      'console-addon declares Deployment/console, which no manifest defines',
    ]);
  });

  it('a HelmRelease is declared public, with why, or not at all', () => {
    const release = docs({ kind: 'HelmRelease', metadata: { name: 'console' }, spec: {} });
    const helm = (pub?: string): DeclaredWorkload[] => [
      { kind: 'HelmRelease', name: 'console', ...(pub === undefined ? {} : { public: pub }) },
    ];
    expect(exposureProblems('console-addon', helm(), release)).toHaveLength(1);
    expect(
      exposureProblems('console-addon', helm('a chart we vet, behind admin-auth'), release),
    ).toEqual([]);
  });
});

describe('every kind of workload, read at its own pod path', () => {
  const pod = { metadata: { labels: LABELS }, spec: { hostNetwork: true, containers: [] } };
  it.each([
    ['Pod', { kind: 'Pod', metadata: { name: 'x', labels: LABELS }, spec: pod.spec }],
    ['ReplicaSet', { kind: 'ReplicaSet', metadata: { name: 'x' }, spec: { template: pod } }],
    ['Job', { kind: 'Job', metadata: { name: 'x' }, spec: { template: pod } }],
    [
      'CronJob',
      {
        kind: 'CronJob',
        metadata: { name: 'x' },
        spec: { jobTemplate: { spec: { template: pod } } },
      },
    ],
    ['StatefulSet', { kind: 'StatefulSet', metadata: { name: 'x' }, spec: { template: pod } }],
    ['DaemonSet', { kind: 'DaemonSet', metadata: { name: 'x' }, spec: { template: pod } }],
  ])('%s', (kind, doc) => {
    const [w] = workloadsOf(docs(doc));
    expect(w?.id).toBe(`${kind}/x`);
    expect(w?.podLabels).toEqual(LABELS);
    expect(waysInTo(w, docs(doc)).map((way) => way.via)).toEqual([`hostNetwork (${FILE})`]);
  });

  it('a kind that runs no pods is no workload', () => {
    expect(workloadsOf(docs(service(), { kind: 'ConfigMap', metadata: { name: 'x' } }))).toEqual(
      [],
    );
  });
});

describe('admin-auth asks the app for a super_admin, at the app itself', () => {
  const middleware = (address?: string) =>
    docs({
      kind: 'Middleware',
      metadata: { name: 'admin-auth' },
      spec: { forwardAuth: address === undefined ? {} : { address } },
    });

  it.each([
    'http://app:3000/api/_internal/verify-role?role=super_admin',
    'http://app.vibecarbon:3000/api/_internal/verify-role?role=super_admin',
    'http://app.vibecarbon.svc.cluster.local:3000/api/_internal/verify-role?role=super_admin',
  ])('passes %s', (address) => {
    expect(adminAuthProblems(middleware(address))).toEqual([]);
  });

  it.each([
    'http://app:3000/api/_internal/verify-role?role=user',
    'http://anything:3000/api/_internal/verify-role?role=super_admin',
    'http://app.elsewhere:3000/api/_internal/verify-role?role=super_admin',
    'https://app:3000/api/_internal/verify-role?role=super_admin',
    'http://app:3000/api/_internal/verify-role?role=super_admin&role=user',
    undefined,
  ])('refuses %s', (address) => {
    expect(adminAuthProblems(middleware(address))).toHaveLength(1);
  });

  it('a middleware of another name is not admin-auth', () => {
    const other = docs({
      kind: 'Middleware',
      metadata: { name: 'security-headers' },
      spec: { headers: {} },
    });
    expect(adminAuthProblems(other)).toEqual([]);
  });
});

describe('k8sDocsOf', () => {
  it('reads placeholders as words and skips empty documents', () => {
    const text = '---\nkind: Service\nmetadata:\n  name: {{NAME}}\n---\n';
    expect(k8sDocsOf('k8s/x.yaml', text, parseAllDocuments)).toEqual([
      { file: 'k8s/x.yaml', doc: { kind: 'Service', metadata: { name: 'NAME' } } },
    ]);
  });

  it('throws on a file that does not parse, naming it', () => {
    expect(() => k8sDocsOf('k8s/bad.yaml', 'kind: [unclosed\n', parseAllDocuments)).toThrow(
      /^k8s\/bad\.yaml: /,
    );
  });
});
