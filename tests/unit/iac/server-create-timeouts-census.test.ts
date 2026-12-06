import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as pulumi from '@pulumi/pulumi';
import { describe, expect, it, vi } from 'vitest';
import {
  SERVER_CREATE_TIMEOUT,
  SERVER_OWNER_LABELS,
  SERVER_RESOURCE_TYPES,
} from '../../../src/lib/iac/create-timeout.js';
import { resizeOf } from '../../../src/lib/iac/resize-stall.js';
import { createResourceTimer } from '../../../src/lib/iac/resource-timing.js';
import { OWNERSHIP_KEYS, recordedOwnership } from '../../../src/lib/iac/state-pending.js';
import { getProvider, getProviderClass, PROVIDERS } from '../../../src/lib/providers/index.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { serverCreatePattern } from '../../e2e/utils/deploy-time.js';

/**
 * Census: every server-class resource in every provider IaC program carries
 * `customTimeouts.create`.
 *
 * Without it the bridged provider's own default applies (hcloud 90m,
 * DigitalOcean and Vultr 60m), and on 2026-10-20 a Hetzner create stuck at
 * progress 0 held `vibecarbon deploy` for more than 70 minutes with no output.
 * See src/lib/iac/create-timeout.js for the bound and its evidence.
 *
 * Checked as the programs build their resources, not as source text: each
 * provider SDK is replaced by a recorder (tests/_shared/pulumi-recorder.ts),
 * every program runs, and the options handed to each server-class
 * constructor are read back. A program added to src/lib/iac/programs/ without
 * a row here fails the first test, and a new provider's server class fails
 * the "known server class" check, so neither can slip past.
 */

const { created } = vi.hoisted(() => ({
  created: [] as Array<{ type: string; name: string; args: unknown; opts?: unknown }>,
}));

vi.mock('@pulumi/hcloud', async () =>
  (await import('../../_shared/pulumi-recorder.js')).recorderModule('hcloud', created),
);
vi.mock('@pulumi/digitalocean', async () =>
  (await import('../../_shared/pulumi-recorder.js')).recorderModule('digitalocean', created),
);
vi.mock('@ediri/vultr', async () =>
  (await import('../../_shared/pulumi-recorder.js')).recorderModule('vultr', created),
);
vi.mock('@pulumi/linode', async () =>
  (await import('../../_shared/pulumi-recorder.js')).recorderModule('linode', created),
);
vi.mock('@pulumiverse/scaleway', async () =>
  (await import('../../_shared/pulumi-recorder.js')).recorderModule('scaleway', created),
);

/** Recorder type (`hcloud.Server`, `scaleway.instance.Server`) → Pulumi type token. */
function typeToken(recorded: string): string {
  const parts = recorded.split('.');
  const cls = parts.pop() as string;
  const [pkg, mod = 'index'] = parts;
  return `${pkg}:${mod}/${cls[0].toLowerCase()}${cls.slice(1)}:${cls}`;
}

/** Class names that mean "a VM" in some provider SDK. */
const VM_CLASS = /^(Server|Droplet|Instance|InstanceServer|Vm|VirtualMachine|Linode)$/;

const base = {
  projectName: 'p',
  environment: 'e',
  sshPublicKey: 'ssh-ed25519 AAAA',
  location: 'fsn1',
  serverType: 'cx23',
  labels: {},
  allowedSshIps: ['203.0.113.7/32'],
};
const k8s = {
  ...base,
  allowedK8sApiIps: ['203.0.113.7/32'],
  k3sVersion: 'v1.31.0+k3s1',
  masterServerType: 'cx23',
  dbServerType: 'cx23',
  workerServerType: 'cx23',
  minWorkers: 2,
  apiToken: 'test-token',
  // An existing cluster's token, replayed. A first deploy gets one derived
  // from the state passphrase (lib/iac/k3s-token.js), not replayed.
  k3sToken: 'replayed-token',
  k3sTokenReplayed: true,
};

