/**
 * A fake cloud for the Pulumi-engine tests in tests/integration/iac/, kept in
 * the JSON file named by FAKECLOUD_FILE.
 *
 * fakecloud:index:Server (server-state-follows-scale.test.ts) behaves like the
 * bridged providers where it matters:
 *   - read of a server that is gone returns nothing (refresh drops it);
 *   - read never returns userData: the last known value is kept. The cloud
 *     file records the user data a server was created with (`bootedWith`),
 *     as a real server keeps what it booted with whatever the state says
 *     later (k3s-token-derived.test.ts reads it);
 *   - a changed userData replaces the server, a changed size updates it. The
 *     engine hands a provider that accepts secrets a secret value wrapped, a
 *     new object on every call, so userData is compared by its value, as the
 *     bridged providers do: sealing it is not a change.
 *
 * A resize of a server whose id is in the cloud file's `stallResizes`
 * (resize-stall-cancel.test.ts) is one the cloud abandoned, as Vultr did in
 * runs 45994716507 and 46026681963: the server goes `power: 'off'` on its old
 * size and the update never returns. One in `quietResizes`
 * (resize-stall-every-command.test.ts) is abandoned as in run 46515843791:
 * the server stays on, on its old size, answers for a moment, then stops
 * answering (`answers: false`), and the update never returns.
 *
 * A server create whose name is in `gateCreates` waits until the name is in
 * `releaseCreates` too, so a test can hold a create in flight while an up is
 * being stopped (resize-stall-every-command.test.ts).
 *
 * The other types (state-seal.test.ts, k3s-token-derived.test.ts) are plain records under
 * `things[<type>][<id>]`: read returns the stored inputs, any input change is
 * an update. Two of them model DigitalOcean's reserved IP and its assignment:
 *   - fakecloud:index:ReservedIp gets an address for an id;
 *   - fakecloud:index:ReservedIpAssignment records `assignedTo` on its IP
 *     when created and clears it when deleted, so a test can see whether
 *     Pulumi ever unassigned the address. Reading or deleting one whose IP
 *     is gone (released by address, outside Pulumi) fails with a 404, as
 *     DigitalOcean's API answers for an address no longer on the account:
 *     the stack that still lists it can then neither refresh nor destroy.
 *
 * fakecloud:index:Vpc (destroy-finishes-stack-after-sweeps.test.ts) models
 * DigitalOcean's VPC: its delete is refused with a 409 while the cloud file
 * lists members for it (`members[<vpc id>]`, which a test writes for a server
 * no stack records), and a read of one that is gone returns nothing.
 *
 * A resource whose type is a Vultr one (`vultr:...`, vultr-refresh-prune.test.ts
 * writes it into a stack's state by hand, on this provider) models
 * terraform-provider-vultr's Read for the types whose gone phrase Vultr's 404
 * does not contain: read or delete one the cloud file does not hold and it
 * fails with Vultr's own 404 body, as the bridged provider does
 * (lib/iac/vultr-gone-resources.js).
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as provider from '@pulumi/pulumi/provider/index.js';
import * as rpc from '@pulumi/pulumi/runtime/rpc.js';

const file = process.env.FAKECLOUD_FILE;
const load = () => {
  const cloud = JSON.parse(readFileSync(file, 'utf-8'));
  cloud.servers ??= {};
  cloud.things ??= {};
  return cloud;
};
// Replaced whole (tests/_shared/replace-file.ts): a test reads this file mid-up.
const save = (cloud) => {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cloud));
  renameSync(tmp, file);
};

const SERVER = 'fakecloud:index:Server';
const RESERVED_IP = 'fakecloud:index:ReservedIp';
const ASSIGNMENT = 'fakecloud:index:ReservedIpAssignment';
const VPC = 'fakecloud:index:Vpc';

/** Vultr's 404 for a missing `vultr:` resource, as the bridged provider's Read returns it. */
const vultrGone = (type, id) => {
  const noun = type.split(':').pop().toLowerCase();
  return new Error(`error getting ${noun} (${id}): {"error":"${noun} not found","status":404}`);
};

/** A property value without the wrapper the engine puts on a secret. */
const revealed = (value) =>
  value && typeof value === 'object' && value[rpc.specialSigKey] === rpc.specialSecretSig
    ? revealed(value.value)
    : value;

/** The type token of `urn:pulumi:<stack>::<project>::<parent$>type::name`. */
const typeOf = (urn) => String(urn).split('::')[2].split('$').pop();
const thingsOf = (cloud, type) => {
  cloud.things[type] ??= {};
  return cloud.things[type];
};

/** The reserved IP an assignment names, or DigitalOcean's 404 for one released. */
const ipOrNotFound = (cloud, assignment) => {
  const ip = thingsOf(cloud, RESERVED_IP)[assignment.ipAddress];
  if (!ip) {
    throw new Error(
      `GET /v2/reserved_ips/${assignment.ipAddress}: 404 The resource you were accessing could not be found.`,
    );
  }
  return ip;
};

