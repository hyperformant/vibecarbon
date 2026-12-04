/**
 * M3 Task 3 — shape assertions on the raw
 * carbon/cloud-init/k3s/do-{master,worker}-init.sh templates: install
 * ordering, k3s flag contract, and absent-flag guards. These check the
 * TEMPLATE SOURCE directly (not a rendered instance) since ordering/flag
 * presence doesn't depend on vars.
 *
 * See tests/unit/providers/digitalocean-k8s-user-data.test.ts for the
 * render-level (vars-substitution) contract, and
 * tests/unit/providers/hetzner-k8s-user-data.test.ts for the Hetzner
 * byte-identical pin.
 */
import { describe, expect, it } from 'vitest';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';

describe('M3 Task 3 — do-master-init.sh shape', () => {
  const master = loadCloudInit('do-master-init.sh');

  it('installs the CCM before the CSI crds, the crds before the driver, and the ready marker last', () => {
    const ccmIdx = master.indexOf(
      'digitalocean-cloud-controller-manager/v0.1.72/releases/digitalocean-cloud-controller-manager/v0.1.72.yml',
    );
    const crdsIdx = master.indexOf('csi-digitalocean-v4.19.0/crds.yaml');
    const driverIdx = master.indexOf('csi-digitalocean-v4.19.0/driver.yaml');
    const markerIdx = master.indexOf('touch /tmp/k3s-ready');

    for (const idx of [ccmIdx, crdsIdx, driverIdx, markerIdx]) {
      expect(idx).toBeGreaterThan(-1);
    }
    expect(ccmIdx).toBeLessThan(crdsIdx);
    expect(crdsIdx).toBeLessThan(driverIdx);
    expect(driverIdx).toBeLessThan(markerIdx);
  });

  it('creates no Secret: the CLI hands the DigitalOcean token to the cluster', () => {
    // applyCloudSecrets, once the apiserver serves; the CCM and the CSI
    // controller wait for it (tests/unit/deploy/k8s-cloud-secrets.test.ts).
    expect(master).not.toContain('create secret');
  });

  it('pins the CCM to v0.1.72 and the CSI driver to v4.19.0 by tag (never `master`/`latest`)', () => {
    expect(master).toContain(
      'https://raw.githubusercontent.com/digitalocean/digitalocean-cloud-controller-manager/v0.1.72/releases/digitalocean-cloud-controller-manager/v0.1.72.yml',
    );
    expect(master).toContain(
      'https://raw.githubusercontent.com/digitalocean/csi-digitalocean/v4.19.0/deploy/kubernetes/releases/csi-digitalocean-v4.19.0/crds.yaml',
    );
    expect(master).toContain(
      'https://raw.githubusercontent.com/digitalocean/csi-digitalocean/v4.19.0/deploy/kubernetes/releases/csi-digitalocean-v4.19.0/driver.yaml',
    );
  });

  it('pre-seeds the provider-id kubelet arg from the metadata-derived droplet id', () => {
    expect(master).toContain('--kubelet-arg="provider-id=digitalocean://$DROPLET_ID"');
    expect(master).toContain('--kubelet-arg="cloud-provider=external"');
  });

  it('disables the k3s built-in cloud controller and bundled servicelb', () => {
    expect(master).toContain('--disable-cloud-controller');
    expect(master).toContain('--disable=servicelb');
  });

  it('does NOT set --flannel-backend=wireguard-native (vxlan default on DO — see M3 Task 3 report)', () => {
    expect(master).not.toContain('wireguard-native');
    // The k3s install argv itself must never pass --flannel-backend (a bare
    // comment explaining ITS ABSENCE is fine and expected) — check the
    // install command line specifically, not the whole file.
    const installLines = master
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(installLines).not.toMatch(/--flannel-backend/);
  });

  it('does NOT install snapshot-controller.yaml (VolumeSnapshots unwired, matching the equivalent provider path)', () => {
    expect(master).not.toMatch(/kubectl apply -f.*snapshot-controller\.yaml/);
  });

  it('M3 Task 9d: builds a universal toleration into csi-do-node BEFORE the driver apply, never as a patch after it', () => {
    // csi-do-node ships from upstream with NO tolerations at all, so it
    // never schedules onto the tainted dedicated=db node -- the
    // node's CSINode object then never gets the driver's `region`
    // topologyKey and any PV bound there hits a permanent volume node
    // affinity conflict (RCA: DO d3 rig, battery kept-rig deploy
    // iteration 2). This pin exists so a future CSI version bump can't
    // silently drop the patch and reintroduce the wedge. A single bare
    // {operator: Exists} is a strict superset of the toleration set
    // the equivalent provider's CSI release ships.
    expect(master).toContain(`CSI_PATCHES='- patch: |
    apiVersion: apps/v1
    kind: DaemonSet
    metadata: {name: csi-do-node, namespace: kube-system}
    spec: {template: {spec: {tolerations: [{operator: Exists}]}}}'`);
    const driverIdx = master.indexOf('csi-digitalocean-v4.19.0/driver.yaml');
    const patchIdx = master.indexOf('&& csi_patch /root/csi-driver.yaml "$CSI_PATCHES"');
    const applyIdx = master.indexOf('&& kubectl apply -f /root/csi-driver.yaml');
    const markerIdx = master.indexOf('touch /tmp/k3s-ready');
    expect(driverIdx).toBeGreaterThan(-1);
    expect(driverIdx).toBeLessThan(patchIdx);
    expect(patchIdx).toBeLessThan(applyIdx);
    expect(applyIdx).toBeLessThan(markerIdx);
    expect(
      master
        .split('\n')
        .filter((l) => !l.trim().startsWith('#'))
        .join('\n'),
    ).not.toContain('kubectl patch');
    // A master with no driver must never write the ready marker.
    expect(master.indexOf('FATAL: could not install the DigitalOcean CSI driver')).toBeGreaterThan(
      applyIdx,
    );
  });

  it('does NOT bind a floating/reserved IP at the OS level (no ip-addr-add / systemd unit for it)', () => {
    expect(master).not.toMatch(/ip addr add/);
    expect(master).not.toMatch(/\.service/);
  });

  it('does NOT grep for a private-NIC interface name (DO VPC IP is metadata-derived, not discovered)', () => {
    expect(master).not.toContain('inet 10');
    expect(master).not.toContain('dhcpcd');
  });

  it('carries zero hetzner|hcloud|floating|10.0.1. tokens (case-insensitive)', () => {
    expect(master).not.toMatch(/hetzner|hcloud|floating|10\.0\.1\./i);
  });

  it('uses the DigitalOcean metadata path root, not the Hetzner-shaped one', () => {
    expect(master).toContain('169.254.169.254/metadata/v1/');
    expect(master).not.toContain('/hetzner/v1/metadata/');
  });
});

