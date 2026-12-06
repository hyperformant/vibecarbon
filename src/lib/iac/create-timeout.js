/**
 * Bounded server creates, and the one-line error when a provider stalls one.
 * Every program sets `customTimeouts` from here on each server-class resource
 * (tests/unit/iac/server-create-timeouts-census.test.ts); the bridged
 * Terraform providers honour it as the create deadline, where their defaults
 * run 15 to 90 minutes. Other resource classes declare no `Timeouts` and
 * finish in 11 s or less. 15 minutes is about 13x the slowest healthy server
 * create (30-68 s) and 3x the slowest healthy stack up (289 s), while stuck
 * creates ran 18 and 70+ minutes.
 * Why: docs/decisions/2026-10-20-server-creation-is-bounded-at-15-minutes.md
 */

import * as pulumi from '@pulumi/pulumi';
import { environmentForStack } from '../environment-name.js';

/** Minutes a server-class create may take before the provider gives up on it. */
export const SERVER_CREATE_TIMEOUT_MINUTES = 15;

/** Pulumi duration string for {@link SERVER_CREATE_TIMEOUT_MINUTES}. */
export const SERVER_CREATE_TIMEOUT = `${SERVER_CREATE_TIMEOUT_MINUTES}m`;

/**
 * The `customTimeouts` resource option for every server-class resource. Only
 * `create`: that is the operation the evidence shows stalling, and the hcloud
 * server resource declares a create timeout only.
 */
const SERVER_CUSTOM_TIMEOUTS = Object.freeze({ create: SERVER_CREATE_TIMEOUT });

/**
 * The label every program sets on everything it creates, servers included,
 * beside `project` and `environment`: what tells a server vibecarbon made from
 * one of the same name that it didn't (lib/iac/state-pending.js).
 */
export const SERVER_OWNER_LABELS = Object.freeze({ 'managed-by': 'vibecarbon' });

/**
 * Server-class Pulumi type tokens, with the message noun and the input holding
 * the location. The other inputs (all set by every program, guarded by
 * tests/unit/iac/server-create-timeouts-census.test.ts unless noted):
 *   imageInput: the base image. A change replaces the server, and a compose
 *     server holds its database, so it is ignored: new images reach new servers.
 *   attachedVolumesInput: Scaleway only, whose update would reset volumes the
 *     CSI driver attached; ignored, and no program declares it.
 *   nameInput / labelsInput: the name findServersByName matches and the
 *     ownership labels; the seal (lib/iac/state-pending.js) counts a server of
 *     that name as ours only when it carries the same labels.
 *   sizeInput: the type or plan; failover refuses a preview that changes it
 *     (lib/iac/resize-stall.js serverSizesInState, serverTypeChangeOf).
 */
export const SERVER_RESOURCE_TYPES = Object.freeze({
  'hcloud:index/server:Server': {
    noun: 'server',
    sizeInput: 'serverType',
    nameInput: 'name',
    labelsInput: 'labels',
    locationInput: 'location',
    userDataInput: 'userData',
    imageInput: 'image',
  },
  'digitalocean:index/droplet:Droplet': {
    noun: 'droplet',
    sizeInput: 'size',
    nameInput: 'name',
    labelsInput: 'tags',
    locationInput: 'region',
    userDataInput: 'userData',
    imageInput: 'image',
    // Create-only inputs: set on a fresh droplet, ignored on a live one so a
    // later `pulumi up` never replaces it. `dropletAgent: false` skips DO's
    // Droplet Console agent, which cost 44-68s of first boot per node.
    createOnlyInputs: ['dropletAgent'],
  },
  'vultr:index/instance:Instance': {
    noun: 'instance',
    sizeInput: 'plan',
    nameInput: 'label',
    labelsInput: 'tags',
    locationInput: 'region',
    userDataInput: 'userData',
    imageInput: 'osId',
  },
  'linode:index/instance:Instance': {
    noun: 'instance',
    sizeInput: 'type',
    nameInput: 'label',
    labelsInput: 'tags',
    locationInput: 'region',
    userDataInput: 'metadatas',
    imageInput: 'image',
  },
  'scaleway:instance/server:Server': {
    noun: 'server',
    sizeInput: 'type',
    nameInput: 'name',
    labelsInput: 'tags',
    locationInput: 'zone',
    userDataInput: 'userData',
    imageInput: 'image',
    // The volumes attached beside the root volume. No program sets it: on a
    // k8s cluster the Scaleway CSI driver attaches each PersistentVolume,
    // the database's among them. The provider's read fills it from the live
    // server, it is Optional and not Computed, so an up after a refresh
    // diffed it back to empty, and the update sent the root volume alone:
    // Scaleway detached the database's volume from its node. Kubernetes still
    // held it attached until csi-attacher's 10-minute reconcile put it back,
    // so the 2026-11-27 resize scales waited 8 to 10 minutes for the database
    // (terraform-provider-scaleway internal/services/instance/server.go,
    // instanceServerVolumesUpdate). Ignored, the up leaves the attached
    // volumes to the driver that owns them.
    attachedVolumesInput: 'additionalVolumeIds',
  },
});

