import { describe, expect, it, vi } from 'vitest';

import {
  captureClusterCsiVolumes,
  isCsiVolumeName,
  parseCsiPersistentVolumes,
} from '../../../src/lib/csi-volumes.js';
import { linodePv } from '../../_shared/linode-csi-pv.js';
import { scalewayPv } from '../../_shared/scaleway-csi-pv.js';
import { vultrPv } from '../../_shared/vultr-csi-pv.js';

/**
 * Layer 1 of the CSI-volume destroy leak fix: capture the PROVIDER volume ids
 * from the cluster's own PersistentVolumes while the API server is still up.
 *
 * Fixtures below are the real wire shapes of the two drivers this repo pins
 * (hcloud csi-driver v2.24.1 via carbon/cloud-init/k3s/master-init.sh,
 * csi-digitalocean v4.19.0 via do-master-init.sh) — including the details that
 * actually bite: Hetzner's volumeHandle is the numeric volume id rendered as a
 * STRING, and its topology key is `csi.hetzner.cloud/location` while DO's is a
 * bare `region`. Both survived the v2.9.0 -> v2.18.1 bump verbatim
 * (`VolumeId: strconv.FormatInt(volume.ID, 10)` and
 * `TopologySegmentLocation = PluginName + "/location"`), which is why these
 * fixtures did not move with it.
 */

const hetznerPv = (name: string, handle: string, location = 'nbg1') => ({
  kind: 'PersistentVolume',
  metadata: {
    name,
    annotations: { 'pv.kubernetes.io/provisioned-by': 'csi.hetzner.cloud' },
  },
  spec: {
    accessModes: ['ReadWriteOnce'],
    capacity: { storage: '10Gi' },
    csi: {
      driver: 'csi.hetzner.cloud',
      fsType: 'ext4',
      volumeHandle: handle,
      volumeAttributes: {
        'storage.kubernetes.io/csiProvisionerIdentity': '1754300000000-8081-csi.hetzner.cloud',
      },
    },
    nodeAffinity: {
      required: {
        nodeSelectorTerms: [
          {
            matchExpressions: [
              { key: 'csi.hetzner.cloud/location', operator: 'In', values: [location] },
            ],
          },
        ],
      },
    },
    persistentVolumeReclaimPolicy: 'Delete',
    storageClassName: 'hcloud-volumes',
    volumeMode: 'Filesystem',
  },
  status: { phase: 'Bound' },
});

const doPv = (name: string, handle: string, region = 'nyc3') => ({
  kind: 'PersistentVolume',
  metadata: {
    name,
    annotations: { 'pv.kubernetes.io/provisioned-by': 'dobs.csi.digitalocean.com' },
  },
  spec: {
    accessModes: ['ReadWriteOnce'],
    capacity: { storage: '10Gi' },
    csi: {
      driver: 'dobs.csi.digitalocean.com',
      fsType: 'ext4',
      volumeHandle: handle,
      volumeAttributes: {
        'storage.kubernetes.io/csiProvisionerIdentity':
          '1754300000000-8081-dobs.csi.digitalocean.com',
      },
    },
    nodeAffinity: {
      required: {
        nodeSelectorTerms: [
          { matchExpressions: [{ key: 'region', operator: 'In', values: [region] }] },
        ],
      },
    },
    persistentVolumeReclaimPolicy: 'Delete',
    storageClassName: 'do-block-storage',
    volumeMode: 'Filesystem',
  },
  status: { phase: 'Bound' },
});

const PVC_A = 'pvc-1c3f8b2a-4d5e-4f60-9a1b-2c3d4e5f6071';
const PVC_B = 'pvc-2d4e9c3b-5e6f-4071-8b2c-3d4e5f607182';

describe('parseCsiPersistentVolumes — hcloud csi-driver v2.24.1 fixtures', () => {
  it('extracts the numeric Hetzner volume id from spec.csi.volumeHandle as a string', () => {
    const { volumes } = parseCsiPersistentVolumes({
      items: [hetznerPv(PVC_A, '100604631')],
    });

    expect(volumes).toEqual([
      {
        pvName: PVC_A,
        driver: 'csi.hetzner.cloud',
        providerId: 'hetzner',
        // Hetzner's CreateVolume returns strconv.FormatInt(volume.ID, 10) —
        // a string handle that must later be compared to a NUMBER volume.id.
        volumeId: '100604631',
        regions: ['nbg1'],
        phase: 'Bound',
        reclaimPolicy: 'Delete',
      },
    ]);
  });

  it('reads the region from the csi.hetzner.cloud/location topology key', () => {
    const { volumes } = parseCsiPersistentVolumes({
      items: [hetznerPv(PVC_A, '1', 'hel1'), hetznerPv(PVC_B, '2', 'nbg1')],
    });

    expect(volumes.map((v) => v.regions)).toEqual([['hel1'], ['nbg1']]);
  });

  it('accepts a raw JSON string (kubectl stdout) as well as a parsed object', () => {
    const { volumes } = parseCsiPersistentVolumes(
      JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [hetznerPv(PVC_A, '7')] }),
    );

    expect(volumes.map((v) => v.volumeId)).toEqual(['7']);
  });
});

