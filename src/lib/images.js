/**
 * Single source of truth for the pre-published db image: the official
 * postgres Alpine image plus pg_cron, wal-g and a baked postgresql.conf
 * (docker/postgres-walg/). Built once per version by
 * .github/workflows/publish-db-image.yml for linux/amd64 and linux/arm64, and
 * PULLED by every mode: compose and compose-ha (docker-compose.yml's
 * `image: ${DB_IMAGE}:${DB_IMAGE_TAG}`, written into the project's .env by
 * create, upgrade and every deploy bundle), k8s and k8s-ha (the chart values),
 * and local `vibecarbon up` (arm64 is for Apple Silicon machines). Nothing
 * builds a db image on a server. Bumping the tag here + the Dockerfile is the
 * whole version-bump surface; `pnpm db-image:build-local` builds an
 * unpublished tag into the local Docker image store for testing.
 */
// Publish to ghcr (GitHub Container Registry) under the hyperformant org
// (this repo is hyperformant/vibecarbon). The package must be set to PUBLIC
// so servers and developer machines pull without a secret.
//
// Tag scheme: <PostgreSQL major.minor>-walg<wal-g version>-r<N>. The first two
// parts are read from the Dockerfile's pins (guarded by
// tests/unit/deploy/walg-dockerfile-arch.test.ts). -r<N> is OUR revision: it
// must move whenever this image's own inputs change (the Dockerfile,
// db-entrypoint.sh, postgresql.conf, the pg_cron pin), because compose pulls
// with policy `missing` and k8s with IfNotPresent, so a republish under an
// unchanged tag never reaches a server that already has it. Reset to -r1
// when the PostgreSQL or wal-g version moves.
//
// The major stays on 17 on purpose. PostgreSQL's data directory format and
// wal-g's physical backups do not cross majors, so moving to 18 is a data
// migration for every live database, not a tag edit. Minors move freely.
export const DB_IMAGE = 'ghcr.io/hyperformant/postgres';
export const DB_IMAGE_TAG = '17.12-walg3.0.9-r1';

// sha256 fingerprint of docker/postgres-walg's inputs (every file there but
// README.md; see tests/unit/deploy/db-image-fingerprint.test.ts for the exact
// hashing). Changing any input fails that test until you bump the -r revision
// in DB_IMAGE_TAG above AND paste the new hash here: a deliberate two-line edit.
export const DB_IMAGE_INPUTS_SHA256 =
  '42a35831bed489ff75dd3f3049882c307de731f7d8e70247dc67e9bfabd43219';

/** @returns {string} e.g. "ghcr.io/hyperformant/postgres:17.12-walg3.0.9-r1" */
export function dbImageRef() {
  return `${DB_IMAGE}:${DB_IMAGE_TAG}`;
}

// The dev channel: .github/workflows/publish-db-image-dev.yml publishes every
// branch build of docker/postgres-walg here, as `${DB_IMAGE_TAG}-<sha12>`
// (see DEV_DB_IMAGE_SHA_LENGTH), and cleanup-db-image-dev.yml prunes it after
// 14 days. Nothing selects it by default: only VIBECARBON_DB_IMAGE does.
export const DEV_DB_IMAGE = 'ghcr.io/hyperformant/postgres-dev';
export const DEV_DB_IMAGE_SHA_LENGTH = 12;

/** The env var that swaps the db image for a full `repo:tag` ref (testing only). */
export const DB_IMAGE_OVERRIDE_ENV = 'VIBECARBON_DB_IMAGE';

// Where the "using dev db image" warning goes. Plain stderr by default so this
// module stays dependency-free (scripts/mirror-matrix.mjs imports it in CI
// with no node_modules); cli.js routes it through the clack logger.
/** @type {(msg: string) => void} */
let warningSink = (msg) => process.stderr.write(`warning: ${msg}\n`);
const warnedOverrides = new Set();

/** @param {(msg: string) => void} sink */
export function setDbImageWarningSink(sink) {
  warningSink = sink;
}

/** @param {string} msg */
function warnOnce(msg) {
  if (warnedOverrides.has(msg)) return;
  warnedOverrides.add(msg);
  warningSink(msg);
}

/**
 * What is wrong with VIBECARBON_DB_IMAGE, as one line, or null when it is
 * unset or a usable `repo:tag`. cli.js checks this before any command runs, so
 * a typo stops the CLI with this line instead of a stack mid-deploy.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function dbImageOverrideProblem(env = process.env) {
  const raw = (env[DB_IMAGE_OVERRIDE_ENV] ?? '').trim();
  if (!raw) return null;
  return splitImageRef(raw)
    ? null
    : `${DB_IMAGE_OVERRIDE_ENV} must be a full image ref like ${DEV_DB_IMAGE}:<tag>, got "${raw}"`;
}

/**
 * Split on the last colon AFTER the last slash, so a registry port
 * (localhost:5000/x:tag) stays in the repository. A digest ref has no tag for
 * DB_IMAGE_TAG to carry, so it is refused rather than mangled.
 *
 * @param {string} raw
 * @returns {{ image: string, tag: string } | null}
 */
function splitImageRef(raw) {
  if (raw.includes('@') || /\s/.test(raw)) return null;
  const colon = raw.lastIndexOf(':');
  if (colon <= raw.lastIndexOf('/')) return null;
  const image = raw.slice(0, colon);
  const tag = raw.slice(colon + 1);
  return image && tag ? { image, tag } : null;
}

/**
 * THE db image every mode runs: create, upgrade and every deploy bundle write
 * it into .env, k8s renders it into the chart values, and local `up` hands it
 * to compose on every start (so a stale .env value never decides). Default is
 * the pinned release (DB_IMAGE:DB_IMAGE_TAG). VIBECARBON_DB_IMAGE (a full
 * `repo:tag`, e.g. a dev channel build) replaces it, and while it is set the
 * resolver warns, once per process, that this is not a production image.
 * Unset the variable and the next up, upgrade or deploy is back on the
 * release pin.
 *
 * @param {{ env?: Record<string, string | undefined>, warn?: (msg: string) => void }} [opts]
 * @returns {{ image: string, tag: string, ref: string, override: boolean }}
 */
export function resolveDbImage({ env = process.env, warn = warnOnce } = {}) {
  const raw = (env[DB_IMAGE_OVERRIDE_ENV] ?? '').trim();
  if (!raw) return { image: DB_IMAGE, tag: DB_IMAGE_TAG, ref: dbImageRef(), override: false };
  const split = splitImageRef(raw);
  if (!split) throw new Error(/** @type {string} */ (dbImageOverrideProblem(env)));
  warn(`using dev db image ${raw}; not for production`);
  return { ...split, ref: raw, override: true };
}

/**
 * The environment for every LOCAL `docker compose` run (up, down, reset, the
 * `compose ps` probes): `base` plus the db image this CLI resolves, ALWAYS.
 * The compose file requires DB_IMAGE/DB_IMAGE_TAG (`:?`), and compose ranks
 * the environment above .env for interpolation, so the CLI decides locally
 * just as the deploy bundle does on a server: a project .env that lacks the
 * pair (the carbon/ source tree's dev-init writes none) still works, and a
 * dev-channel ref a past `create` wrote while VIBECARBON_DB_IMAGE was set is
 * never run silently once the variable is gone. While it is set,
 * resolveDbImage warns.
 *
 * @param {Record<string, string | undefined>} [base]
 * @returns {Record<string, string | undefined>}
 */
export function localComposeEnv(base = process.env) {
  const { image, tag } = resolveDbImage({ env: base });
  return { ...base, DB_IMAGE: image, DB_IMAGE_TAG: tag };
}

// The node runtime base every app image builds FROM (docker/node-runtime/):
// Alpine + the node binary + libstdc++ + the `hono` user. Built once per
// revision for linux/amd64 and linux/arm64 by
// .github/workflows/publish-node-runtime-image.yml. carbon/Dockerfile's
// `ARG RUNTIME_IMAGE=` default is this exact string
// (tests/unit/deploy/image-digest-census.test.ts), so a deploy can pre-pull
// the base on a server and ship only the app's own layers. The package must
// be PUBLIC so servers and developer machines pull it without a secret.
//
// Tag scheme, the db image's: <node major>-alpine<alpine minor>-r<N>. The
// first two parts are the Dockerfile's pins
// (tests/unit/lib/node-version-pins.test.ts). -r<N> is OUR revision: it must
// move whenever docker/node-runtime changes, since a machine that already
// holds a tag never sees a republish under it.
//
// Pre-publish this is the tag alone. Once the tag is published and public,
// append its index digest (`@sha256:...`) here and in carbon/Dockerfile:
// release.yml refuses to release until both carry it and it matches what the
// tag resolves to (docker/node-runtime/README.md, "After the first publish").
//
// `pnpm node:sync` rewrites the major (resetting to -r1, digest dropped) when
// .nvmrc moves. `pnpm node-runtime:build-local` builds an unpublished tag into
// the local Docker image store for testing.
// biome-ignore format: publish-node-runtime-image.yml and scripts/sync-node-version.js read this declaration as one line
export const NODE_RUNTIME_IMAGE = 'ghcr.io/hyperformant/node-runtime:24-alpine3.24-r4@sha256:6c978b9ad81f07c6600dd65245b27a96c063486fed798f68c48bc526d954b933';