const PROGRAMS: Record<string, { builder: string; config: Record<string, unknown> }> = {
  'hetzner-compose.js': { builder: 'buildHetznerComposeProgram', config: base },
  'hetzner-k8s.js': { builder: 'buildHetznerK8sProgram', config: k8s },
  'digitalocean-compose.js': {
    builder: 'buildDigitalOceanComposeProgram',
    config: { ...base, location: 'nyc3' },
  },
  'digitalocean-k8s.js': {
    builder: 'buildDigitalOceanK8sProgram',
    config: { ...k8s, location: 'nyc3' },
  },
  'vultr-compose.js': { builder: 'buildVultrComposeProgram', config: { ...base, location: 'ewr' } },
  'vultr-k8s.js': { builder: 'buildVultrK8sProgram', config: { ...k8s, location: 'ewr' } },
  'linode-compose.js': {
    builder: 'buildLinodeComposeProgram',
    config: { ...base, location: 'us-east' },
  },
  'linode-k8s.js': {
    builder: 'buildLinodeK8sProgram',
    config: { ...k8s, location: 'us-east' },
  },
  'scaleway-compose.js': {
    builder: 'buildScalewayComposeProgram',
    config: { ...base, location: 'fr-par-1' },
  },
  'scaleway-k8s.js': {
    builder: 'buildScalewayK8sProgram',
    config: { ...k8s, location: 'fr-par-1' },
  },
};

/** A value as the program set it, with any Pulumi output resolved. */
async function settled(v: unknown): Promise<unknown> {
  if (pulumi.Output.isInstance(v)) {
    return settled(
      await new Promise((resolve) =>
        (v as pulumi.Output<unknown>).apply((x) => {
          resolve(x);
          return x;
        }),
      ),
    );
  }
  if (Array.isArray(v)) return Promise.all(v.map(settled));
  return v;
}

async function runProgram(file: string, configOverride?: Record<string, unknown>) {
  const { builder, config } = PROGRAMS[file];
  const mod = await import(`../../../src/lib/iac/programs/${file}`);
  created.length = 0;
  await mod[builder](configOverride ?? config)();
  return created.map((r) => ({ ...r, token: typeToken(r.type) }));
}

