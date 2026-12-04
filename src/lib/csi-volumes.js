/**
 * Capture the provider volume ids behind a live cluster's PersistentVolumes.
 * CSI volumes are outside Pulumi state and named `pvc-<uuid>` with no project
 * prefix, and attachments miss detached ones, so the PV's `volumeHandle` is the
 * identity destroy.js cleanupOrphanedVolumes deletes after `pulumi destroy`.
 * Per driver (pinned in carbon/cloud-init/k3s/*-init.sh), handle / topology key:
 *   `csi.hetzner.cloud`: id as a STRING (compare by idKey() in destroy.js) /
 *     `csi.hetzner.cloud/location`; labels `project=<name>` and pvc-*.
 *   `dobs.csi.digitalocean.com`, `block.csi.vultr.com`: UUID / `region`.
 *   `csi.scaleway.com`: `<zone>/<uuid>` / `topology.csi.scaleway.com/zone`.
 * DO, Vultr and Scaleway volumes carry no tags: the captured id is the only proof.
 * Why: docs/decisions/2026-11-20-a-k8s-destroy-deletes-csi-volumes-after-the-servers.md
 */

import { existsSync as nodeExistsSync } from 'node:fs';
import { runCommand as nodeRunCommand } from './command.js';
import { PROVIDERS } from './providers/index.js';

/**
 * CSI drivers whose `volumeHandle` we know how to hand to a provider's
 * `deleteVolume()`, by driver name: each provider's CSI_DRIVER (base.js), with
 * its id. A PV from any other driver (local-path, longhorn, nfs, a foreign
 * cloud) is deliberately IGNORED rather than guessed at.
 */
const CSI_DRIVERS = Object.fromEntries(
  Object.entries(PROVIDERS)
    .filter(([, Provider]) => Provider.CSI_DRIVER)
    .map(([providerId, Provider]) => [
      Provider.CSI_DRIVER.name,
      { providerId, ...Provider.CSI_DRIVER },
    ]),
);

/**
 * Generic region keys tried after the driver-specific ones. Harmless when
 * absent; catches a driver that starts publishing the standard well-known
 * label without us noticing.
 */
const GENERIC_REGION_KEYS = [
  'topology.kubernetes.io/region',
  'failure-domain.beta.kubernetes.io/region',
  'region',
];

/**
 * Both drivers name provisioned volumes `pvc-<pv-uuid>`. Anchored + full-UUID
 * so an operator's hand-named `pvc-backups` volume can never be mistaken for a
 * CSI orphan. Kept in lockstep with scripts/sweep-hetzner.js's copy (that file
 * is plain node with no src imports by design — see its header).
 */
const CSI_VOLUME_NAME_RE = /^pvc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `pvc-` plus 16 hex characters: the PV name's UUID with its dashes dropped,
 * cut to 16. Two drivers name their volumes this way: Linode's
 * (linode-blockstorage-csi-driver, to fit Linode's 32 character label
 * limit) and Vultr's (vultr-csi, whose provisioner runs with
 * `--volume-name-uuid-length=16`).
 */
const PVC_LABEL_16_RE = /^pvc-[0-9a-f]{16}$/;

/**
 * @param {unknown} name
 * @returns {boolean} true when `name` is a CSI-provisioned volume name.
 */
export function isCsiVolumeName(name) {
  return typeof name === 'string' && (CSI_VOLUME_NAME_RE.test(name) || PVC_LABEL_16_RE.test(name));
}

/**
 * Pull the region(s) a PV is pinned to out of its nodeAffinity terms.
 *
 * @param {object} pv - A PersistentVolume object.
 * @param {string[]} driverKeys - Driver-specific topology keys, tried first.
 * @returns {string[]} Region slugs (possibly empty — nodeAffinity is optional).
 */
function regionsFromNodeAffinity(pv, driverKeys) {
  const keys = new Set([...driverKeys, ...GENERIC_REGION_KEYS]);
  const terms = pv?.spec?.nodeAffinity?.required?.nodeSelectorTerms ?? [];
  const regions = new Set();
  for (const term of terms) {
    for (const expr of term?.matchExpressions ?? []) {
      if (!keys.has(expr?.key)) continue;
      for (const value of expr?.values ?? []) {
        if (typeof value === 'string' && value) regions.add(value);
      }
    }
  }
  return [...regions];
}

/**
 * Parse a `kubectl get pv -o json` payload into provider volume identities.
 *
 * Tolerant by design: a malformed item is skipped, not thrown on. This runs on
 * the teardown path, where the only thing worse than a partial answer is an
 * exception that costs us the whole answer.
 *
 * @param {object|string} payload - Parsed JSON, or the raw stdout string.
 * @returns {{ volumes: Array<{ pvName: string, driver: string, providerId: string, volumeId: string, regions: string[], phase: string|null, reclaimPolicy: string|null }>, skippedDrivers: string[], unreadable: Array<{ pvName: string, driver: string, volumeHandle: string }> }}
 *   `skippedDrivers` lists distinct CSI drivers present in the cluster that we
 *   do NOT know how to delete against — surfaced so an unrecognised storage
 *   backend shows up in the destroy report instead of silently leaking.
 */