// sha256 fingerprint of docker/node-runtime's inputs (every file there but
// README.md; tests/unit/deploy/node-runtime-image-fingerprint.test.ts has the
// hashing). It is committed as a pair with the tag above: changing an input
// fails that test until the hash AND the -r revision move together (and the
// carbon/Dockerfile copy with them).
export const NODE_RUNTIME_INPUTS_SHA256 =
  'e1cbf36d9940e043bb9cb3313c039e22326ed0448faca81148ea1a0c29c64375';

// Single source of truth for the pre-published carbon-autoscaler image
// (src/autoscaler/). Built once per version by
// .github/workflows/publish-images.yml; pulled (never
// built) by k8s deploys. Bumping the tag here + docker/carbon-autoscaler/
// Dockerfile is the whole version-bump surface. Publish to ghcr (GitHub
// Container Registry) under the hyperformant org (this repo is
// hyperformant/vibecarbon). The package must be PUBLIC so k3s nodes pull
// without a secret.
export const CARBON_AUTOSCALER_IMAGE = 'ghcr.io/hyperformant/carbon-autoscaler';
// The tag MUST move whenever the image contents change — including when only
// the config changes. publish-images.yml pushes to whatever
// tag this constant names, and every previous tag is already published and
// already running in a live cluster; reusing one would leave two clusters both
// reporting the same version with different bits and no way to tell them apart.
//   0.1.2 — rebased onto node:24-alpine (was node:22-alpine).
//   0.1.3 — adds the OCI metadata LABEL block (ghcr package-page description).
//           Metadata only: every layer is byte-identical to 0.1.2, but a LABEL
//           lives in the image config, so the config digest — and therefore the
//           manifest digest — moves. `crictl images` would show two different
//           digests under one tag if this stayed at 0.1.2, which is exactly the
//           ambiguity the rule above exists to prevent.
//   0.1.4 — speaks cluster-autoscaler 1.37's externalgrpc contract (nodeBytes).
//   0.1.5 — Linode createServer joins a VPC with a legacy config interface and
//           the cluster firewall; listNetworks items carry `name`.
//   0.1.6 — Vultr createServer joins the cluster VPC (attach_vpc) and sets the hostname.
//   0.1.7: Scaleway createServer attaches the cluster's Private Network before power-on
//          and cleans up after a failed attach, and deleteServer keeps attached PVC
//          volumes. Its pod now gets SCALEWAY_DEFAULT_PROJECT_ID from the
//          carbon-autoscaler-config Secret. On every provider, a create whose
//          firewall lookup fails is refused, never made without the firewall.
//   0.1.8: health over HTTP on 127.0.0.1:8087 (/healthz, /readyz) for the kubelet's
//          httpGet probes. healthcheck.js, the gRPC Health service and the image's
//          HEALTHCHECK are gone: a probe no longer boots a Node process. The
//          Deployment's probes need this image; 0.1.7 does not serve the port.
export const CARBON_AUTOSCALER_TAG = '0.1.8';

/** @returns {string} e.g. "ghcr.io/hyperformant/carbon-autoscaler:0.1.8" */
export function carbonAutoscalerImageRef() {
  return `${CARBON_AUTOSCALER_IMAGE}:${CARBON_AUTOSCALER_TAG}`;
}

// Single source of truth for the UPSTREAM cluster-autoscaler image — the
// other container in the same pod as the carbon-autoscaler sidecar above.
// We deploy it from a mirror in our own ghcr org, not from registry.k8s.io.
//
// WHY THE MIRROR — incident 2026-07-31, e3 k8s e2e. The cluster-autoscaler
// rollout wait burned its full 300s budget. Kubelet events on the
// control-plane node were unambiguous:
//
//   Failed to pull image
//   "registry.k8s.io/autoscaling/cluster-autoscaler:v1.32.7": ... failed to
//   resolve reference ... unexpected status from HEAD request to
//   https://europe-west3-docker.pkg.dev/v2/k8s-artifacts-prod/images/
//   autoscaling/cluster-autoscaler/manifests/v1.32.7: 403 Forbidden
//
// Three pull attempts, three 403s, then BackOff x20 over 5m11s. Meanwhile the
// carbon-autoscaler sidecar — same pod, same node, same containerd — pulled
// from ghcr.io in 4.6s and ran fine.
//
// registry.k8s.io is not a registry, it is a REDIRECTOR: it routes each
// client to a cloud-hosted backend (AWS ECR / GCP Artifact Registry / Azure)
// based on the client's IP. Its GCP backend intermittently 403s datacenter IP
// ranges, Hetzner's among them. Nothing on our side is misconfigured and
// nothing on our side can fix it — retries hit the same backend. The blind
// CA-rollout timeout of 2026-07-27 (before the pod-level `describe` landed in
// applyK3sManifests' failure diagnostics) is most likely the same failure
// wearing a different hat.
//
// ghcr.io was ALREADY a hard dependency of this exact pod, so mirroring costs
// no new trust and removes a third-party redirector from the deploy's
// critical path: one registry instead of two.
//
// The mirror is a digest-preserving MANIFEST COPY (`docker buildx imagetools
// create` in .github/workflows/publish-images.yml), never a
// rebuild — same bits, same tag, different host. The tag must stay
// byte-identical to upstream's so a version string means exactly one thing
// everywhere. Bumping CA therefore means: bump CLUSTER_AUTOSCALER_TAG, let
// the mirror workflow run, THEN deploy. Its minor must equal the cluster's
// (K3S_VERSION below): upstream only tests that pairing.
//
// Like every other package in the org, ghcr.io/hyperformant/cluster-autoscaler
// must be set PUBLIC — k3s nodes pull it anonymously, with no imagePullSecret.
export const CLUSTER_AUTOSCALER_UPSTREAM_IMAGE = 'registry.k8s.io/autoscaling/cluster-autoscaler';
export const CLUSTER_AUTOSCALER_IMAGE = 'ghcr.io/hyperformant/cluster-autoscaler';
// Version pin shared by BOTH refs above — deliberately one constant, so the
// mirror can never end up copying one version under another version's tag.
export const CLUSTER_AUTOSCALER_TAG = 'v1.37.0';
// Upstream's linux/amd64 manifest digest for that tag. The mirror copies
// exactly this manifest, so the digest is identical on both hosts and the
// deployed ref pins it (see MirroredImage.digest below).
export const CLUSTER_AUTOSCALER_DIGEST =
  'sha256:c239e40cc745d9e0f1ba7c2272eaab44ca4586cd053f13ba8c8a4a6b27b18294';

/** @type {MirroredImage} */
export const CLUSTER_AUTOSCALER_MIRROR = {
  repo: 'autoscaling/cluster-autoscaler',
  tag: CLUSTER_AUTOSCALER_TAG,
  digest: CLUSTER_AUTOSCALER_DIGEST,
};

/** @returns {string} the ref k8s deploys — e.g. "ghcr.io/hyperformant/cluster-autoscaler:v1.37.0@sha256:…" */
export function clusterAutoscalerImageRef() {
  return currentImageSet().kubernetes.clusterAutoscaler;
}

/** @returns {string} the ref the mirror workflow COPIES FROM — never deployed directly */
export function clusterAutoscalerUpstreamRef() {
  return `${CLUSTER_AUTOSCALER_UPSTREAM_IMAGE}:${CLUSTER_AUTOSCALER_TAG}`;
}