describe('server-class create timeouts (census)', () => {
  it('every program in src/lib/iac/programs has a row in this census', () => {
    const dir = join(REPO_ROOT, 'src/lib/iac/programs');
    const files = readdirSync(dir).filter((f) => f.endsWith('.js'));
    expect(files.sort()).toEqual(Object.keys(PROGRAMS).sort());
  });

  it('the bound is a Pulumi duration the bridge parses', () => {
    expect(SERVER_CREATE_TIMEOUT).toMatch(/^\d+m$/);
  });

  it.each(Object.keys(PROGRAMS))(
    '%s: every server-class resource sets its name in nameInput, where the pending-create lookup reads it',
    async (file) => {
      const resources = await runProgram(file);
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length, `${file} registered no server-class resource`).toBeGreaterThan(0);
      for (const server of servers) {
        const { nameInput } =
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES];
        const value = (server.args as Record<string, unknown>)[nameInput];
        expect(typeof value, `${file}: ${server.type} "${server.name}" sets no ${nameInput}`).toBe(
          'string',
        );
        expect(value, `${file}: ${server.type} "${server.name}"`).not.toBe('');
      }
    },
  );

  // Safety: the seal tells the user to delete a server an unfinished create
  // left running only when it carries the ownership labels the create
  // recorded (lib/iac/state-pending.js). So every server must record them in
  // labelsInput, set by the program itself (the census passes no caller
  // labels), and the provider must read them back off a server identically:
  // a provider whose decode disagreed would turn every server of ours into one
  // that "only shares the name", and the seal would clear its record unseen.
  // The long project name pushes Linode's tags past 50 characters, where both
  // sides carry the squeezed value.
  const LONG_PROJECT = 'a-project-name-long-enough-to-squeeze-its-tag';
  it.each(
    Object.keys(PROGRAMS).flatMap((file) => [
      [file, 'p'],
      [file, LONG_PROJECT],
    ]),
  )(
    '%s (project %s): every server-class resource records its ownership labels as its provider reads them',
    async (file, projectName) => {
      const resources = await runProgram(file, { ...PROGRAMS[file].config, projectName });
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length, `${file} registered no server-class resource`).toBeGreaterThan(0);
      const provider = getProvider(file.split('-')[0], 'census-token');
      const raw = { ...SERVER_OWNER_LABELS, project: projectName, environment: 'e' };
      if (file.startsWith('linode-') && projectName === LONG_PROJECT) {
        // Non-vacuous: the tag really is squeezed.
        expect(provider.labelValue('project', projectName)).not.toBe(projectName);
      }
      for (const server of servers) {
        const { labelsInput } =
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES];
        const value = await settled((server.args as Record<string, unknown>)[labelsInput]);
        const owner = recordedOwnership({ [labelsInput]: value }, labelsInput);
        expect(
          owner,
          `${file}: ${server.type} "${server.name}" records no ownership`,
        ).not.toBeNull();
        const read = provider.serverLabels({ [labelsInput]: value });
        for (const key of OWNERSHIP_KEYS) {
          const expected = provider.labelValue(key, raw[key as keyof typeof raw]);
          expect(owner?.[key], `${file}: ${server.type} "${server.name}" ${key}`).toBe(expected);
          expect(read[key], `${file}: ${server.type} "${server.name}" ${key}`).toBe(expected);
        }
      }
    },
  );

  it.each(Object.keys(PROGRAMS))(
    '%s: every server-class resource sets customTimeouts.create',
    async (file) => {
      const resources = await runProgram(file);
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      // The recorder saw real servers, so an empty pass is impossible.
      expect(servers.length, `${file} registered no server-class resource`).toBeGreaterThan(0);
      for (const server of servers) {
        const opts = (server.opts ?? {}) as { customTimeouts?: { create?: string } };
        expect(
          opts.customTimeouts?.create,
          `${file}: ${server.type} "${server.name}" has no customTimeouts.create`,
        ).toBe(SERVER_CREATE_TIMEOUT);
      }
    },
  );

  // Safety: a cloud-init edit must never replace a live node. Every
  // provider's user-data input forces a replacement on change, and a compose
  // server's (or a k8s master's or db node's) data lives on its disk. k8s
  // WORKERS hold no data, but replacing every static worker because a
  // comment or a timing mark moved in worker-init.sh is churn: they ignore
  // their user data too, and are rebuilt instead through a replacementTrigger
  // carrying only their join target (the master they join, by id and
  // address, and the k3s version), which is what must still rebuild them.
  it.each(Object.keys(PROGRAMS))(
    '%s: every server-class resource ignores changes to its user data',
    async (file) => {
      const resources = await runProgram(file);
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length).toBeGreaterThan(0);
      for (const server of servers) {
        const input =
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES].userDataInput;
        // Non-vacuous: the input really is where this server's user data goes.
        expect(
          Object.keys((server.args ?? {}) as object),
          `${file}: ${server.type} "${server.name}" carries no ${input}`,
        ).toContain(input);
        const opts = (server.opts ?? {}) as { ignoreChanges?: string[] };
        expect(
          opts.ignoreChanges ?? [],
          `${file}: ${server.type} "${server.name}" would be replaced by a user-data change`,
        ).toContain(input);
      }
    },
  );

  // Same guard for the base image. Hetzner compose moved from the `docker-ce`
  // app image to plain Ubuntu (2026-11-04); an image change replaces a server,
  // and a compose server's database lives on its disk.
  it.each(Object.keys(PROGRAMS))(
    '%s: every server-class resource ignores changes to its base image',
    async (file) => {
      const resources = await runProgram(file);
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length).toBeGreaterThan(0);
      for (const server of servers) {
        const input =
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES].imageInput;
        // Non-vacuous: the input really is where this server's image goes.
        expect(
          Object.keys((server.args ?? {}) as object),
          `${file}: ${server.type} "${server.name}" carries no ${input}`,
        ).toContain(input);
        const opts = (server.opts ?? {}) as { ignoreChanges?: string[] };
        expect(
          opts.ignoreChanges ?? [],
          `${file}: ${server.type} "${server.name}" would be replaced by an image change`,
        ).toContain(input);
      }
    },
  );

  // Safety: an up never detaches a volume the CSI driver attached. Scaleway's
  // server lists its attached volumes in `additionalVolumeIds`, which the
  // provider's read fills from the live server and its update resets to the
  // program's value. No program sets it, so every up after a refresh sent the
  // root volume alone and Scaleway detached the database's PersistentVolume
  // (the 2026-11-27 resize scales, s3 and s4). Ignored, the up leaves it be.
  // Only Scaleway's server has the list (the census below), so only its
  // programs can break this.
  it.each(Object.keys(PROGRAMS).filter((f) => f.startsWith('scaleway-')))(
    '%s: every server-class resource leaves its attached volumes to the CSI driver',
    async (file) => {
      const resources = await runProgram(file);
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length).toBeGreaterThan(0);
      for (const server of servers) {
        const input = (
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES] as {
            attachedVolumesInput?: string;
          }
        ).attachedVolumesInput;
        expect(
          input,
          `${file}: ${server.type} "${server.name}" names no attached-volume list`,
        ).toBe('additionalVolumeIds');
        // The program never declares the list, so ignoring it hides nothing
        // the program means to change.
        expect(
          Object.keys((server.args ?? {}) as object),
          `${file}: ${server.type} "${server.name}" declares ${input}, which the CSI driver owns`,
        ).not.toContain(input);
        const opts = (server.opts ?? {}) as { ignoreChanges?: string[] };
        expect(
          opts.ignoreChanges ?? [],
          `${file}: ${server.type} "${server.name}" would detach a volume the CSI driver attached`,
        ).toContain(input);
      }
    },
  );

  // Safety: failover keeps every standby server at the size it runs, read
  // from the state by sizeInput (resize-stall.js serverSizesInState), and its
  // converge refuses a preview whose sizeInput changes (serverTypeChangeOf).
  // A program that put the size anywhere else would read as no size, and a
  // planned resize would slip past the refusal. Each role on its own type, so
  // a program that sized one role from another's type fails here too.
  const ROLE_SIZE = { master: 'masterServerType', db: 'dbServerType', worker: 'workerServerType' };
  const roleOfLabels = (labels: unknown): string | null => {
    if (Array.isArray(labels)) {
      const tag = labels.find((t) => typeof t === 'string' && t.startsWith('role:'));
      return tag ? tag.slice('role:'.length) : null;
    }
    return (labels as { role?: string } | null)?.role ?? null;
  };
  it.each(Object.keys(PROGRAMS))(
    "%s: every server-class resource sets its size in sizeInput, from its role's type",
    async (file) => {
      const k8s = file.endsWith('-k8s.js');
      const config = k8s
        ? {
            ...PROGRAMS[file].config,
            masterServerType: 'size-of-master',
            dbServerType: 'size-of-db',
            workerServerType: 'size-of-worker',
          }
        : { ...PROGRAMS[file].config, serverType: 'size-of-compose' };
      const resources = await runProgram(file, config);
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length).toBeGreaterThan(0);
      for (const server of servers) {
        const { sizeInput, labelsInput } =
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES];
        const args = server.args as Record<string, unknown>;
        const role = roleOfLabels(await settled(args[labelsInput]));
        const expected = k8s
          ? config[ROLE_SIZE[role as keyof typeof ROLE_SIZE]]
          : 'size-of-compose';
        expect(expected, `${file}: ${server.type} "${server.name}" has role ${role}`).toBeTruthy();
        expect(await settled(args[sizeInput]), `${file}: ${server.type} "${server.name}"`).toBe(
          expected,
        );
      }
    },
  );

  // Which server types name one, and why the rest need none: a list a new
  // provider has to take a side in. DigitalOcean's `volumeIds` and Linode's
  // `config` are Computed (terraform-provider-digitalocean resource_droplet.go,
  // terraform-provider-linode instance/schema_resource.go), so leaving them
  // out keeps what the driver attached; Hetzner and Vultr attach a volume
  // through the volume, never the server.
  it('only Scaleway servers carry an attached-volume list an up would reset', () => {
    const named = Object.entries(SERVER_RESOURCE_TYPES)
      .filter(([, t]) => (t as { attachedVolumesInput?: string }).attachedVolumesInput)
      .map(([token, t]) => [token, (t as { attachedVolumesInput?: string }).attachedVolumesInput]);
    expect(named).toEqual([['scaleway:instance/server:Server', 'additionalVolumeIds']]);
  });

  // Speed: DO's vendor cloud-init installs the Droplet Console agent, costing
  // 44-68s of first boot on every node. `dropletAgent: false` skips it. The
  // provider treats the field as create-only, so it is ignored on existing
  // droplets: a live droplet is never replaced to apply it.
  it.each(Object.keys(PROGRAMS).filter((f) => f.startsWith('digitalocean-')))(
    '%s: every droplet skips the DO agent and never replaces a live one for it',
    async (file) => {
      const resources = await runProgram(file);
      const droplets = resources.filter((r) => r.token === 'digitalocean:index/droplet:Droplet');
      expect(droplets.length).toBeGreaterThan(0);
      for (const d of droplets) {
        expect((d.args as { dropletAgent?: boolean }).dropletAgent, `${file}: ${d.name}`).toBe(
          false,
        );
        const opts = (d.opts ?? {}) as { ignoreChanges?: string[] };
        expect(opts.ignoreChanges ?? [], `${file}: ${d.name} would be replaced`).toContain(
          'dropletAgent',
        );
      }
    },
  );

  it.each(Object.keys(PROGRAMS).filter((f) => f.endsWith('-k8s.js')))(
    '%s: k8s workers are rebuilt by their join target, not their user data',
    async (file) => {
      const resources = await runProgram(file);
      const workers = resources.filter(
        (r) => r.token in SERVER_RESOURCE_TYPES && /^worker-/.test(r.name),
      );
      expect(workers.length, `${file} has no worker`).toBeGreaterThan(0);
      for (const w of workers) {
        const opts = (w.opts ?? {}) as {
          replacementTrigger?: { apply: (f: (v: string) => void) => unknown };
        };
        expect(opts.replacementTrigger, `${file}: worker "${w.name}"`).toBeTruthy();
        // The trigger is built from the master's id (the recorder prints a
        // resource output as `<name>.<property>`) and the k3s version.
        const trigger = await new Promise<string>((resolve) => {
          opts.replacementTrigger?.apply((v) => resolve(String(v)));
        });
        expect(trigger, `${file}: worker "${w.name}" trigger`).toContain('master=master.id@');
        expect(trigger, `${file}: worker "${w.name}" trigger`).toContain(`k3s=${k8s.k3sVersion}`);
      }
    },
  );

  // Reliability: a provider whose scale replaces workers
  // (BaseProvider.SCALE_REPLACES_WORKERS) builds each worker to be replaced
  // when its size changes, the old one deleted first, since the new one joins
  // under its node name, and only in the program a scale's up asks for
  // (`replaceWorkersOnSizeChange`): a deploy never retires a worker, so its
  // program must never replace one. Masters and db nodes, and every other
  // provider's servers, keep the in-place resize.
  // Why: docs/decisions/2026-12-06-vultr-scale-replaces-each-worker-instead-of-resizing-it.md
  it.each(
    Object.keys(PROGRAMS).flatMap((file) => [
      [file, true],
      [file, false],
    ]),
  )(
    "%s (a scale's up: %s): a size change replaces only the workers of a provider whose scale replaces them",
    async (file, scaleUp) => {
      const replaces =
        scaleUp &&
        file.endsWith('-k8s.js') &&
        getProviderClass(file.split('-')[0]).SCALE_REPLACES_WORKERS;
      const resources = await runProgram(file, {
        ...PROGRAMS[file].config,
        replaceWorkersOnSizeChange: scaleUp,
      });
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length).toBeGreaterThan(0);
      for (const server of servers) {
        const { sizeInput } =
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES];
        const opts = (server.opts ?? {}) as {
          replaceOnChanges?: string[];
          deleteBeforeReplace?: boolean;
        };
        const at = `${file}: ${server.type} "${server.name}"`;
        if (replaces && /^worker-/.test(server.name)) {
          expect(opts.replaceOnChanges, at).toEqual([sizeInput]);
          expect(opts.deleteBeforeReplace, at).toBe(true);
        } else {
          expect(opts, at).not.toHaveProperty('replaceOnChanges');
          if (file.startsWith('vultr-')) expect(opts, at).not.toHaveProperty('deleteBeforeReplace');
        }
      }
    },
  );

  it('Vultr is the one provider whose scale replaces workers', () => {
    expect(
      Object.keys(PROVIDERS).filter((id) => getProviderClass(id).SCALE_REPLACES_WORKERS),
    ).toEqual(['vultr']);
  });

  // Speed: Hetzner workers have a static master address, so nothing they are
  // built from needs the master to exist. A trigger built from master.id does:
  // the SDK resolves it before it registers the worker, and that alone took
  // Hetzner k8s infra from 72-124 s to 358-788 s (ff9a3a00, 2026-11-04). A
  // first deploy has no worker to protect, and a trigger that arrives on the
  // second deploy replaces nothing but counts from then on (proved on real
  // Pulumi, 2026-11-05: 7 of 7 transitions), so it waits for a token to replay.
  // A first deploy still has a token, the derived one: only a replayed token
  // says there is a cluster to protect. Linode's workers take a fixed VPC
  // address too (10.0.1.2 for the master), so the same holds there.
  // Each with the input its worker boot script rides in.
  const START_WITH_MASTER = [
    ['hetzner-k8s.js', 'userData'],
    ['linode-k8s.js', 'metadatas'],
  ];
  it.each(START_WITH_MASTER)(
    '%s: a first deploy starts its workers with the master, not after it',
    async (file, scriptInput) => {
      const fresh = {
        ...PROGRAMS[file].config,
        k3sToken: 'derived-token',
        k3sTokenReplayed: false,
      };
      const resources = await runProgram(file, fresh);
      const workers = resources.filter(
        (r) => r.token in SERVER_RESOURCE_TYPES && /^worker-/.test(r.name),
      );
      expect(workers).toHaveLength(2);
      for (const w of workers) {
        const opts = (w.opts ?? {}) as { replacementTrigger?: unknown; dependsOn?: unknown };
        expect(opts, `worker "${w.name}"`).not.toHaveProperty('replacementTrigger');
        expect(String(JSON.stringify(opts.dependsOn)), `worker "${w.name}"`).not.toContain(
          'master',
        );
        // The recorder prints a resource output as `<name>.<property>`. User data
        // is a rendered script, whose own text may say "master." in a comment.
        const { [scriptInput]: _script, ...inputs } = w.args as Record<string, unknown>;
        expect(JSON.stringify(inputs), `worker "${w.name}" inputs`).not.toContain('master.');
      }
    },
  );

  // Speed: a scale or failover resizes the db and workers alongside the
  // master. converge-cluster.js refuses any plan that replaces the master, so
  // there the master's id and private address cannot change during the up, and
  // it hands the program both as prior state records them (`priorMaster`).
  // Built from the live master instead, every worker (and DO's db) waits for
  // the master's own update to finish: a Linode k8s scale held its worker 7
  // minutes behind the master's resize (2026-11-08, scale 872 s). The trigger
  // keeps the value state already holds, so it replaces nothing and still
  // counts (proved on real Pulumi, 2026-11-08).
  const K8S = [
    'hetzner-k8s.js',
    'linode-k8s.js',
    'digitalocean-k8s.js',
    'vultr-k8s.js',
    'scaleway-k8s.js',
  ];
  // DigitalOcean, Vultr and Scaleway pin no private address, so on a deploy
  // the db and workers are rendered from the master's own, and wait for it.
  const WAIT_ON_MASTER_ADDRESS = ['digitalocean-k8s.js', 'vultr-k8s.js', 'scaleway-k8s.js'];

  // A new k8s program lands in one of the two first-deploy rules, or this fails.
  it('every k8s program is in exactly one first-deploy list', () => {
    const programs = Object.keys(PROGRAMS).filter((f) => f.endsWith('-k8s.js'));
    expect([...START_WITH_MASTER.map(([f]) => f), ...WAIT_ON_MASTER_ADDRESS].sort()).toEqual(
      programs.sort(),
    );
  });
  const PRIOR = { id: '5000001', privateIp: '10.0.1.2' };

  /** What a node is built from, as `<resource>.<property>` refs and plain text. */
  async function builtFrom(node: { args: unknown; opts?: unknown }) {
    const out: string[] = [];
    const walk = async (v: unknown): Promise<void> => {
      if (pulumi.Output.isInstance(v)) {
        const value = await new Promise((resolve) =>
          (v as pulumi.Output<unknown>).apply((x) => {
            resolve(x);
            return x;
          }),
        );
        return walk(value);
      }
      // A recorder output: an inert value that prints as `<name>.<property>`.
      if (v && typeof v === 'object' && Object.keys(v).join() === 'apply,toString') {
        out.push(String(v));
        return;
      }
      if (Array.isArray(v)) {
        for (const x of v) await walk(x);
        return;
      }
      if (v && typeof v === 'object') {
        for (const x of Object.values(v)) await walk(x);
        return;
      }
      out.push(String(v));
    };
    await walk(node.args);
    const opts = (node.opts ?? {}) as { replacementTrigger?: unknown; dependsOn?: unknown[] };
    await walk(opts.replacementTrigger);
    // A recorder resource has no own keys: name it by its urn.
    for (const dep of opts.dependsOn ?? []) out.push(String((dep as { urn: unknown }).urn));
    return out.join('\n');
  }
  const MASTER_REF =
    /\bmaster\.(id|urn|ipv4AddressPrivate|ipv4Address|ipAddress|internalIp|mainIp|privateIps)\b/;

  it.each(K8S)(
    '%s: a scale or failover resizes its db and workers alongside the master',
    async (file) => {
      const { config } = PROGRAMS[file];
      const nodesOf = (resources: Awaited<ReturnType<typeof runProgram>>) =>
        resources.filter((r) => r.token in SERVER_RESOURCE_TYPES && /^(worker-|db$)/.test(r.name));

      const converged = nodesOf(await runProgram(file, { ...config, priorMaster: PRIOR }));
      expect(converged.filter((n) => n.name.startsWith('worker-'))).toHaveLength(2);
      for (const node of converged) {
        const from = await builtFrom(node);
        expect(from, `${file}: ${node.name} waits on the master`).not.toMatch(MASTER_REF);
        if (node.name.startsWith('worker-')) {
          expect(from, `${file}: ${node.name} trigger`).toContain(`master=${PRIOR.id}@`);
        }
      }

      // Non-vacuous: a deploy (no priorMaster) still builds every worker's
      // trigger from the live master, and DO's, Vultr's and Scaleway's db and
      // workers its address.
      const deployed = nodesOf(await runProgram(file));
      for (const node of deployed) {
        if (node.name === 'db' && !WAIT_ON_MASTER_ADDRESS.includes(file)) continue;
        expect(await builtFrom(node), `${file}: ${node.name}`).toMatch(MASTER_REF);
      }
    },
  );

  it.each(K8S)('%s: exports the master id converge-cluster reads back', async (file) => {
    const { builder, config } = PROGRAMS[file];
    const mod = await import(`../../../src/lib/iac/programs/${file}`);
    const outputs = await mod[builder](config)();
    expect(String(outputs.masterId)).toBe('master.id');
    expect(outputs.masterPrivateIp).toBeDefined();
  });

  it.each(WAIT_ON_MASTER_ADDRESS)(
    '%s: a first deploy keeps the trigger, its workers wait on the master anyway',
    async (file) => {
      const fresh = {
        ...PROGRAMS[file].config,
        k3sToken: 'derived-token',
        k3sTokenReplayed: false,
      };
      const resources = await runProgram(file, fresh);
      const workers = resources.filter(
        (r) => r.token in SERVER_RESOURCE_TYPES && /^worker-/.test(r.name),
      );
      expect(workers.length).toBeGreaterThan(0);
      for (const w of workers) {
        expect(w.opts, `worker "${w.name}"`).toHaveProperty('replacementTrigger');
        // Leaving the trigger out would gain nothing: the worker is built
        // from the live master's address all the same.
        expect(await builtFrom(w), `worker "${w.name}"`).toMatch(MASTER_REF);
      }
    },
  );

  it.each(Object.keys(PROGRAMS))(
    '%s: every VM-shaped class is a known server class',
    async (file) => {
      const resources = await runProgram(file);
      const unknown = resources
        .filter((r) => VM_CLASS.test(r.type.split('.').pop() as string))
        .filter((r) => !(r.token in SERVER_RESOURCE_TYPES))
        .map((r) => r.token);
      expect(unknown, 'add these to SERVER_RESOURCE_TYPES in create-timeout.js').toEqual([]);
    },
  );
});