export function parseCsiPersistentVolumes(payload) {
  let doc = payload;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch {
      return { volumes: [], skippedDrivers: [], unreadable: [] };
    }
  }
  const items = Array.isArray(doc?.items) ? doc.items : [];
  const volumes = [];
  const skipped = new Set();
  const seen = new Set();
  const unreadable = [];

  for (const pv of items) {
    const csi = pv?.spec?.csi;
    const driver = csi?.driver;
    if (!driver || typeof driver !== 'string') continue; // non-CSI PV (hostPath, local, nfs)
    const known = CSI_DRIVERS[driver];
    if (!known) {
      skipped.add(driver);
      continue;
    }
    const handle = csi.volumeHandle;
    if (handle === undefined || handle === null || handle === '') continue;
    const volumeId = known.volumeId(String(handle));
    if (volumeId === null) {
      unreadable.push({ pvName: pv?.metadata?.name ?? '', driver, volumeHandle: String(handle) });
      continue;
    }
    if (seen.has(volumeId)) continue;
    seen.add(volumeId);
    volumes.push({
      pvName: pv?.metadata?.name ?? '',
      driver,
      providerId: known.providerId,
      volumeId,
      regions: regionsFromNodeAffinity(pv, known.regionKeys),
      phase: pv?.status?.phase ?? null,
      reclaimPolicy: pv?.spec?.persistentVolumeReclaimPolicy ?? null,
    });
  }

  return { volumes, skippedDrivers: [...skipped], unreadable };
}

/**
 * Ask a live cluster for the provider volume ids behind its PersistentVolumes.
 *
 * MUST be called while the API server is still reachable, so before
 * `pulumi destroy` deletes the servers. A failure here is not
 * fatal (the caller falls through to the degraded backstop) but it MUST be
 * reported: `ok: false` is exactly the state in which destroy is no longer
 * able to prove it cleaned up, and quietly printing "No orphaned volumes
 * found" over it is the bug this whole change exists to kill.
 *
 * @param {string} kubeconfigPath
 * @param {object} [deps] - Test seams.
 * @param {(cmd: string[], opts?: object) => unknown} [deps.runCommand]
 * @param {(path: string) => boolean} [deps.existsSync]
 * @param {number} [deps.timeoutSeconds] - kubectl --request-timeout budget.
 * @returns {{ ok: boolean, volumes: object[], volumeIds: string[], regions: string[], skippedDrivers: string[], reason: string|null }}
 */
export function captureClusterCsiVolumes(kubeconfigPath, deps = {}) {
  const { runCommand = nodeRunCommand, existsSync = nodeExistsSync, timeoutSeconds = 60 } = deps;

  const empty = { ok: false, volumes: [], volumeIds: [], regions: [], skippedDrivers: [] };

  if (!kubeconfigPath || !existsSync(kubeconfigPath)) {
    return { ...empty, reason: `no kubeconfig at ${kubeconfigPath}` };
  }

  let stdout;
  try {
    stdout = runCommand(
      [
        'kubectl',
        '--kubeconfig',
        kubeconfigPath,
        'get',
        'pv',
        '-o',
        'json',
        `--request-timeout=${timeoutSeconds}s`,
      ],
      // silent + returnOutput so a non-zero exit THROWS (runCommand's contract)
      // rather than returning a falsy value we would have to guess about.
      { silent: true, returnOutput: true },
    );
  } catch (error) {
    return { ...empty, reason: `kubectl get pv failed: ${error.message}` };
  }

  if (typeof stdout !== 'string' || stdout.trim() === '') {
    return { ...empty, reason: 'kubectl get pv returned no output' };
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    return { ...empty, reason: `kubectl get pv output was not JSON: ${error.message}` };
  }
  // A payload with no `items` array is a shape we don't understand — treat it
  // as a failed capture, NOT as "this cluster has zero PVs". The two are
  // indistinguishable from the caller's side and only one of them is safe.
  if (!Array.isArray(parsed?.items)) {
    return { ...empty, reason: 'kubectl get pv output had no items array' };
  }

  const { volumes, skippedDrivers, unreadable } = parseCsiPersistentVolumes(parsed);
  // A PV of a driver we know whose handle we cannot read is a volume this
  // cluster owns that we cannot name. Dropping it would leave the capture
  // looking complete, and destroy would then defer that volume as proven not
  // ours. Failing the capture sends destroy to its loud backstop instead.
  if (unreadable.length > 0) {
    const named = unreadable.map((u) => `${u.pvName} (${u.driver}: ${u.volumeHandle})`).join(', ');
    return { ...empty, reason: `could not read the volume id of PersistentVolume ${named}` };
  }
  const regions = new Set();
  for (const volume of volumes) for (const region of volume.regions) regions.add(region);

  return {
    ok: true,
    volumes,
    volumeIds: volumes.map((v) => v.volumeId),
    regions: [...regions],
    skippedDrivers,
    reason: null,
  };
}