// ---------------------------------------------------------------------------
// The registry.k8s.io mirror set
// ---------------------------------------------------------------------------
//
// Everything below generalizes the cluster-autoscaler mirror above to EVERY
// registry.k8s.io image that can reach a customer cluster. Same root cause,
// hit twice:
//
//   2026-07-31 (e3)      `autoscaling/cluster-autoscaler:v1.32.7` — 403, three
//                        pulls, BackOff x20, CA rollout wait blew its 300s
//                        budget and failed the deploy. Fixed by the mirror.
//   2026-08-05 (k8s-ha)  `sig-storage/csi-node-driver-registrar:v2.11.1` +
//                        `sig-storage/livenessprobe:v2.13.1` — 403 on ONE node
//                        of three. That node's hcloud-csi node plugin never
//                        registered, so its CSINode object never got a
//                        topology key; the db PVC then failed to provision
//                        ("no topology key found on CSINode"), `helm upgrade
//                        --wait` sat until timeout, and the deploy died. The
//                        two sibling nodes pulled the identical images fine.
//
// That second incident is the important one, because it shows the blast radius
// is not "one pod retries a bit". registry.k8s.io routes by CLIENT IP, so the
// 403 is per-node roulette: a three-node cluster can lose storage entirely
// because one node lost the coin flip. Mirroring removes the redirector from
// the deploy path — ghcr.io is already a hard dependency of every cluster we
// build (the app image, the db image, the autoscaler), so this costs no new
// trust and leaves ONE registry on the critical path instead of two.
//
// HOW THE MIRROR WORKS — .github/workflows/publish-images.yml
// runs one matrix leg per entry below, each a digest-preserving `docker buildx
// imagetools create` manifest copy of upstream's linux/amd64 child. Never a
// rebuild: same layers, same config, same tag, different host. The matrix is
// generated by scripts/mirror-matrix.mjs, which imports THIS list — there is no
// second place to edit.
//
// OPERATOR CONTRACT — a newly mirrored package is created PRIVATE, and k3s nodes
// pull anonymously with no imagePullSecret. Every name in
// `mirroredPackageNames()` must be flipped PUBLIC by hand in the org's
// package settings (there is no REST API for container package visibility)
// BEFORE any deploy consumes it. Same proven sequence as #222: publish, flip,
// verify an unauthenticated pull, then merge the code that switches over.

/** ghcr org every mirror lands in. Flat: no nested paths (ghcr has no such thing). */
export const K8S_MIRROR_ORG = 'ghcr.io/hyperformant';
/** The redirector we are mirroring AWAY from. */
export const K8S_UPSTREAM_REGISTRY = 'registry.k8s.io';

/**
 * @typedef {{repo: string, tag: string, digest: string, upstream?: string, index?: string, manifestRef?: string}} MirroredImage
 * `upstream` is the registry the mirror job copies FROM, defaulting to
 * `K8S_UPSTREAM_REGISTRY` (every entry that predates the Docker Hub mirrors
 * leaves it out); Docker Hub entries set `DOCKERHUB_UPSTREAM_REGISTRY`.
 * `repo` is the path under that registry (e.g. `sig-storage/livenessprobe`,
 * `library/traefik`);
 * `tag` is upstream's tag, reused verbatim on the mirror so a version string
 * means exactly one thing on both hosts. `digest` is upstream's linux/amd64
 * manifest digest for that tag: the mirror job copies exactly that manifest
 * (and fails if upstream's tag no longer resolves to it), so it is the same
 * digest on ghcr, and every deployed ref pins it (`name:tag@digest`). Read it
 * off upstream before mirroring:
 *   docker buildx imagetools inspect --raw <upstream>/<repo>:<tag> \
 *     | jq -r '.manifests[] | select(.platform.os=="linux" and .platform.architecture=="amd64") | .digest'
 *
 * `index` (optional) is the upstream multi-arch INDEX digest the pinned child
 * belongs to. When set, the mirror job reads the amd64 child from
 * `<upstream>/<repo>@<index>` instead of the tag, so an upstream re-push of
 * the tag (Docker Hub tags move) cannot fail or change a leg. Every Docker Hub
 * entry with a multi-arch index sets it; a single-manifest image has none, and
 * its `digest` is that manifest.
 *
 * `manifestRef` (optional, CSI and CCM entries) is the ref exactly as the
 * upstream install manifest spells it when that differs from `upstreamRef`
 * (Docker Hub manifests write `vultr/vultr-csi:v0.19.1`, with no registry),
 * because the install rewrite matches the `image:` value verbatim.
 */

/**
 * CSI driver releases cloud-init installs. Every sidecar tag in
 * `CSI_SIDECAR_MIRRORS` was hand-derived from the manifest at these versions,
 * so bumping one WITHOUT re-deriving the tags would re-pin stale sidecars over
 * a newer driver — or silently no-op if a container was renamed. A unit guard
 * (tests/unit/deploy/k8s-image-mirrors.test.ts) reads the versions back out of
 * the cloud-init scripts and fails on any mismatch.
 *
 * Sources (fetched 2026-11-05):
 *   hetznercloud/csi-driver v2.24.1  deploy/kubernetes/hcloud-csi.yml
 *   digitalocean/csi-digitalocean v4.19.0  .../releases/csi-digitalocean-v4.19.0/driver.yaml
 * Fetched 2026-11-07:
 *   linode/linode-blockstorage-csi-driver v1.1.5  linode-blockstorage-csi-driver-v1.1.5.yaml
 *   (a release asset, applied by linode-master-init.sh)
 * Fetched 2026-11-26:
 *   vultr/vultr-csi v0.19.1  docs/releases/v0.19.1.yml
 *   (a file in the repo at the tag, not a release asset; applied by
 *   vultr-master-init.sh)
 * Rendered 2026-11-26:
 *   scaleway/scaleway-csi v0.3.6  Helm chart scaleway-csi 0.2.2
 *   (the driver ships no release manifest; the chart's render is committed
 *   as carbon/cloud-init/k3s/_scaleway-csi.yaml, whose header holds the
 *   command, and scaleway-master-init.sh carries it in its user data)
 */
export const HETZNER_CSI_VERSION = 'v2.24.1';
export const DO_CSI_VERSION = 'v4.19.0';
export const LINODE_CSI_VERSION = 'v1.1.5';
export const VULTR_CSI_VERSION = 'v0.19.1';
export const SCALEWAY_CSI_VERSION = 'v0.3.6';

/** Docker Hub, the other registry the mirror set copies from. */
export const DOCKERHUB_UPSTREAM_REGISTRY = 'docker.io';

/**
 * The driver and cloud-controller-manager containers of the CSI and CCM
 * installs, all on Docker Hub, which rate-limits anonymous pulls per source
 * IP: a fresh server often inherits an address that spent its quota. Mirrored
 * to ghcr like the sidecars, by the same matrix. Each digest is upstream's
 * linux/amd64 manifest and, where upstream has one, its index (read
 * 2026-12-02); DO's two images and Linode's are single manifests.
 *
 * These are mirrored on evidence now: the Vultr standby's driver pulled
 * straight from Docker Hub on every fresh node.
 */
/** @type {MirroredImage} */
const VULTR_CSI_DRIVER = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'vultr/vultr-csi',
  tag: 'v0.19.1',
  digest: 'sha256:2233e793bd1a20aeb07dcf79e77770ab9138009d83c47879425aad7121df3794',
  index: 'sha256:e90b94f6eed60ec66cbe4530691c09ee896be7cf40511efa76cb2764ae85bab7',
  manifestRef: 'vultr/vultr-csi:v0.19.1',
};
/** @type {MirroredImage} */
const HETZNER_CSI_DRIVER = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'hetznercloud/hcloud-csi-driver',
  tag: 'v2.24.1',
  digest: 'sha256:eff8063c44cbf8a7a3095f4093a6570db61f61382ec94b3a4b37e685f1c62a12',
  index: 'sha256:cc6f83a2b00f74656f23fdc25a67118b58a133184d30817a9528765b49eaca3e',
};
/** @type {MirroredImage} */
const HETZNER_CCM_IMAGE = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'hetznercloud/hcloud-cloud-controller-manager',
  tag: 'v1.39.2',
  digest: 'sha256:943eeb91021fd059cbd75aaf0e6c53455f365ed7d2f3289d52f47d73f660d067',
  index: 'sha256:74a757d1fa70acf06be1b84b6d5ebd73290b35d8ae2ac44f1c667565a54eca8b',
};
/** @type {MirroredImage} */
const DO_CSI_DRIVER = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'digitalocean/do-csi-plugin',
  tag: 'v4.19.0',
  digest: 'sha256:32176ee3f34b87dd35ea66517c6bd121068e5c9b637b395f907bc385dc033bcd',
  manifestRef: 'digitalocean/do-csi-plugin:v4.19.0',
};
/** @type {MirroredImage} */
const DO_CCM_IMAGE = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'digitalocean/digitalocean-cloud-controller-manager',
  tag: 'v0.1.72',
  digest: 'sha256:69f1435411ad2146e5a518e67719727787eee096fc428fd6e300b2455024b810',
  manifestRef: 'digitalocean/digitalocean-cloud-controller-manager:v0.1.72',
};
/** @type {MirroredImage} */
const LINODE_CSI_DRIVER = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'linode/linode-blockstorage-csi-driver',
  tag: 'v1.1.5',
  digest: 'sha256:6866908e664800493523bca3dd671b0e6d4ed1368a8bdecda2bb42e11e9b8862',
  manifestRef: 'linode/linode-blockstorage-csi-driver:v1.1.5',
};
/** @type {MirroredImage} */
const SCALEWAY_CSI_DRIVER = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'scaleway/scaleway-csi',
  tag: 'v0.3.6',
  digest: 'sha256:54f4a10cebf5a317864a18efbaf7a4c6877dd4c4d998adafdc6b2f852df2ef5a',
  index: 'sha256:a589631176642bbb7c5c5e7ac02a261bf3281815b0bccf3cf7584d5d728c58c4',
  manifestRef: 'scaleway/scaleway-csi:v0.3.6',
};