/**
 * The resource options every server-class resource is created with: the
 * bounded create (SERVER_CUSTOM_TIMEOUTS) and `ignoreChanges` on its user-data
 * and image inputs. Every provider replaces a server when either changes, and
 * a compose server's database (a k8s db node's too) lives on its disk, so an
 * edit to a cloud-init file or a new base image must reach new servers only,
 * never replace an existing one. Its attached volumes too, where the type
 * names them (`attachedVolumesInput`): the CSI driver owns those.
 * tests/unit/iac/server-create-timeouts-census.test.ts runs every program and
 * fails on a server built without these.
 *
 * @param {keyof typeof SERVER_RESOURCE_TYPES} type the server's Pulumi type token
 * @param {object} [extra] other resource options (dependsOn, ...)
 */
export function serverResourceOptions(type, extra = {}) {
  const serverClass = SERVER_RESOURCE_TYPES[type];
  if (!serverClass) throw new Error(`serverResourceOptions: unknown server type ${type}`);
  return {
    ...extra,
    customTimeouts: SERVER_CUSTOM_TIMEOUTS,
    ignoreChanges: [
      ...(extra.ignoreChanges ?? []),
      serverClass.userDataInput,
      serverClass.imageInput,
      ...(serverClass.createOnlyInputs ?? []),
      ...(serverClass.attachedVolumesInput ? [serverClass.attachedVolumesInput] : []),
    ],
  };
}

/**
 * The options for a k8s WORKER. It ignores its user data like every server, so
 * a worker-init.sh edit reaches NEW workers only (re-provision a static worker
 * to apply one). Its join target (master id, master private address, k3s
 * version) goes into a `replacementTrigger`, so a replaced master replaces its
 * workers; the k3s token stays out, since a trigger is stored as plain text.
 * A trigger built from a live master id makes the worker wait for the master,
 * so scale and failover pass the id as prior state records it
 * (converge-cluster.js priorMasterFrom). `omitJoinTrigger` drops it when there
 * is no k3s token to replay; a trigger absent on either side replaces nothing.
 * Needs Pulumi v3.226.0+ (PULUMI_MIN_VERSION_FOR_WORKER_JOIN_TRIGGER, preflight.js).
 * `replaceOnSizeChange` (BaseProvider.SCALE_REPLACES_WORKERS) replaces the
 * worker when its size changes, deleting the old one first: the new one
 * registers under the same node name, which two servers cannot both hold.
 * Why: docs/decisions/2026-11-01-cloud-init-changes-never-replace-a-data-holding-server.md
 *
 * @param {keyof typeof SERVER_RESOURCE_TYPES} type
 * @param {{ joinTarget: { masterId: unknown, masterPrivateIp: unknown, k3sVersion: unknown }, omitJoinTrigger?: boolean, replaceOnSizeChange?: boolean, [option: string]: any }} extra
 *   joinTarget: plain values or Pulumi outputs; omitJoinTrigger: the deploy has
 *   no k3s token to replay; replaceOnSizeChange: a new size replaces the
 *   worker; any other key is a Pulumi resource option
 */
