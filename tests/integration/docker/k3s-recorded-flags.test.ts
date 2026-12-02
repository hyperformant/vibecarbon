/**
 * One k3s node, started with the flags a real master installs with.
 *
 * The version channel's k3s smoke test: `.github/workflows/version-channel.yml`
 * runs this on a version before the list names it (VC_K3S_VERSION), on a runner,
 * with no cloud spend. It checks the published mirror itself, so it needs a
 * version to check: a plain `pnpm test:docker` skips it and needs nothing published.
 *
 * What it proves that nothing cheaper can. The flags are read out of
 * master-init.sh, so `--system-default-registry` is really on, and registries.yaml
 * is built from the same snippet a node gets, so a system image reaches this node
 * only through our ghcr mirror, by tag, with no credential. If the mirror is
 * short of one, or a package is private, or the release needs a system image the
 * rewrite does not cover, its pod never starts and this fails. It also installs
 * the Traefik CRDs of the Traefik about to be published, which fails if upstream
 * moved that file.
 *
 * What stands in for the cloud: the container's one address plays both the
 * public and the private one. Nothing runs a cloud controller, so this test
 * removes the taint a real CCM removes.
 *
 * Every container and network here is named vctest-* and removed in afterAll.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import { K3S_SYSTEM_REGISTRY, k3sVersion, traefikImageRef } from '../../../src/lib/images.js';
import { dockerRunner, waitFor } from '../../_shared/docker-sync.js';
import { k3sServerFlags } from '../../_shared/k3s-server-flags.js';
import { readRepoFile } from '../../_shared/source-files.js';

const describeDocker =
  process.env.DOCKER_INTEGRATION === 'true' && process.env.VC_K3S_VERSION
    ? describe
    : describe.skip;

const VERSION = process.env.VC_K3S_VERSION || k3sVersion();
const IMAGE = `rancher/k3s:${VERSION.replace('+', '-')}`;
const TRAEFIK_TAG = (process.env.VC_TRAEFIK_IMAGE || traefikImageRef()).match(
  /:(v[\d.]+)@/,
)?.[1] as string;
const NODE = `vctest-k3s-${process.pid}`;
const NET = `vctest-k3s-net-${process.pid}`;
// The address master-init.sh names as the advertise address.
const NODE_IP = '10.0.1.1';
const TAINT = 'node.cloudprovider.kubernetes.io/uninitialized-';
// Long, because a first pull of every system image is the point.
const LONG = 230_000;

const { run, must } = dockerRunner({ timeoutMs: LONG });
const kubectl = (...args: string[]) => must('docker', ['exec', NODE, 'kubectl', ...args]);

/** registries.yaml as master-init.sh writes it: its snippet's heredoc, run by bash. */
function registriesYaml() {
  const heredoc = readRepoFile('carbon/cloud-init/k3s/_k3s-registries.sh').match(
    /registries\.yaml (<< REGEOF\n[\s\S]*?\nREGEOF)\n/,
  )?.[1];
  if (!heredoc) throw new Error('_k3s-registries.sh has no registries.yaml heredoc');
  return execFileSync('bash', ['-c', `cat ${heredoc}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, REGISTRY_IP: NODE_IP },
  });
}

describeDocker(`k3s ${VERSION} with the flags in master-init.sh`, () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vctest-k3s-'));
    writeFileSync(join(dir, 'registries.yaml'), registriesYaml());
    must('docker', [
      'network',
      'create',
      '--subnet',
      '10.0.1.0/24',
      '--gateway',
      '10.0.1.254',
      NET,
    ]);
    const flags = k3sServerFlags(loadCloudInit('master-init.sh'), {
      k3s_token: 'vctest',
      floating_ip: NODE_IP,
      PUBLIC_IP: NODE_IP,
      PRIVATE_IFACE: 'eth0',
    });
    must('docker', [
      'run',
      '-d',
      '--privileged',
      '--name',
      NODE,
      '--network',
      NET,
      '--ip',
      NODE_IP,
      '--tmpfs',
      '/run',
      '--tmpfs',
      '/var/run',
      '-v',
      '/var/lib/rancher/k3s',
      '-v',
      `${join(dir, 'registries.yaml')}:/etc/rancher/k3s/registries.yaml:ro`,
      IMAGE,
      'server',
      ...flags,
    ]);
    waitFor(
      'the node to register',
      () => run('docker', ['exec', NODE, 'kubectl', 'get', 'node', '-o', 'name']).stdout.length > 0,
      120_000,
      2000,
    );
    kubectl('taint', 'nodes', '--all', TAINT);
  }, LONG);

  afterAll(() => {
    run('docker', ['rm', '-f', '-v', NODE]);
    run('docker', ['network', 'rm', NET]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('runs the version under test', () => {
    expect(
      kubectl('get', 'node', '-o', 'jsonpath={.items[0].status.nodeInfo.kubeletVersion}'),
    ).toBe(VERSION);
  });

  it(
    'the node goes Ready and the system pods start, pulled only through our mirror',
    () => {
      kubectl('wait', 'node', '--all', '--for=condition=Ready', '--timeout=120s');
      for (const deployment of ['coredns', 'metrics-server', 'local-path-provisioner']) {
        // k3s applies its add-ons a moment after the node registers.
        waitFor(
          deployment,
          () =>
            run('docker', [
              'exec',
              NODE,
              'kubectl',
              '-n',
              'kube-system',
              'get',
              `deployment/${deployment}`,
            ]).status === 0,
          60_000,
          2000,
        );
        kubectl(
          '-n',
          'kube-system',
          'rollout',
          'status',
          `deployment/${deployment}`,
          '--timeout=150s',
        );
      }
      const images = kubectl(
        'get',
        'pods',
        '-A',
        '-o',
        'jsonpath={.items[*].spec.containers[*].image}',
      )
        .split(/\s+/)
        .filter(Boolean);
      expect(images.length).toBeGreaterThanOrEqual(3);
      // A chart k3s starts shipping can need an image we do not mirror, and its
      // pod waits on the pull forever while everything above still passes.
      expect(
        kubectl(
          'get',
          'pods',
          '-A',
          '--field-selector=status.phase!=Running,status.phase!=Succeeded',
          '-o',
          'name',
        ),
      ).toBe('');
      for (const image of images)
        expect(image.startsWith(`${K3S_SYSTEM_REGISTRY}/`), image).toBe(true);
    },
    LONG,
  );

  it(
    'the Traefik CRDs of the Traefik about to go out install',
    () => {
      const kustomization = readRepoFile(
        'carbon/k8s/infra/traefik-crds/kustomization.yaml',
      ).replaceAll('{{TRAEFIK_VERSION}}', TRAEFIK_TAG);
      must('docker', ['exec', NODE, 'mkdir', '-p', '/tmp/traefik-crds']);
      must(
        'docker',
        ['exec', '-i', NODE, 'sh', '-c', 'cat > /tmp/traefik-crds/kustomization.yaml'],
        { input: kustomization },
      );
      kubectl('apply', '-k', '/tmp/traefik-crds');
      kubectl(
        'wait',
        '--for=condition=established',
        '--timeout=60s',
        'crd/ingressroutes.traefik.io',
      );
    },
    LONG,
  );
});