/**
 * Per-provider map of the CSI workloads cloud-init applies from upstream YAML,
 * and the registry.k8s.io sidecar containers inside them.
 *
 * WHY THIS SHAPE: we do not own these manifests. cloud-init downloads upstream's
 * YAML from a pinned URL and applies it, with no kustomize overlay of ours.
 * Two seams read this map, both by (workload, container): cloud-init rewrites
 * each upstream ref to its mirror before the apply (csiInstallImageRewrites,
 * rendered into _csi-image-mirror.sh), so the pods start on the mirrors; and
 * the deploy's `kubectl set image` (csiSidecarSetImagePlan) sets the same refs
 * by container name, which changes nothing on such a cluster and repairs one
 * built before the rewrite existed.
 *
 * The sidecars (registry.k8s.io) and the driver containers (Docker Hub, which
 * rate-limits anonymous pulls) are listed, and Hetzner's and DO's cloud
 * controller managers, whose own manifests (`manifest: 'ccm'`) are installed
 * through the same rewrite with their own list (csiInstallImageRewrites).
 * DO's floating `alpine:3` init container is re-pinned onto our alpine mirror
 * by digest (CSI_UPSTREAM_IMAGE_PINS below).
 *
 * @type {Record<string, Array<{workload: string, manifest?: 'csi' | 'ccm', containers: Record<string, MirroredImage>}>>}
 */
export const CSI_SIDECAR_MIRRORS = {
  // hetznercloud/csi-driver v2.24.1 — everything lands in kube-system. Workload
  // names, kinds and container names have stayed the same since v2.9.0, so the
  // `kubectl set image` seam below survives a bump unchanged; only the sidecar
  // TAGS move.
  hetzner: [
    {
      // The cloud controller manager, its own install manifest (ccm.yaml).
      workload: 'deployment/hcloud-cloud-controller-manager',
      manifest: 'ccm',
      containers: { 'hcloud-cloud-controller-manager': HETZNER_CCM_IMAGE },
    },
    {
      // The workload from the 2026-08-05 incident: no node plugin, no CSINode
      // topology key, no PVCs anywhere on that node.
      workload: 'daemonset/hcloud-csi-node',
      containers: {
        'hcloud-csi-driver': HETZNER_CSI_DRIVER,
        'csi-node-driver-registrar': {
          repo: 'sig-storage/csi-node-driver-registrar',
          tag: 'v2.18.0',
          digest: 'sha256:692a30d9f27d32a25ea2784d01251b73e189e9d1156dd43c58f87ad2b70ec1e6',
        },
        'liveness-probe': {
          repo: 'sig-storage/livenessprobe',
          tag: 'v2.20.0',
          digest: 'sha256:c3dc967a4d8b18655e14bab5553017f850fda96221b8b0d2abfd9f6213c30f35',
        },
      },
    },
    {
      workload: 'deployment/hcloud-csi-controller',
      containers: {
        'hcloud-csi-driver': HETZNER_CSI_DRIVER,
        'csi-attacher': {
          repo: 'sig-storage/csi-attacher',
          tag: 'v4.13.0',
          digest: 'sha256:3998c70f02511068e879b2222d7d4943db86fe044dd311f7bbb90812f778ad82',
        },
        'csi-resizer': {
          repo: 'sig-storage/csi-resizer',
          tag: 'v2.2.1',
          digest: 'sha256:da560f720351d2c5ed1d3f85ad5a03d3935967a0586810eb2c1ea4d3109493fa',
        },
        'csi-provisioner': {
          repo: 'sig-storage/csi-provisioner',
          tag: 'v6.3.0',
          digest: 'sha256:54de28a6565647405647b34d092eefb4a51c7be14f29bdafc721773a5ec0600c',
        },
        'liveness-probe': {
          repo: 'sig-storage/livenessprobe',
          tag: 'v2.20.0',
          digest: 'sha256:c3dc967a4d8b18655e14bab5553017f850fda96221b8b0d2abfd9f6213c30f35',
        },
      },
    },
  ],
  // digitalocean/csi-digitalocean v4.19.0 — the same sig-storage sidecars, plus
  // a snapshotter Hetzner does not ship. The two drivers release separately and
  // their tags often differ, which is why the mirror set is keyed by
  // (repo, tag) and not by name.
  digitalocean: [
    {
      // The cloud controller manager, its own install manifest.
      workload: 'deployment/digitalocean-cloud-controller-manager',
      manifest: 'ccm',
      containers: { 'digitalocean-cloud-controller-manager': DO_CCM_IMAGE },
    },
    {
      workload: 'statefulset/csi-do-controller',
      containers: {
        'csi-do-plugin': DO_CSI_DRIVER,
        'csi-provisioner': {
          repo: 'sig-storage/csi-provisioner',
          tag: 'v6.3.0',
          digest: 'sha256:54de28a6565647405647b34d092eefb4a51c7be14f29bdafc721773a5ec0600c',
        },
        'csi-attacher': {
          repo: 'sig-storage/csi-attacher',
          tag: 'v4.13.0',
          digest: 'sha256:3998c70f02511068e879b2222d7d4943db86fe044dd311f7bbb90812f778ad82',
        },
        'csi-snapshotter': {
          repo: 'sig-storage/csi-snapshotter',
          tag: 'v8.6.0',
          digest: 'sha256:87a9712e10c3a70b9070ada79611aff48174ce2f4b60f447503481d1d467be70',
        },
        'csi-resizer': {
          repo: 'sig-storage/csi-resizer',
          tag: 'v2.2.1',
          digest: 'sha256:da560f720351d2c5ed1d3f85ad5a03d3935967a0586810eb2c1ea4d3109493fa',
        },
      },
    },
    {
      workload: 'daemonset/csi-do-node',
      containers: {
        'csi-do-plugin': DO_CSI_DRIVER,
        'csi-node-driver-registrar': {
          repo: 'sig-storage/csi-node-driver-registrar',
          tag: 'v2.18.0',
          digest: 'sha256:692a30d9f27d32a25ea2784d01251b73e189e9d1156dd43c58f87ad2b70ec1e6',
        },
      },
    },
  ],
  // linode/linode-blockstorage-csi-driver v1.1.5 — three sidecars on the
  // controller StatefulSet (no snapshotter, no livenessprobe) and the registrar
  // on the node DaemonSet. Its tags run behind Hetzner's and DO's, so these are
  // their own (repo, tag) packages, not shared ones. The driver container
  // (docker.io/linode/linode-blockstorage-csi-driver) is not mirrored, as with
  // the other two.
  linode: [
    {
      workload: 'statefulset/csi-linode-controller',
      containers: {
        'csi-linode-plugin': LINODE_CSI_DRIVER,
        'csi-provisioner': {
          repo: 'sig-storage/csi-provisioner',
          tag: 'v6.2.0',
          digest: 'sha256:da2f5c41881009b963c121d3605c68ad9127490f2c209a849b4eb26074b0038b',
        },
        'csi-attacher': {
          repo: 'sig-storage/csi-attacher',
          tag: 'v4.11.0',
          digest: 'sha256:4f6b1289ffe62dbe3d2317dd938cd9dd3fb0a7c0088d505cde4effa1e0771dc2',
        },
        'csi-resizer': {
          repo: 'sig-storage/csi-resizer',
          tag: 'v2.1.0',
          digest: 'sha256:69e7bf7d929e5d98a5a74e753b45220e6e7b04f35163e48e8a5958bf1d819b4c',
        },
      },
    },
    {
      workload: 'daemonset/csi-linode-node',
      containers: {
        'csi-linode-plugin': LINODE_CSI_DRIVER,
        'csi-node-driver-registrar': {
          repo: 'sig-storage/csi-node-driver-registrar',
          tag: 'v2.16.0',
          digest: 'sha256:aeecba5b171b50558bab359fdb8e28b9da185f666cef35cd87ac9784e51956c5',
        },
      },
    },
  ],
  // vultr/vultr-csi v0.19.1: four sidecars on the controller StatefulSet (a
  // snapshotter, no livenessprobe) and the registrar on the node DaemonSet,
  // named `driver-registrar` there. Its tags run well behind the other
  // drivers', so each is a new tag of an existing package. The driver
  // container (docker.io/vultr/vultr-csi) is not mirrored, as with the others.
  vultr: [
    {
      workload: 'statefulset/csi-vultr-controller',
      containers: {
        'csi-vultr-plugin': VULTR_CSI_DRIVER,
        'csi-provisioner': {
          repo: 'sig-storage/csi-provisioner',
          tag: 'v3.4.0',
          digest: 'sha256:7f0d080e35ac455c52956e451b8d230c1eca1a8e0d943fdb657df4e093d03d0f',
        },
        'csi-attacher': {
          repo: 'sig-storage/csi-attacher',
          tag: 'v4.1.0',
          digest: 'sha256:b98eb657dfc0ff4ccf3d69a8d68a752b71f25cf04a7277cd272f5dedea6f72c8',
        },
        'csi-resizer': {
          repo: 'sig-storage/csi-resizer',
          tag: 'v1.7.0',
          digest: 'sha256:b00685aa6512da6488e824a11fbb40e1689cf0803dde02e7b5eaad1d95597d90',
        },
        'csi-snapshotter': {
          repo: 'sig-storage/csi-snapshotter',
          tag: 'v8.4.0',
          digest: 'sha256:d72c79ae3db2e77480833daea1a50638b319b6d14564f9e425ffa74595139a19',
        },
      },
    },
    {
      workload: 'daemonset/csi-vultr-node',
      containers: {
        'csi-vultr-plugin': VULTR_CSI_DRIVER,
        'driver-registrar': {
          repo: 'sig-storage/csi-node-driver-registrar',
          tag: 'v2.7.0',
          digest: 'sha256:8e89f0ddbd0f8586b3803ca1084e5b2cb562f874dd990adff26f19ca0265e932',
        },
      },
    },
  ],
  // scaleway/scaleway-csi v0.3.6, rendered from its chart with the sidecar
  // tags set to Hetzner's (the render's header): the chart's own defaults
  // are older tags, and these are already published mirrors, so Scaleway
  // adds no package and no tag. The driver container
  // (docker.io/scaleway/scaleway-csi) is not mirrored, as with the others.
  scaleway: [
    {
      workload: 'daemonset/scaleway-csi-node',
      containers: {
        'scaleway-csi-plugin': SCALEWAY_CSI_DRIVER,
        'csi-node-driver-registrar': {
          repo: 'sig-storage/csi-node-driver-registrar',
          tag: 'v2.18.0',
          digest: 'sha256:692a30d9f27d32a25ea2784d01251b73e189e9d1156dd43c58f87ad2b70ec1e6',
        },
        'liveness-probe': {
          repo: 'sig-storage/livenessprobe',
          tag: 'v2.20.0',
          digest: 'sha256:c3dc967a4d8b18655e14bab5553017f850fda96221b8b0d2abfd9f6213c30f35',
        },
      },
    },
    {
      workload: 'deployment/scaleway-csi-controller',
      containers: {
        'scaleway-csi-plugin': SCALEWAY_CSI_DRIVER,
        'csi-provisioner': {
          repo: 'sig-storage/csi-provisioner',
          tag: 'v6.3.0',
          digest: 'sha256:54de28a6565647405647b34d092eefb4a51c7be14f29bdafc721773a5ec0600c',
        },
        'csi-attacher': {
          repo: 'sig-storage/csi-attacher',
          tag: 'v4.13.0',
          digest: 'sha256:3998c70f02511068e879b2222d7d4943db86fe044dd311f7bbb90812f778ad82',
        },
        'csi-resizer': {
          repo: 'sig-storage/csi-resizer',
          tag: 'v2.2.1',
          digest: 'sha256:da560f720351d2c5ed1d3f85ad5a03d3935967a0586810eb2c1ea4d3109493fa',
        },
        'liveness-probe': {
          repo: 'sig-storage/livenessprobe',
          tag: 'v2.20.0',
          digest: 'sha256:c3dc967a4d8b18655e14bab5553017f850fda96221b8b0d2abfd9f6213c30f35',
        },
      },
    },
  ],
};