export function workerResourceOptions(
  type,
  { joinTarget, omitJoinTrigger, replaceOnSizeChange, ...extra } = {},
) {
  const serverClass = SERVER_RESOURCE_TYPES[type];
  if (!serverClass) throw new Error(`workerResourceOptions: unknown server type ${type}`);
  if (!joinTarget) throw new Error('workerResourceOptions: joinTarget is required');
  const createOnly = serverClass.createOnlyInputs ?? [];
  return {
    ...extra,
    customTimeouts: SERVER_CUSTOM_TIMEOUTS,
    ignoreChanges: [
      ...(extra.ignoreChanges ?? []),
      serverClass.userDataInput,
      serverClass.imageInput,
      ...createOnly,
      ...(serverClass.attachedVolumesInput ? [serverClass.attachedVolumesInput] : []),
    ],
    ...(replaceOnSizeChange && {
      replaceOnChanges: [serverClass.sizeInput],
      deleteBeforeReplace: true,
    }),
    ...(!omitJoinTrigger && {
      replacementTrigger: pulumi
        .all([joinTarget.masterId, joinTarget.masterPrivateIp, joinTarget.k3sVersion])
        .apply(([id, ip, version]) => `master=${id}@${ip} k3s=${version}`),
    }),
  };
}

/** Provider display names and status pages, keyed by Pulumi package. */
const PROVIDER_PACKAGES = Object.freeze({
  hcloud: { label: 'Hetzner', statusUrl: 'https://status.hetzner.com' },
  digitalocean: { label: 'DigitalOcean', statusUrl: 'https://status.digitalocean.com' },
  vultr: { label: 'Vultr', statusUrl: 'https://status.vultr.com' },
  linode: { label: 'Linode', statusUrl: 'https://status.linode.com' },
  scaleway: { label: 'Scaleway', statusUrl: 'https://status.scaleway.com' },
});

/**
 * How a create deadline reads once it fires, per provider implementation:
 * hcloud-go's action wait and Linode return the context error; the SDKv2
 * StateChangeConf waiters (DigitalOcean, Vultr) say "timeout while waiting
 * for state"; scaleway-sdk-go's waiters say "timeout after 15m0s"; the gRPC
 * spelling covers a deadline that lands on the engine-provider call itself.
 * A Go HTTP client's own per-request timeout also says "context deadline
 * exceeded", but always followed by "(Client.Timeout", and is one request
 * failing, not the create stalling, so it is excluded.
 */