describe('M3 Task 3 — do-worker-init.sh shape', () => {
  const worker = loadCloudInit('do-worker-init.sh');

  it('pre-seeds the provider-id kubelet arg and cloud-provider=external', () => {
    expect(worker).toContain('--kubelet-arg="provider-id=digitalocean://$DROPLET_ID"');
    expect(worker).toContain('--kubelet-arg="cloud-provider=external"');
  });

  it('does NOT install any CCM/CSI/secret (master-only)', () => {
    expect(worker).not.toContain('create secret generic digitalocean');
    expect(worker).not.toMatch(/digitalocean-cloud-controller-manager/);
    expect(worker).not.toMatch(/csi-digitalocean/);
  });

  it('does NOT grep for a private-NIC interface name', () => {
    expect(worker).not.toContain('inet 10');
    expect(worker).not.toContain('dhcpcd');
  });

  it('carries zero hetzner|hcloud|floating|10.0.1. tokens (case-insensitive)', () => {
    expect(worker).not.toMatch(/hetzner|hcloud|floating|10\.0\.1\./i);
  });

  it('uses the DigitalOcean metadata path root, not the Hetzner-shaped one', () => {
    expect(worker).toContain('169.254.169.254/metadata/v1/');
    expect(worker).not.toContain('/hetzner/v1/metadata/');
  });
});

describe('M3 Task 5 — the db node shape (do-worker-init.sh as the db role)', () => {
  const dbInit = loadCloudInit('do-worker-init.sh', { role: 'db' });

  it('pre-seeds the provider-id kubelet arg and cloud-provider=external', () => {
    expect(dbInit).toContain('--kubelet-arg="provider-id=digitalocean://$DROPLET_ID"');
    expect(dbInit).toContain('--kubelet-arg="cloud-provider=external"');
  });

  it('pins the database node-pool via BOOT-TIME k3s agent flags (label + taint), not a post-join kubectl step', () => {
    expect(dbInit).toContain('--node-label="dedicated=db"');
    expect(dbInit).toContain('--node-label="node-pool=db-pool"');
    expect(dbInit).toContain('--node-taint="dedicated=db:NoSchedule"');
    expect(dbInit).not.toMatch(/kubectl (label|taint) node/);
  });

  it('does NOT install any CCM/CSI/secret (master-only)', () => {
    expect(dbInit).not.toContain('create secret generic digitalocean');
    expect(dbInit).not.toMatch(/digitalocean-cloud-controller-manager/);
    expect(dbInit).not.toMatch(/csi-digitalocean/);
  });

  it('does NOT grep for a private-NIC interface name', () => {
    expect(dbInit).not.toContain('inet 10');
    expect(dbInit).not.toContain('dhcpcd');
  });

  it('pre-pulls no chart image: the db image is published and pulled at deploy time', () => {
    // The old background pre-warm pulled a stale postgres tag and the chart
    // gateway, neither of which the deploy runs.
    expect(dbInit).not.toContain('crictl pull');
    expect(dbInit).not.toContain('image-prewarm');
  });

  it('carries zero hetzner|hcloud|floating|10.0.1. tokens (case-insensitive)', () => {
    expect(dbInit).not.toMatch(/hetzner|hcloud|floating|10\.0\.1\./i);
  });

  it('uses the DigitalOcean metadata path root, not the Hetzner-shaped one', () => {
    expect(dbInit).toContain('169.254.169.254/metadata/v1/');
    expect(dbInit).not.toContain('/hetzner/v1/metadata/');
  });
});