/**
 * The `pause` image, used as a do-nothing placeholder container in two places:
 * the local kustomize overlay's stand-in for the app, and the e2e
 * scale-trigger Deployment (whose whole job is to force the autoscaler to add
 * a node — so it pulls on a brand-new worker, which is precisely where the
 * registry.k8s.io roulette is played). Flagged for mirroring in #222's body.
 * @type {MirroredImage}
 */
export const PAUSE_IMAGE = {
  repo: 'pause',
  tag: '3.10.2',
  digest: 'sha256:412c4a7219cb8a299a37337f3d87810c5340095322e15594a1637785adad0f17',
  index: 'sha256:f548e0e8e3dc1896ca956272154dde3314e8cc4fde0a57577ee9fa1c63f5baf4',
};

// ---------------------------------------------------------------------------
// The Docker Hub mirror set (cold-deploy-speed plan, Task 7)
// ---------------------------------------------------------------------------
//
// Docker Hub rate-limits ANONYMOUS pulls per source IP, and a fresh cloud
// server often inherits an IP that has already spent its quota. A throttled
// pull costs minutes or fails the deploy (a cloud-init pre-pull was reverted
// over exactly this, 7babb8e). So every Docker Hub image on the core deploy
// path is mirrored into ghcr by the same matrix as the registry.k8s.io set,
// and consumers pull `ghcr.io/hyperformant/<basename>:<tag>@<amd64 digest>`.
//
// `digest` is upstream's linux/amd64 CHILD manifest, not the multi-arch index
// Docker Hub refs used to pin (deploy is amd64-only, src/lib/deploy/platform.js;
// the mirror job copies only that child). Read it with the one-liner on the
// MirroredImage typedef.
//
// BUMPING ONE: Dependabot cannot see these (the refs point at our mirror, and
// the mirror tag's digest is the index the job mints, not this child digest).
// The images in the version set (CHANNEL_IMAGES below) need no bump for a
// patch: version-channel.yml moves those. A new minor or major of one is an
// edit here and a CLI release, since an installed CLI takes channel versions
// only on the minor it bundles. For the rest, edit {tag, digest, index} here,
// merge, and publish-images mirrors the new tag. The weekly
// `mirror-upstream-drift` job lists newer upstream tags.
//
// Not here, deliberately: the add-ons (n8n, Metabase, Redis, observability)
// and their alpine helpers, the diagnose-only probes, and BINFMT_IMAGE (runs
// on the operator's machine). `dockerhub-login` still covers the add-ons.

/** @type {MirroredImage} the ingress proxy, compose and k8s */
export const TRAEFIK_MIRROR = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'library/traefik',
  tag: 'v3.8.0',
  digest: 'sha256:2e288bd466b23d4c62a76c89ddddb2965798b7a3f925aaa4400982b5028e7f92',
  index: 'sha256:00c9734983e74ae35a1fc18eaee9e9da13f3dde95c4e45b3b8c3b60e0dbd2d17',
};
/** @type {MirroredImage} compose prod's two socket proxies (traefik's and the app's) */
export const DOCKER_SOCKET_PROXY_MIRROR = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'tecnativa/docker-socket-proxy',
  tag: 'v0.5.0',
  digest: 'sha256:753044cb0851ce53ab44c2504872ff02ae37be9c294fa8abea3754074e61eab4',
  index: 'sha256:1f5038b54f06c3e18422902cf00ba21803d1c97805aae032e5e6673d532d3459',
};
/** @type {MirroredImage} DO CSI's automount-udev-deleter init container */
export const ALPINE_MIRROR = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'library/alpine',
  tag: '3.24.4',
  digest: 'sha256:0f49f331d9212aff11b932863be4eb01cdf962969aa86dab7d1ee21ac6f5f52b',
  index: 'sha256:93b41ef40b1677fce8fcc64ff4af09daddfacf5040afde618bc46c1e2d1cc7d4',
};
/**
 * @type {MirroredImage} the k8s in-cluster registry
 * (carbon/k8s/base/registry/local-registry.yaml).
 */