/**
 * Census: every registered provider declares the server type its IaC programs
 * create (SERVER_RESOURCE_TYPE, providers/base.js), and it is that type.
 *
 * The e2e deploy budget takes the provider's server create out of a deploy's
 * time, finding it among the per-resource timings by this declaration
 * (tests/e2e/utils/deploy-time.js). A declaration that named the wrong type
 * would find no server create, and the check would fail every cold deploy of
 * that provider; one that named a non-server type would take the wrong wait
 * out. So each provider's programs run on the recorder as above, and the
 * server class they build must be exactly the one declared.
 */
describe('every provider declares the server type its programs create (census)', () => {
  const providers = Object.keys(PROVIDERS).sort();
  const programsOf = (provider: string) =>
    Object.keys(PROGRAMS).filter((file) => file.startsWith(`${provider}-`));

  it.each(providers)('%s declares a known server class', (provider) => {
    const declared = getProviderClass(provider).SERVER_RESOURCE_TYPE;
    expect(Object.keys(SERVER_RESOURCE_TYPES), `${provider}.SERVER_RESOURCE_TYPE`).toContain(
      declared,
    );
  });

  it.each(providers)('%s has a program for every mode it supports', (provider) => {
    const tiers = getProviderClass(provider).SUPPORTED_TIERS;
    expect(tiers.length).toBeGreaterThan(0);
    const files = programsOf(provider);
    if (tiers.some((t) => t.startsWith('compose')))
      expect(files).toContain(`${provider}-compose.js`);
    if (tiers.some((t) => t.startsWith('k8s'))) expect(files).toContain(`${provider}-k8s.js`);
  });

  it.each(providers)(
    '%s: every one of its programs builds its servers as the declared type, and no other',
    async (provider) => {
      const declared = getProviderClass(provider).SERVER_RESOURCE_TYPE;
      const files = programsOf(provider);
      expect(files.length, `${provider} has no program`).toBeGreaterThan(0);
      for (const file of files) {
        const resources = await runProgram(file);
        const servers = resources.filter(
          (r) =>
            r.token in SERVER_RESOURCE_TYPES || VM_CLASS.test(r.type.split('.').pop() as string),
        );
        expect(servers.length, `${file} registered no server`).toBeGreaterThan(0);
        expect([...new Set(servers.map((r) => r.token))], file).toEqual([declared]);
      }
    },
  );

  it.each(providers)(
    "%s: a server create's timing line is what the deploy budget reads as the provider's wait",
    (provider) => {
      const declared = getProviderClass(provider).SERVER_RESOURCE_TYPE;
      const timed: string[] = [];
      const timer = createResourceTimer({
        stem: 'deploy.k3s.primary.iac.upStack',
        now: () => 0,
        record: (name) => timed.push(name),
      });
      // The declared server, and a resource of another type beside it.
      timer.begin();
      for (const [type, name] of [
        [declared, 'master'],
        ['pulumi:providers:cloud', 'default'],
      ]) {
        const urn = `urn:pulumi:e-primary::p::${type}::${name}`;
        timer.onEvent({ resourcePreEvent: { metadata: { op: 'create', urn, type } } });
        timer.onEvent({ resOutputsEvent: { metadata: { op: 'create', urn, type } } });
      }
      const pattern = serverCreatePattern(provider);
      expect(timed.filter((l) => pattern.test(l))).toEqual([
        expect.stringMatching(/^deploy\.k3s\.primary\.iac\.upStack\.resource\.\w+\.master$/),
      ]);
      // Non-vacuous: the other resource was timed too, and is not matched.
      expect(timed).toContain('deploy.k3s.primary.iac.upStack.resource.cloud.default');
    },
  );
});