const TIMEOUT_SIGNATURE =
  /context deadline exceeded(?! \(Client\.Timeout)|code = DeadlineExceeded|timeout while waiting for (?:state|resource)|\btimeout after \d|timed out waiting for/i;

/** `* creating urn:pulumi:<stack>::<project>::<type>::<name>:` in Diagnostics. */
const CREATING_URN = /\bcreating (urn:pulumi:([^:\s]+)::([^:\s]+)::(\S+?)::([^\s:]+)):/g;

/**
 * The resources whose create failed on a deadline, from a failed `pulumi up`'s
 * error text. Empty when the failure is anything else.
 *
 * @param {string} message
 * @returns {Array<{urn: string, stack: string, type: string, logicalName: string, elapsedSeconds: number|null}>}
 */
export function parseCreateTimeouts(message) {
  const text = String(message ?? '');
  if (!TIMEOUT_SIGNATURE.test(text)) return [];
  const found = new Map();
  for (const m of text.matchAll(CREATING_URN)) {
    const [, urn, stack, , qualifiedType, logicalName] = m;
    if (found.has(urn)) continue;
    // A child resource's URN type is `parent$child`; the resource is the last.
    const type = qualifiedType.split('$').pop();
    found.set(urn, {
      urn,
      stack,
      type,
      logicalName,
      elapsedSeconds: elapsedFor(text, logicalName),
    });
  }
  return [...found.values()];
}

/** Longest `<name> creating (Ns)` progress figure for a resource, or null. */
function elapsedFor(text, logicalName) {
  const escaped = logicalName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\s${escaped} (?:\\*\\*)?creating(?: failed\\*\\*)? \\((\\d+)s\\)`, 'g');
  let max = null;
  for (const m of text.matchAll(re)) max = Math.max(max ?? 0, Number(m[1]));
  return max;
}

// `e2-standby` → `e2`: the HA stacks are `<env>-primary` / `<env>-standby`.
export { environmentForStack };

/** `1 minute`, never `1 minutes`. */
function minutes(n) {
  return n === 1 ? '1 minute' : `${n} minutes`;
}

/**
 * The one-line, second-person message for a stalled create.
 *
 * @param {object} info
 * @param {string} info.type - Pulumi type token
 * @param {string} info.logicalName - Pulumi resource name (fallback for the cloud name)
 * @param {string} [info.resourceName] - the name the provider shows
 * @param {string} [info.location]
 * @param {number|null} [info.elapsedSeconds]
 * @param {number} [info.others] - further resources that stalled in the same update
 * @returns {string}
 */
export function describeCreateTimeout({
  type,
  logicalName,
  resourceName,
  location,
  elapsedSeconds = null,
  others = 0,
}) {
  const pkg = String(type).split(':')[0];
  const provider = PROVIDER_PACKAGES[pkg] ?? { label: pkg, statusUrl: null };
  const serverClass = SERVER_RESOURCE_TYPES[type];
  const noun = serverClass?.noun ?? lastSegment(type);
  const shownName = resourceName || logicalName;
  const where = location ? ` in ${location}` : '';
  const waited = serverClass
    ? minutes(SERVER_CREATE_TIMEOUT_MINUTES)
    : elapsedSeconds
      ? minutes(Math.max(1, Math.round(elapsedSeconds / 60)))
      : 'its create deadline';
  const also = others > 0 ? ` (and ${others} more in the same update)` : '';
  const elsewhere = location
    ? `pick a location other than ${location}`
    : 'pick a different location';
  const status = provider.statusUrl
    ? `, and check ${provider.statusUrl} for an open incident`
    : `, and check ${provider.label}'s status page for an open incident`;
  return (
    `${provider.label} never finished creating ${noun} "${shownName}" (${type})${where}${also}, ` +
    `so the deploy stopped after ${waited} instead of waiting on it forever. ` +
    `A create that stalls like this is a slow or stuck host on ${provider.label}'s side, not ` +
    `something in your project. Delete that ${noun} in the ${provider.label} console and run the ` +
    'deploy again: the deploy notices it is gone and creates a fresh one, which usually lands on a ' +
    `healthy host. If it stalls again, ${elsewhere}${status}. ` +
    'The full Pulumi output is in the deploy log (~/.vibecarbon/logs).'
  );
}

function lastSegment(type) {
  const tail = String(type).split(':').pop() ?? String(type);
  return tail.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

/**
 * Turn a failed `pulumi up` into the stalled-create error, or return null when
 * the failure is something else.
 *
 * `resources` is the stack's checkpoint (`exportStack().deployment.resources`)
 * read after the failure. The providers record the resource as soon as the
 * create call returns an id, before they wait on it, so a stalled resource is
 * in state with its inputs: that is where the provider-side name and the
 * location come from, and it is also why `vibecarbon destroy` and the next
 * deploy's refresh can see it.
 *
 * @param {unknown} err - the original automation API error (kept as `cause`)
 * @param {object} [opts]
 * @param {Array<{urn?: string, inputs?: Record<string, unknown>, outputs?: Record<string, unknown>}>} [opts.resources]
 * @returns {Error & {createTimeout?: object} | null}
 */
export function createTimeoutError(err, { resources = [] } = {}) {
  const message = err instanceof Error ? err.message : String(err ?? '');
  const stalled = parseCreateTimeouts(message);
  if (stalled.length === 0) return null;
  // Name a server-class resource first: that is the class with a bound of
  // ours, and the one the next steps are written for.
  const first = stalled.find((s) => SERVER_RESOURCE_TYPES[s.type]) ?? stalled[0];
  const row = resources.find((r) => r?.urn === first.urn);
  const props = { ...(row?.outputs ?? {}), ...(row?.inputs ?? {}) };
  const locationKey = SERVER_RESOURCE_TYPES[first.type]?.locationInput;
  const location = [locationKey, 'location', 'region', 'zone']
    .map((k) => (k ? props[k] : undefined))
    .find((v) => typeof v === 'string' && v.length > 0);
  const resourceName = typeof props.name === 'string' ? props.name : (props.label ?? undefined);
  const details = {
    ...first,
    resourceName,
    location,
    environment: environmentForStack(first.stack),
    others: stalled.length - 1,
  };
  const out = new Error(describeCreateTimeout(details));
  out.name = 'CreateTimeoutError';
  out.cause = err;
  out.createTimeout = { ...details, stalled };
  return out;
}