export const REGISTRY_MIRROR = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'library/registry',
  tag: '3.1.2',
  digest: 'sha256:52b489ad8e6f40d1a676702e3ce398ec796ce38f08fbb786e1f324baa12d84b8',
  index: 'sha256:79c026787b4607fb4633d415966cf7c059c1f46f92f597c346eb23f818fe4a3d',
};
/**
 * @type {MirroredImage} the replication gateway (compose-ha SOCAT_IMAGE,
 * k8s-ha repl-gateway.yaml and registry-relay.yaml). Upstream has since
 * re-pushed Docker Hub's 1.8.1.3 tag; `index` keeps the bits this repo has
 * always pinned (the old index, sha256:fb3862c9…, and its amd64 child), so
 * the move to the mirror is content-neutral. ghcr's socat:1.8.1.3 therefore
 * names those OLD bits, not what Docker Hub's tag resolves to today.
 */
export const SOCAT_MIRROR = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'alpine/socat',
  tag: '1.8.1.3',
  digest: 'sha256:99316fc7e1e8b5f40308105c54c9bed5a45891acee6480e8f0f9d2f4e69dee02',
  index: 'sha256:fb3862c949af7c79996d0e514ee96128644d840835ed5368eeecb14a869de361',
};
/**
 * @type {MirroredImage} the backup CronJob's kubectl (carbon/k8s/base/backup/
 * cronjob.yaml). Its tag tracks a Kubernetes minor and must stay within one
 * minor of K3S_VERSION.
 */
export const ALPINE_K8S_MIRROR = {
  upstream: DOCKERHUB_UPSTREAM_REGISTRY,
  repo: 'alpine/k8s',
  tag: '1.37.3',
  digest: 'sha256:9395d154a03d7d610c81bb2e57ada36077ef303f0b32e004eb8ef71a237ac6dc',
  index: 'sha256:13dc944ef9f90986517337e9145e0f25457a825ff2b5c285e06252542326e5aa',
};

/**
 * The k3s release a new cluster installs when the channel cannot be read. A
 * cluster keeps the version it was built with (src/lib/version-channel.js).
 */
export const K3S_VERSION = 'v1.37.2+k3s1';

/**
 * The alias k3s's `--system-default-registry` names its system images under.
 * `.invalid` is reserved (RFC 2606): it never resolves, so the only way an
 * image named here is reachable is the ghcr mirror in registries.yaml, and
 * containerd's last-resort default endpoint fails fast on DNS.
 */
export const K3S_SYSTEM_REGISTRY = 'vibecarbon-system.invalid';

/**
 * k3s's OWN system images (ruling D3): k3s pulls these by tag on every node,
 * from docker.io/rancher by default. The master runs k3s with
 * `--system-default-registry K3S_SYSTEM_REGISTRY` (agents inherit it from the
 * server), so k3s names them `<alias>/rancher/<repo>:<tag>`, and the ONLY
 * containerd mirror pointing at ghcr is for that alias, with per-repo
 * rewrites onto ghcr.io/hyperformant/<basename>
 * (the registries.yaml every role writes through
 * carbon/cloud-init/k3s/_k3s-registries.sh). There is deliberately NO docker.io
 * mirror: one with a ghcr endpoint would try every docker.io pull as
 * ghcr.io/<same org>/<same name> first (namespace confusion). The cost: no
 * fallback, so a missing or private mirror fails the pull (release.yml's
 * mirrored-images gate covers every entry): every role also runs k3s with
 * --disable-default-registry-endpoint, so containerd never tries the alias's
 * own host. The snippet writes it through an UNQUOTED heredoc (it expands
 * $REGISTRY_IP): no capture groups, backticks or other dollar-variables in
 * the alias block (a dollar sign followed by a quote stays literal).
 *
 * Tags are k3s-images.txt of K3S_VERSION (v1.37.2+k3s1). Unmirrored on
 * purpose: klipper-helm (`--disable traefik`, `--disable gateway-api-crd`: its
 * only users are those two charts), mirrored-library-traefik (`--disable
 * traefik`) and klipper-lb (`--disable servicelb`). mirrored-library-busybox (the
 * local-path helper) IS mirrored although the deploy refuses local-path
 * PVCs: through the alias registry below there is no Docker Hub fallback.
 * A K3S_VERSION bump re-derives these from the new release's k3s-images.txt
 * (the census pins the version).
 * @type {MirroredImage[]}
 */
export const K3S_SYSTEM_IMAGE_MIRRORS = [
  {
    upstream: DOCKERHUB_UPSTREAM_REGISTRY,
    repo: 'rancher/mirrored-coredns-coredns',
    tag: '1.14.7',
    digest: 'sha256:2329f5f0e7e79fbe56dcdf11ecc4337ee2476bb251095bc275fe9461cb88a55b',
    index: 'sha256:7efd3c635b03efd68c4e8398fc45f0d993d0e9ab016f72c1cefb0fd6d01aa286',
  },
  {
    upstream: DOCKERHUB_UPSTREAM_REGISTRY,
    repo: 'rancher/local-path-provisioner',
    tag: 'v0.0.37',
    digest: 'sha256:c3f2c60ee2490eb83ac00101d7e239fd8c20a5b8b4038e2dfc36a7e66fe99c08',
    index: 'sha256:e757967a5ec338f6a9b371c5a9688bedaa8c3578ea3dd4db329ea0084be0a86f',
  },
  {
    upstream: DOCKERHUB_UPSTREAM_REGISTRY,
    repo: 'rancher/mirrored-metrics-server',
    tag: 'v0.9.0',
    digest: 'sha256:25d291fde59974547bac6f07fa9d6cf6f5bedd1f19d60c893311c5e741e0a42f',
    index: 'sha256:d9862115e7c7881280d3d75ca26bda8ffc0fc213315979575bf23ce9826205c0',
  },
  {
    upstream: DOCKERHUB_UPSTREAM_REGISTRY,
    repo: 'rancher/mirrored-library-busybox',
    tag: '1.37.0',
    digest: 'sha256:ad9fa4d07136a83e69a54ef00102f579d04eba431932de3b0f098cc5d5948f9f',
    index: 'sha256:101b4afd76732482eff9b95cae5f94bcf295e521fbec4e01b69c5421f3f3f3e5',
  },
  {
    upstream: DOCKERHUB_UPSTREAM_REGISTRY,
    repo: 'rancher/mirrored-pause',
    tag: '3.10.2',
    digest: 'sha256:412c4a7219cb8a299a37337f3d87810c5340095322e15594a1637785adad0f17',
    index: 'sha256:f548e0e8e3dc1896ca956272154dde3314e8cc4fde0a57577ee9fa1c63f5baf4',
  },
];

/**
 * Every Docker Hub image we mirror: the core-path set, then k3s's own.
 * @type {MirroredImage[]}
 */
export const DOCKERHUB_MIRRORS = [
  TRAEFIK_MIRROR,
  DOCKER_SOCKET_PROXY_MIRROR,
  ALPINE_MIRROR,
  REGISTRY_MIRROR,
  SOCAT_MIRROR,
  ALPINE_K8S_MIRROR,
  ...K3S_SYSTEM_IMAGE_MIRRORS,
];

/**
 * Upstream CSI containers that ship FLOATING in upstream's manifest, re-pinned
 * by digest through the same two seams as the mirrors. DO's v4.19.0
 * driver.yaml runs its `automount-udev-deleter` init container as bare
 * `alpine:3`, a floating major on Docker Hub; it now runs our alpine mirror
 * (the set's `images.alpine`), so a rate-limited Docker Hub cannot hold up the
 * node plugin. `kubectl set image` addresses init containers by name too.
 * `upstream` is the ref exactly as upstream's manifest spells it (what the
 * cloud-init rewrite matches), `ref` the full ref the container runs.
 * csiSidecarSetImagePlan merges these into the same per-workload call as the
 * mirrors.
 * @returns {Record<string, Array<{workload: string, containers: Record<string, {upstream: string, ref: string}>}>>}
 */