// The resize stall watch (lib/iac/resize-stall.js) finds a resize by the
// plan input of a watched provider's server, and names the server by its
// label and role, as the programs set them. A program whose servers carried
// the plan elsewhere would leave every stall unwatched.
const WATCHED = Object.keys(PROGRAMS).filter(
  (file) => 'planInput' in (getProviderClass(file.split('-')[0]).RESIZE_STALL_WATCH as object),
);

describe('the resize stall watch sees every resize of a watched provider (census)', () => {
  it('some program is watched', () => {
    expect(WATCHED).toEqual(['vultr-compose.js', 'vultr-k8s.js']);
  });

  it.each(WATCHED)(
    '%s: every server-class resource sets the plan input, and a change of it reads as a named resize',
    async (file) => {
      const Provider = getProviderClass(file.split('-')[0]);
      const { planInput, publicIpOutput } = Provider.RESIZE_STALL_WATCH as {
        planInput: string;
        publicIpOutput: string;
      };
      const resources = await runProgram(file);
      const servers = resources.filter((r) => r.token in SERVER_RESOURCE_TYPES);
      expect(servers.length, `${file} registered no server-class resource`).toBeGreaterThan(0);
      for (const server of servers) {
        const args = server.args as Record<string, unknown>;
        const inputs = Object.fromEntries(
          await Promise.all(Object.entries(args).map(async ([k, v]) => [k, await settled(v)])),
        );
        expect(inputs[planInput], `${file}: ${server.type} "${server.name}"`).toEqual(
          expect.any(String),
        );
        const urn = `urn:pulumi:e::p::${server.token}::${server.name}`;
        const resize = resizeOf(
          {
            op: 'update',
            urn,
            type: server.token,
            old: { id: 'id-1', inputs, outputs: { ...inputs, [publicIpOutput]: '192.0.2.7' } },
            new: { inputs: { ...inputs, [planInput]: `${inputs[planInput]}-bigger` } },
          },
          { serverType: Provider.SERVER_RESOURCE_TYPE, planInput, publicIpOutput },
        );
        expect(resize, `${file}: ${server.type} "${server.name}"`).not.toBeNull();
        const { nameInput } =
          SERVER_RESOURCE_TYPES[server.token as keyof typeof SERVER_RESOURCE_TYPES];
        expect(resize?.name).toBe(inputs[nameInput]);
        expect(resize?.publicIp).toBe('192.0.2.7');
        // A k8s node is named by its role: the message says what being off means.
        if (file.endsWith('-k8s.js')) {
          expect(resize?.role, `${file}: "${server.name}"`).toMatch(/^(master|db|worker)$/);
        }
      }
    },
  );
});