describe('parseCsiPersistentVolumes — csi-digitalocean v4.19.0 fixtures', () => {
  it('extracts the DO volume UUID and the bare `region` topology key', () => {
    const { volumes } = parseCsiPersistentVolumes({
      items: [doPv(PVC_A, 'e2ba5a3c-c714-11e8-bc0c-0a58ac14421e', 'sfo3')],
    });

    expect(volumes).toEqual([
      {
        pvName: PVC_A,
        driver: 'dobs.csi.digitalocean.com',
        providerId: 'digitalocean',
        volumeId: 'e2ba5a3c-c714-11e8-bc0c-0a58ac14421e',
        regions: ['sfo3'],
        phase: 'Bound',
        reclaimPolicy: 'Delete',
      },
    ]);
  });

  it('also accepts the well-known topology.kubernetes.io/region key', () => {
    const pv = doPv(PVC_A, 'vol-1');
    pv.spec.nodeAffinity.required.nodeSelectorTerms = [
      {
        matchExpressions: [
          { key: 'topology.kubernetes.io/region', operator: 'In', values: ['ams3'] },
        ],
      },
    ];

    const { volumes } = parseCsiPersistentVolumes({ items: [pv] });

    expect(volumes[0].regions).toEqual(['ams3']);
  });
});

describe('parseCsiPersistentVolumes — what it deliberately does NOT claim', () => {
  it('ignores non-CSI PVs (hostPath / local-path) — there is no provider volume to delete', () => {
    const { volumes } = parseCsiPersistentVolumes({
      items: [
        { metadata: { name: 'local-pv' }, spec: { hostPath: { path: '/data' } } },
        hetznerPv(PVC_A, '11'),
      ],
    });

    expect(volumes.map((v) => v.volumeId)).toEqual(['11']);
  });

  it('reports an unknown CSI driver instead of guessing at its volumeHandle', () => {
    const { volumes, skippedDrivers } = parseCsiPersistentVolumes({
      items: [
        {
          metadata: { name: 'longhorn-pv' },
          spec: { csi: { driver: 'driver.longhorn.io', volumeHandle: 'lh-1' } },
        },
        hetznerPv(PVC_A, '11'),
      ],
    });

    expect(volumes.map((v) => v.volumeId)).toEqual(['11']);
    expect(skippedDrivers).toEqual(['driver.longhorn.io']);
  });

  it('survives malformed items rather than throwing away the whole listing', () => {
    const { volumes } = parseCsiPersistentVolumes({
      items: [null, {}, { spec: {} }, { spec: { csi: {} } }, hetznerPv(PVC_A, '11')],
    });

    expect(volumes.map((v) => v.volumeId)).toEqual(['11']);
  });

  it('returns nothing (not a throw) for unparseable stdout', () => {
    expect(parseCsiPersistentVolumes('<html>gateway timeout</html>')).toEqual({
      volumes: [],
      skippedDrivers: [],
      unreadable: [],
    });
  });

  it('de-duplicates PVs that share a volumeHandle', () => {
    const { volumes } = parseCsiPersistentVolumes({
      items: [hetznerPv(PVC_A, '11'), hetznerPv(PVC_B, '11')],
    });

    expect(volumes).toHaveLength(1);
  });
});