export function csiUpstreamImagePins() {
  return {
    digitalocean: [
      {
        workload: 'daemonset/csi-do-node',
        containers: {
          'automount-udev-deleter': { upstream: 'alpine:3', ref: alpineImageRef() },
        },
      },
    ],
  };
}

/**
 * Every image we mirror (registry.k8s.io and Docker Hub), in publish order.
 *
 * DERIVED, not hand-listed: the CSI entries come from `CSI_SIDECAR_MIRRORS` and
 * the cluster-autoscaler entry from `CLUSTER_AUTOSCALER_TAG`, so "the workflow
 * mirrors something nothing deploys" and — far worse — "something deploys a ref
 * the workflow never mirrored" are both unrepresentable rather than merely
 * tested for. Duplicates collapse by (repo, tag): Hetzner's node DaemonSet and
 * controller both run the same livenessprobe, and that is one package to mirror.
 * @type {MirroredImage[]}
 */
export const MIRRORED_IMAGES = assertDistinctPackageNames(
  dedupeImages([
    // Keeps its own named constants because deploy code references the CA image
    // directly, but it is mirrored by the same matrix as everything else — one
    // mechanism, not two.
    CLUSTER_AUTOSCALER_MIRROR,
    ...Object.values(CSI_SIDECAR_MIRRORS).flatMap((specs) =>
      specs.flatMap((spec) => Object.values(spec.containers)),
    ),
    PAUSE_IMAGE,
    ...DOCKERHUB_MIRRORS,
  ]),
);

/**
 * @param {MirroredImage[]} images
 * @returns {MirroredImage[]} first-occurrence order, unique by upstream ref
 */