const fakecloud = {
  version: '0.0.1',
  async check(_urn, _olds, news) {
    return { inputs: news };
  },
  async diff(_id, urn, olds, news) {
    if (typeOf(urn) === SERVER) {
      const replaces =
        JSON.stringify(revealed(olds.userData)) !== JSON.stringify(revealed(news.userData))
          ? ['userData']
          : [];
      return { changes: replaces.length > 0 || olds.size !== news.size, replaces };
    }
    const keys = new Set([...Object.keys(olds ?? {}), ...Object.keys(news ?? {})]);
    const changed = [...keys].filter(
      (k) => k !== '__defaults' && JSON.stringify(olds?.[k]) !== JSON.stringify(news?.[k]),
    );
    return { changes: changed.length > 0, replaces: typeOf(urn) === ASSIGNMENT ? changed : [] };
  },
  async create(urn, inputs) {
    const gated = (c) =>
      typeOf(urn) === SERVER &&
      (c.gateCreates ?? []).includes(inputs.name) &&
      !(c.releaseCreates ?? []).includes(inputs.name);
    while (gated(load())) await new Promise((r) => setTimeout(r, 100));
    const cloud = load();
    const n = cloud.next++;
    const type = typeOf(urn);
    if (type === SERVER) {
      const id = String(n);
      cloud.servers[id] = {
        size: inputs.size,
        ip: `10.0.0.${id}`,
        bootedWith: revealed(inputs.userData),
      };
      save(cloud);
      return { id, outs: { ...inputs, ip: cloud.servers[id].ip } };
    }
    let id = String(n);
    let outs = { ...inputs };
    if (type === RESERVED_IP) {
      id = `203.0.113.${n}`;
      outs = { ...inputs, ipAddress: id };
    }
    if (type === ASSIGNMENT) {
      const ip = thingsOf(cloud, RESERVED_IP)[inputs.ipAddress];
      if (!ip) throw new Error(`no reserved IP ${inputs.ipAddress}`);
      ip.assignedTo = inputs.serverId;
      id = `${inputs.ipAddress}-${inputs.serverId}`;
    }
    thingsOf(cloud, type)[id] = outs;
    save(cloud);
    return { id, outs };
  },
  async read(id, urn, props) {
    const cloud = load();
    const type = typeOf(urn);
    if (type === SERVER) {
      const live = cloud.servers[id];
      if (!live) return {};
      const outs = { ...props, size: live.size, ip: live.ip };
      return { id, props: outs, inputs: { size: live.size, userData: props?.userData } };
    }
    const live = thingsOf(cloud, type)[id];
    if (!live && type.startsWith('vultr:')) throw vultrGone(type, id);
    if (!live) return {};
    if (type === ASSIGNMENT) ipOrNotFound(cloud, live);
    const { assignedTo: _assignedTo, ...stored } = live;
    const inputs = { ...stored };
    if (type === RESERVED_IP) delete inputs.ipAddress;
    return { id, props: { ...props, ...stored }, inputs };
  },
  async update(id, urn, _olds, news) {
    const cloud = load();
    const type = typeOf(urn);
    if (type === SERVER) {
      if ((cloud.stallResizes ?? []).includes(id)) {
        // A resize the cloud abandoned: the server is off on its old size,
        // and the update never returns (the plugin is killed with the up).
        cloud.servers[id].power = 'off';
        save(cloud);
        await new Promise(() => {});
      }
      if ((cloud.quietResizes ?? []).includes(id)) {
        // On, on its old size: answering for a moment, then not at all.
        await new Promise((r) => setTimeout(r, 800));
        const now = load();
        now.servers[id].answers = false;
        save(now);
        await new Promise(() => {});
      }
      cloud.servers[id].size = news.size;
      save(cloud);
      return { outs: { ...news, ip: cloud.servers[id].ip } };
    }
    const things = thingsOf(cloud, type);
    things[id] = { ...things[id], ...news };
    save(cloud);
    return { outs: things[id] };
  },
  async delete(id, urn) {
    const cloud = load();
    const type = typeOf(urn);
    if (type === SERVER) {
      delete cloud.servers[id];
    } else {
      if (type === ASSIGNMENT) {
        const assignment = thingsOf(cloud, ASSIGNMENT)[id];
        if (assignment) ipOrNotFound(cloud, assignment).assignedTo = null;
      }
      if (type.startsWith('vultr:') && !thingsOf(cloud, type)[id]) throw vultrGone(type, id);
      if (type === VPC && (cloud.members?.[id] ?? []).length > 0) {
        throw new Error(`DELETE /v2/vpcs/${id}: 409 Can not delete VPC with members`);
      }
      delete thingsOf(cloud, type)[id];
    }
    save(cloud);
  },
};

provider.main(fakecloud, process.argv.slice(2));