describe('captureClusterCsiVolumes', () => {
  const okDeps = (payload: unknown) => ({
    existsSync: () => true,
    runCommand: vi.fn(() => JSON.stringify(payload)),
  });

  it('captures ids and regions from a live cluster, attached or not', () => {
    const deps = okDeps({
      items: [hetznerPv(PVC_A, '100604631', 'nbg1'), hetznerPv(PVC_B, '100604632', 'hel1')],
    });

    const result = captureClusterCsiVolumes('/tmp/kubeconfig-prod', deps);

    expect(result.ok).toBe(true);
    expect(result.volumeIds).toEqual(['100604631', '100604632']);
    expect(result.regions.sort()).toEqual(['hel1', 'nbg1']);
    expect(result.reason).toBeNull();
  });

  it('asks kubectl for PVs with an explicit kubeconfig and request timeout', () => {
    const deps = okDeps({ items: [] });

    captureClusterCsiVolumes('/tmp/kubeconfig-prod', deps);

    expect(deps.runCommand).toHaveBeenCalledWith(
      [
        'kubectl',
        '--kubeconfig',
        '/tmp/kubeconfig-prod',
        'get',
        'pv',
        '-o',
        'json',
        '--request-timeout=60s',
      ],
      { silent: true, returnOutput: true },
    );
  });

  it('a cluster with zero PVs is a SUCCESSFUL capture (nothing to reap), not a failure', () => {
    const result = captureClusterCsiVolumes('/tmp/kubeconfig-prod', okDeps({ items: [] }));

    expect(result.ok).toBe(true);
    expect(result.volumeIds).toEqual([]);
  });

  // Every branch below leaves the destroy UNABLE to prove it cleaned up. Each
  // one must say so — `ok: false` is what switches the caller into its loud,
  // degraded backstop instead of printing "No orphaned volumes found".
  it('reports a missing kubeconfig (cluster never came up / already cleaned)', () => {
    const result = captureClusterCsiVolumes('/tmp/kubeconfig-prod', {
      existsSync: () => false,
      runCommand: vi.fn(),
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('no kubeconfig');
  });

  it('reports a dead cluster (kubectl throws) without throwing itself', () => {
    const result = captureClusterCsiVolumes('/tmp/kubeconfig-prod', {
      existsSync: () => true,
      runCommand: () => {
        throw new Error('Unable to connect to the server: dial tcp i/o timeout');
      },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('kubectl get pv failed');
    expect(result.volumeIds).toEqual([]);
  });

  it('reports non-JSON stdout rather than treating it as an empty cluster', () => {
    const result = captureClusterCsiVolumes('/tmp/kubeconfig-prod', {
      existsSync: () => true,
      runCommand: () => 'error: the server doesn\'t have a resource type "pv"',
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not JSON');
  });

  it('reports a JSON payload with no items array rather than claiming zero PVs', () => {
    const result = captureClusterCsiVolumes('/tmp/kubeconfig-prod', {
      existsSync: () => true,
      runCommand: () => JSON.stringify({ kind: 'Status', status: 'Failure', code: 401 }),
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('no items array');
  });

  it('reports empty stdout', () => {
    const result = captureClusterCsiVolumes('/tmp/kubeconfig-prod', {
      existsSync: () => true,
      runCommand: () => '',
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('no output');
  });
});

describe('isCsiVolumeName', () => {
  it('matches the pvc-<uuid> names both drivers generate', () => {
    expect(isCsiVolumeName(PVC_A)).toBe(true);
  });

  it('does not match an operator-named volume that merely starts with pvc-', () => {
    // The loose `startsWith('pvc-')` test is what makes a name heuristic
    // dangerous; the anchored UUID form is what makes it merely imprecise.
    expect(isCsiVolumeName('pvc-backups')).toBe(false);
    expect(isCsiVolumeName('pvc-')).toBe(false);
    expect(isCsiVolumeName('vibecarbon-db-data')).toBe(false);
    expect(isCsiVolumeName(undefined)).toBe(false);
  });
});

describe('parseCsiPersistentVolumes — linode-blockstorage-csi-driver v1.1.5 fixtures', () => {
  it('reads the Linode volume id from the front of the volume key', () => {
    const { volumes, unreadable } = parseCsiPersistentVolumes({
      items: [linodePv(PVC_A, '18990608-pvc-3f78299e01d6487f')],
    });
    expect(unreadable).toEqual([]);
    expect(volumes).toEqual([
      {
        pvName: PVC_A,
        driver: 'linodebs.csi.linode.com',
        providerId: 'linode',
        volumeId: '18990608',
        regions: ['us-iad'],
        phase: 'Bound',
        reclaimPolicy: 'Delete',
      },
    ]);
  });

  it('reports a Linode volume key it cannot read instead of guessing at an id', () => {
    for (const handle of ['pvc-3f78299e01d6487f', '18990608', '-pvc-x', 'abc-pvc-x']) {
      const { volumes, unreadable } = parseCsiPersistentVolumes({
        items: [linodePv(PVC_A, handle)],
      });
      expect(volumes, handle).toEqual([]);
      expect(unreadable, handle).toEqual([
        { pvName: PVC_A, driver: 'linodebs.csi.linode.com', volumeHandle: handle },
      ]);
    }
  });

  it('keeps the Hetzner and DigitalOcean handles as they are', () => {
    const { volumes } = parseCsiPersistentVolumes({
      items: [hetznerPv(PVC_A, '100604631'), doPv(PVC_B, '506f78a4-e098-11e5-ad9f-000f53306ae1')],
    });
    expect(volumes.map((v) => v.volumeId)).toEqual([
      '100604631',
      '506f78a4-e098-11e5-ad9f-000f53306ae1',
    ]);
  });
});

describe('parseCsiPersistentVolumes — vultr-csi v0.19.1 fixtures', () => {
  const UUID = '6d3a8f2e-1b4c-4e5f-9a7b-0c1d2e3f4a5b';

  it('takes the block storage UUID from the volumeHandle and the bare `region` key', () => {
    const { volumes, unreadable } = parseCsiPersistentVolumes({ items: [vultrPv(PVC_A, UUID)] });
    expect(unreadable).toEqual([]);
    expect(volumes).toEqual([
      {
        pvName: PVC_A,
        driver: 'block.csi.vultr.com',
        providerId: 'vultr',
        volumeId: UUID,
        regions: ['ewr'],
        phase: 'Bound',
        reclaimPolicy: 'Delete',
      },
    ]);
  });

  it('reports a handle that is not a UUID instead of guessing at an id', () => {
    for (const handle of ['pvc-0123456789abcdef', '6d3a8f2e', `${UUID}-x`, `x${UUID}`]) {
      const { volumes, unreadable } = parseCsiPersistentVolumes({
        items: [vultrPv(PVC_A, handle)],
      });
      expect(volumes, handle).toEqual([]);
      expect(unreadable, handle).toEqual([
        { pvName: PVC_A, driver: 'block.csi.vultr.com', volumeHandle: handle },
      ]);
    }
  });
});

describe('parseCsiPersistentVolumes — scaleway-csi v0.3.6 fixtures', () => {
  const UUID = '6d3a8f2e-1b4c-4e5f-9a7b-0c1d2e3f4a5b';

  it('takes the volume uuid from a `<zone>/<uuid>` handle and the zone topology key', () => {
    const { volumes, unreadable } = parseCsiPersistentVolumes({
      items: [scalewayPv(PVC_A, `nl-ams-1/${UUID}`, 'nl-ams-1')],
    });
    expect(unreadable).toEqual([]);
    expect(volumes).toEqual([
      {
        pvName: PVC_A,
        driver: 'csi.scaleway.com',
        providerId: 'scaleway',
        volumeId: UUID,
        regions: ['nl-ams-1'],
        phase: 'Bound',
        reclaimPolicy: 'Delete',
      },
    ]);
  });

  it('reports a handle that is not `<zone>/<uuid>` instead of guessing at an id', () => {
    for (const handle of [
      UUID,
      'fr-par-1/x',
      `fr-par-1/${UUID}/x`,
      `/${UUID}`,
      `fr-par-1/${UUID}-x`,
      `FR-PAR-1/${UUID}`,
    ]) {
      const { volumes, unreadable } = parseCsiPersistentVolumes({
        items: [scalewayPv(PVC_A, handle)],
      });
      expect(volumes, handle).toEqual([]);
      expect(unreadable, handle).toEqual([
        { pvName: PVC_A, driver: 'csi.scaleway.com', volumeHandle: handle },
      ]);
    }
  });
});

describe('captureClusterCsiVolumes — a volume key it cannot read', () => {
  // A capture that silently dropped such a PV would still read as complete,
  // and destroy would then defer that PV's volume as proven "not ours", the
  // same silent leak. Failing the capture sends destroy to the loud
  // project-label backstop instead.
  it('fails the capture, naming the PersistentVolume', () => {
    const runCommand = vi.fn(() =>
      JSON.stringify({
        items: [linodePv(PVC_A, '18990608-pvc-3f78299e01d6487f'), linodePv(PVC_B, 'not-a-key')],
      }),
    );
    const capture = captureClusterCsiVolumes('/kc', { runCommand, existsSync: () => true });
    expect(capture.ok).toBe(false);
    expect(capture.reason).toContain(PVC_B);
    expect(capture.reason).toContain('linodebs.csi.linode.com');
  });
});
