/**
 * A Deployment whose pod binds a port on the node recreates, never surges.
 *
 * Only one pod can hold a host port. Under the default rolling update the new
 * pod waits Pending for the old one, which never leaves. Traefik (hostPort
 * 80/443) shipped that way: the deploy's pod recycle deleted both pods, each
 * ReplicaSet made a new one, and in 2 of 3 rehearsed redeploys the old one won
 * the ports, so the cluster kept the old Traefik and the deploy still passed.
 *
 * Scope: every yaml file under carbon/k8s and under each add-on's k8s folder in services.
 */

import { join } from 'node:path';
import { loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

// biome-ignore lint/suspicious/noExplicitAny: parsed YAML
type Doc = any;

const bindsHostPort = (doc: Doc) => {
  const pod = doc.spec?.template?.spec ?? {};
  const containers = [...(pod.containers ?? []), ...(pod.initContainers ?? [])];
  return (
    pod.hostNetwork === true ||
    containers.some((c: Doc) => (c.ports ?? []).some((p: Doc) => p.hostPort !== undefined))
  );
};

const hostPortDeployments = sourceFiles(
  [join(REPO_ROOT, 'carbon', 'k8s'), join(REPO_ROOT, 'services')],
  {
    exts: ['.yaml', '.yml'],
    relativeTo: REPO_ROOT,
  },
)
  .filter((file) => file.includes('k8s/'))
  .flatMap((file) =>
    // A bare {{PLACEHOLDER}} is not YAML until it is filled.
    (loadAll(readRepoFile(file).replace(/\{\{([A-Z0-9_]+)\}\}/g, '__$1__')) as Doc[])
      .filter((doc) => doc?.kind === 'Deployment' && bindsHostPort(doc))
      .map((doc) => ({ where: `${file} ${doc.metadata.name}`, strategy: doc.spec.strategy })),
  );

describe('Deployments that bind a host port', () => {
  it('finds the known ones, so an empty scan cannot pass', () => {
    const found = hostPortDeployments.map(({ where }) => where.split(' ')[1]);
    expect(found).toEqual(expect.arrayContaining(['traefik', 'local-registry', 'repl-gateway']));
  });

  it.each(hostPortDeployments)('$where recreates', ({ strategy }) => {
    expect(strategy).toEqual({ type: 'Recreate' });
  });
});