function dedupeImages(images) {
  const seen = new Set();
  return images.filter((image) => {
    const key = upstreamRef(image);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Refuse two DIFFERENT upstream repos that would land in one flat ghcr package
 * (`library/alpine` and `someone/alpine` both -> `alpine`): the package would
 * then hold two unrelated images under one name. The same repo at two tags is
 * one package, which is fine. Runs when MIRRORED_IMAGES is built, so a
 * colliding entry fails at import, in every test and every CLI run.
 * @param {MirroredImage[]} images
 * @returns {MirroredImage[]} `images`, unchanged
 */
export function assertDistinctPackageNames(images) {
  const owner = new Map();
  for (const image of images) {
    const source = `${image.upstream ?? K8S_UPSTREAM_REGISTRY}/${image.repo}`;
    const name = mirroredImageName(image.repo);
    const prior = owner.get(name);
    if (prior && prior !== source) {
      throw new Error(
        `mirror package name collision: ${prior} and ${source} both mirror to ` +
          `${K8S_MIRROR_ORG}/${name}; give one a distinct package name`,
      );
    }
    owner.set(name, source);
  }
  return images;
}

/**
 * The ghcr package name an upstream repo path mirrors to: upstream's basename,
 * flat under the org. `autoscaling/cluster-autoscaler` -> `cluster-autoscaler`,
 * matching the precedent #222 set. ghcr has no nested-path packages, and a
 * slash here would mint a package the org UI cannot flip public.
 * @param {string} repo
 * @returns {string}
 */
export function mirroredImageName(repo) {
  return repo.slice(repo.lastIndexOf('/') + 1);
}

/**
 * @param {MirroredImage} image
 * @returns {string} the ref the mirror job COPIES FROM — never deployed
 */
export function upstreamRef({ upstream = K8S_UPSTREAM_REGISTRY, repo, tag }) {
  return `${upstream}/${repo}:${tag}`;
}

/**
 * @param {MirroredImage} image
 * @returns {string} the tag the mirror job pushes — e.g. "ghcr.io/hyperformant/livenessprobe:v2.17.0"
 */
export function k8sMirrorTagRef({ repo, tag }) {
  return `${K8S_MIRROR_ORG}/${mirroredImageName(repo)}:${tag}`;
}

/**
 * @param {MirroredImage} image
 * @returns {string} the ref clusters actually pull, digest-pinned — e.g.
 *   "ghcr.io/hyperformant/livenessprobe:v2.17.0@sha256:…"
 */
export function k8sMirrorRef(image) {
  return `${k8sMirrorTagRef(image)}@${image.digest}`;
}

/**
 * The operator's public-flip checklist: every ghcr package the mirror job
 * creates. Sorted + unique because a package holds ALL its tags (csi-provisioner
 * carries both Hetzner's v5.0.2 and DO's v6.2.0), so this is shorter than the
 * mirror set and is the list to work through in the org's package settings.
 * @returns {string[]}
 */
export function mirroredPackageNames() {
  return [...new Set(MIRRORED_IMAGES.map((image) => mirroredImageName(image.repo)))].sort();
}

/**
 * Every CSI container a provider's cluster runs on a ref we choose, one site
 * per (workload, container): `upstream` is the ref upstream's manifest names
 * there, `ref` the one the container runs. The one list both seams read, so
 * the refs cloud-init installs and the refs the deploy sets cannot differ.
 * Unknown/absent provider -> no sites.
 *
 * @param {string|undefined} providerId
 * @returns {Array<{workload: string, container: string, manifest: string, upstream: string, ref: string}>}
 */
function csiImageSites(providerId) {
  const specs = (providerId && CSI_SIDECAR_MIRRORS[providerId]) || [];
  const inPlace = (providerId && csiUpstreamImagePins()[providerId]) || [];
  return [
    ...specs.flatMap(({ workload, manifest = 'csi', containers }) =>
      Object.entries(containers).map(([container, image]) => ({
        workload,
        container,
        manifest,
        upstream: image.manifestRef ?? upstreamRef(image),
        ref: k8sMirrorRef(image),
      })),
    ),
    ...inPlace.flatMap(({ workload, containers }) =>
      Object.entries(containers).map(([container, { upstream, ref }]) => ({
        workload,
        container,
        manifest: 'csi',
        upstream,
        ref,
      })),
    ),
  ];
}

/**
 * Build the `kubectl set image` plan that moves a provider's CSI sidecars onto
 * the mirrors. Unknown/absent provider -> empty plan: applyK3sManifests runs
 * this unconditionally, and a provider that installs no CSI driver must
 * degrade to "do nothing", never to a failed deploy.
 *
 * A cluster whose master cloud-init applied the manifest through
 * csiInstallImageRewrites already runs every ref here, so the plan changes
 * nothing there; it moves a cluster built before that rewrite.
 *
 * @param {string|undefined} providerId - 'hetzner' | 'digitalocean' | 'linode' | 'vultr'
 * @returns {Array<{workload: string, setImageArgs: string[]}>}
 */
export function csiSidecarSetImagePlan(providerId) {
  /** @type {Array<{workload: string, setImageArgs: string[]}>} */
  const plan = [];
  for (const { workload, container, ref } of csiImageSites(providerId)) {
    let entry = plan.find((p) => p.workload === workload);
    if (!entry) {
      entry = { workload, setImageArgs: [] };
      plan.push(entry);
    }
    entry.setImageArgs.push(`${container}=${ref}`);
  }
  return plan;
}

/**
 * The rewrite a provider's master cloud-init makes to its CSI driver manifest
 * before applying it: each upstream ref, as upstream spells it, to the ref
 * csiSidecarSetImagePlan sets on that container. The pods then start on the
 * mirrors, and the deploy's `kubectl set image` finds nothing to change: no
 * rollout of the node plugin on every node while the db PVC waits for it
 * (109 s on a Linode k8s-ha standby, run 44623637422).
 *
 * Keyed by upstream ref, because the rewrite edits `image:` lines. One upstream
 * ref therefore has one target everywhere it appears (Hetzner's livenessprobe
 * runs in both workloads); a site that wanted a second one would be a
 * per-container rewrite this cannot express, so it throws.
 *
 * Rendered into the template by csiImageRewriteVars (src/lib/iac/cloud-init.js)
 * as `${csi_image_rewrites}`, and applied on the master by csi_fetch_mirrored
 * (carbon/cloud-init/k3s/_csi-image-mirror.sh, terse because Hetzner caps
 * user data at 32KiB). It downloads the pinned manifest, replaces each whole
 * `image:` value that equals an upstream ref (a double-quoted value and a
 * trailing comment are kept), and only then is the result applied. It ends
 * the install (FATAL) when the manifest has no `image:` line for a ref here,
 * or still names an image on a registry a ref here moves away from
 * (registry.k8s.io), so an upstream manifest change can never quietly leave
 * a node pulling from there. A failed download returns to the caller's retry
 * loop. tests/unit/deploy/csi-install-rewrite.test.ts pins each of those.
 *
 * A provider's CCM is a second manifest with its own list (`manifest`
 * 'ccm'): the install ends when a manifest lacks an image on its list, so each
 * manifest gets only its own.
 *
 * @param {string|undefined} providerId
 * @param {'csi'|'ccm'} [manifest]
 * @returns {Array<{from: string, to: string}>}
 */
export function csiInstallImageRewrites(providerId, manifest = 'csi') {
  const to = new Map();
  for (const site of csiImageSites(providerId)) {
    if (site.manifest !== manifest) continue;
    const { workload, container, upstream, ref } = site;
    const prior = to.get(upstream);
    if (prior !== undefined && prior !== ref) {
      throw new Error(
        `csiInstallImageRewrites: ${upstream} is rewritten to ${prior}, and ${workload} ` +
          `${container} wants ${ref}; one upstream ref takes one mirror ref`,
      );
    }
    to.set(upstream, ref);
  }
  return [...to].map(([from, ref]) => ({ from, to: ref }));
}

/**
 * Throwaway probe pods `vibecarbon diagnose` runs in a cluster: busybox for
 * the in-cluster DNS/HTTP probe, netshoot for the deep network battery.
 * Pinned by tag and multi-arch index digest (both carry amd64), so a
 * diagnosis never depends on what a floating tag resolved to that day.
 * Dependabot sees them through .github/image-pins/Dockerfile.
 */
export const DIAG_BUSYBOX_IMAGE =
  'busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4';
export const DIAG_NETSHOOT_IMAGE =
  'nicolaka/netshoot:v0.16@sha256:b09d9b21381f47a79b3cbcb30da25266dc17186ea00ae65e99fdc51396f48e70';

// ---------------------------------------------------------------------------
// The version set: what a deploy runs
// ---------------------------------------------------------------------------
//
// The channel (.github/workflows/version-channel.yml) moves these with no CLI
// release, so a patched image reaches deploys on its own. The constants above
// are the BUNDLED copy: what a deploy runs when the channel cannot be read, the
// floor a channel entry may not go below, and the lines this CLI stays on (it
// takes only the channel's set on these minors; moving a minor is a CLI
// release, which is what tests the templates with it, and the channel keeps
// patching the old minor for the CLIs already out). src/lib/version-channel.js picks
// the set for a command and activates it once; everything below reads that one
// set, so both sides of an HA pair run the same refs by construction.
//
// `images` move on every deploy. `kubernetes` moves as one set and stays at the
// recorded version on an existing cluster: k3s cannot skip minors and we do not
// upgrade clusters in place. cluster-autoscaler's minor equals the cluster's and
// alpine/k8s stays within one minor of it, so both belong to that set.
//
// Not in the set: the db image, node-runtime and carbon-autoscaler (ours: a new
// one is a source change in this repo, which the job does not make), the CSI
// sidecars (they move with the driver version cloud-init applies, which stays
// here), the k3s system images (k3s names them itself; the job mirrors them
// first), pause (tests only) and the add-ons (not mirrored).

/** @typedef {{images: Record<string, string>, kubernetes: Record<string, string>}} ImageSet */

/** The channel's `images` keys, and the bundled entry each one starts from. */
export const CHANNEL_IMAGES = Object.freeze({
  traefik: TRAEFIK_MIRROR,
  dockerSocketProxy: DOCKER_SOCKET_PROXY_MIRROR,
  alpine: ALPINE_MIRROR,
  registry: REGISTRY_MIRROR,
  socat: SOCAT_MIRROR,
});

/** The channel's `kubernetes` image keys, beside its `k3s` version. */
export const CHANNEL_KUBERNETES_IMAGES = Object.freeze({
  clusterAutoscaler: CLUSTER_AUTOSCALER_MIRROR,
  kubectl: ALPINE_K8S_MIRROR,
});

/**
 * The Kubernetes set of a cluster built before the channel existed. Such a
 * cluster has no record, and every one of them runs exactly this. We do not
 * upgrade a cluster in place, so a record of it stays here for good: never bump
 * these with the versions above.
 * @type {Readonly<ImageSet['kubernetes']>}
 */
export const PRE_CHANNEL_KUBERNETES = Object.freeze({
  k3s: 'v1.31.5+k3s1',
  clusterAutoscaler:
    'ghcr.io/hyperformant/cluster-autoscaler:v1.32.7@sha256:b3a67e07244033d36adc1cbe236fdbf9729b968f9c1c47477e26547a78131c81',
  kubectl:
    'ghcr.io/hyperformant/k8s:1.31.12@sha256:d57b0d2e1837411db2616cd680e474a3564b3a129d942d3464deb2b19790c2e4',
});

/**
 * The set this CLI ships: the fallback for an unreadable channel.
 * @returns {ImageSet}
 */
export function bundledImageSet() {
  const refs = (table) =>
    Object.fromEntries(Object.entries(table).map(([key, image]) => [key, k8sMirrorRef(image)]));
  return {
    images: refs(CHANNEL_IMAGES),
    kubernetes: { k3s: K3S_VERSION, ...refs(CHANNEL_KUBERNETES_IMAGES) },
  };
}

/** @type {ImageSet | null} */
let activeImageSet = null;

/**
 * Make `set` the one this process runs. Only src/lib/version-channel.js calls
 * this, with a set it validated (census: version-channel-census.test.ts).
 * @param {ImageSet | null} set
 */
export function activateImageSet(set) {
  activeImageSet = set;
}

/** @returns {ImageSet} the active set, else the bundled copy */
export function currentImageSet() {
  return activeImageSet ?? bundledImageSet();
}

/** @returns {string} the mirrored traefik ref */
export function traefikImageRef() {
  return currentImageSet().images.traefik;
}
/** @returns {string} the mirrored docker-socket-proxy ref */
export function dockerSocketProxyImageRef() {
  return currentImageSet().images.dockerSocketProxy;
}
/** @returns {string} the mirrored alpine ref */
export function alpineImageRef() {
  return currentImageSet().images.alpine;
}
/** @returns {string} the mirrored registry ref (k8s in-cluster registry) */
export function registryImageRef() {
  return currentImageSet().images.registry;
}
/** @returns {string} the mirrored socat ref (both HA tiers' replication gateway) */
export function socatImageRef() {
  return currentImageSet().images.socat;
}
/** @returns {string} the mirrored alpine/k8s ref (the backup CronJob) */
export function alpineK8sImageRef() {
  return currentImageSet().kubernetes.kubectl;
}
/** @returns {string} the k3s version a node of this environment installs */
export function k3sVersion() {
  return currentImageSet().kubernetes.k3s;
}

/**
 * The tag a Traefik ref carries. The CRDs come from the same Traefik tag
 * (k8s/infra/traefik-crds): a field newer than the CRD schema is pruned
 * silently, so the two move together.
 * @returns {string} e.g. "v3.8.0"
 */
export function traefikVersion() {
  const ref = traefikImageRef();
  return ref.slice(ref.indexOf(':') + 1, ref.indexOf('@'));
}

/**
 * The `{{TOKEN}}`s the k8s templates carry for the set, with this deploy's
 * values. The compose files take the same refs through .env
 * (TRAEFIK_IMAGE, DOCKER_SOCKET_PROXY_IMAGE; deploy/bundle.js).
 * @returns {Record<string, string>}
 */
export function manifestImageValues() {
  return {
    TRAEFIK_IMAGE: traefikImageRef(),
    TRAEFIK_VERSION: traefikVersion(),
    REGISTRY_IMAGE: registryImageRef(),
    SOCAT_IMAGE: socatImageRef(),
    KUBECTL_IMAGE: alpineK8sImageRef(),
    CLUSTER_AUTOSCALER_IMAGE: clusterAutoscalerImageRef(),
  };
}

/**
 * Fill every set token in a manifest's text.
 * @param {string} text
 * @returns {string}
 */
export function renderManifestImages(text) {
  return Object.entries(manifestImageValues()).reduce(
    (out, [key, value]) => out.replaceAll(`{{${key}}}`, value),
    text,
  );
}

/** @returns {string} the mirrored pause ref — e.g. "ghcr.io/hyperformant/pause:3.10.2@sha256:…" */
export function pauseImageRef() {
  return k8sMirrorRef(PAUSE_IMAGE);
}
