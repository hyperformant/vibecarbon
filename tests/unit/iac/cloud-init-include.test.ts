/**
 * `loadCloudInit()` include-directive resolution.
 *
 * The three Hetzner k3s role scripts (master/database/worker) each carry a
 * block that must be IDENTICAL across all three — the containerd registry
 * mirror already is, by hand-copied duplication, with a comment conceding
 * that "extracting a shared snippet would require restructuring the
 * renderScript() pipeline".
 *
 * The private-NIC guard (RCA 2026-08-05) is ~150 lines of that same
 * three-way-identical shape, which is too much to keep in sync by hand. So
 * loadCloudInit() now resolves a `# @include <file>` directive at load time.
 * Doing it in loadCloudInit — rather than as a renderScript var — is the
 * whole point: EVERY consumer of these templates goes through loadCloudInit
 * (hetzner-k8s.js's Pulumi render, the HetznerProvider/DigitalOceanProvider
 * user-data statics, and renderCarbonAutoscalerConfig's node template), so
 * no call site can forget to supply it. A `${placeholder}` would have to be
 * plumbed to each one, and the one that forgot would ship a literal
 * `${private_ip}` into a `set -u` script — a fatal unbound-variable abort on
 * a node nobody is watching.
 */
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CLOUD_INIT_DIR,
  EMBEDDED_CSI_MANIFESTS,
  loadCloudInit,
  resolveIncludes,
} from '../../../src/lib/iac/cloud-init.js';
import { bootScriptFiles, k8sBootScripts } from '../../_shared/k3s-boot-scripts.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = createTempDir('vc-cloud-init-');
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe('loadCloudInit include directive', () => {
  it("replaces a `# @include <file>` line with that file's contents", () => {
    const dir = scratch();
    writeFileSync(join(dir, 'snippet.sh'), 'echo shared\n');
    writeFileSync(join(dir, 'role.sh'), 'echo before\n# @include snippet.sh\necho after\n');
    expect(resolveIncludes('role.sh', dir)).toBe('echo before\necho shared\necho after\n');
  });

  it('resolves every occurrence, not just the first', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'snippet.sh'), 'X\n');
    writeFileSync(join(dir, 'role.sh'), '# @include snippet.sh\nmid\n# @include snippet.sh\n');
    expect(resolveIncludes('role.sh', dir)).toBe('X\nmid\nX\n');
  });

  it('tolerates a missing trailing newline in the included snippet (no line-joining)', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'snippet.sh'), 'X');
    writeFileSync(join(dir, 'role.sh'), '# @include snippet.sh\nafter\n');
    expect(resolveIncludes('role.sh', dir)).toBe('X\nafter\n');
  });

  it('throws naming both files when the included snippet does not exist', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'role.sh'), '# @include nope.sh\n');
    expect(() => resolveIncludes('role.sh', dir)).toThrow(/nope\.sh/);
    expect(() => resolveIncludes('role.sh', dir)).toThrow(/role\.sh/);
  });

  it('rejects a directive that escapes the cloud-init directory (path traversal)', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'role.sh'), '# @include ../../../etc/passwd\n');
    // SECURITY: the directive is repo-authored, not user input, but a
    // basename-only contract keeps it that way by construction.
    expect(() => resolveIncludes('role.sh', dir)).toThrow(/basename|traversal|invalid/i);
  });

  it('leaves a script with no directive byte-identical', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'role.sh'), '#!/bin/bash\necho hi\n');
    expect(resolveIncludes('role.sh', dir)).toBe('#!/bin/bash\necho hi\n');
  });

  it('every shipped k3s template loads with all directives resolved', () => {
    const scripts = bootScriptFiles();
    expect(scripts).toHaveLength(10);
    for (const name of scripts) {
      expect(loadCloudInit(name), name).not.toMatch(/^#\s*@include\b/m);
    }
    const workers = scripts.filter((name) => name.endsWith('worker-init.sh'));
    expect(workers).toHaveLength(5);
    for (const name of workers) {
      expect(loadCloudInit(name, { role: 'db' }), name).not.toMatch(/^#\s*@include\b/m);
    }
  });

  it('omit drops a directive and the blank line after it, and refuses one that is not there', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'role.sh'), 'a\n# @include skip.sh\n\nb\n# @include keep.sh\n');
    writeFileSync(join(dir, 'skip.sh'), 'SKIPPED\n');
    writeFileSync(join(dir, 'keep.sh'), 'kept\n');
    expect(resolveIncludes('role.sh', dir, { omit: ['skip.sh'] })).toBe('a\nb\nkept\n');
    expect(() => resolveIncludes('role.sh', dir, { omit: ['gone.sh'] })).toThrow(
      /no @include gone\.sh/,
    );
  });
});

/**
 * Census: every boot script includes each shared snippet its role needs, once,
 * and carries no hand copy of one. The scripts come from the directory and
 * their roles from the providers (k8sBootScripts), so a new script or provider
 * is checked the day it lands, and a new include has to be given a row here.
 */
describe('shared snippets census', async () => {
  const EVERY_SCRIPT = [
    '_boot-preamble.sh',
    // The cloud firewall is a node's one filter on every provider; where the
    // image has no ufw the snippet does nothing.
    '_host-firewall-off.sh',
    '_container-signals.sh',
    '_stable-flowlabel.sh',
    // registries.yaml, and the one k3s install with its retries.
    '_k3s-registries.sh',
    '_k3s-install.sh',
  ];
  const BY_ROLE = {
    master: ['_k3s-ready-wait.sh', '_csi-image-mirror.sh'],
    // The db node boots the worker script, minus the host reporter
    // (AGENT_ROLES in cloud-init.js).
    worker: ['_master-api-wait.sh', '_host-reporter.sh'],
  };
  // Provider facts: how a node of each provider finds its own addresses and id.
  // Hetzner attaches the private network after boot, so its scripts wait for
  // the interface themselves and install the guard that keeps its address.
  // Its image re-reads the network settings at every boot, racing the public
  // NIC's rename, so its scripts tell cloud-init to read them once.
  const BY_PROVIDER: Record<string, string[]> = {
    hetzner: ['_hetzner-node-ips.sh', '_private-net-guard.sh', '_hetzner-network-once.sh'],
    digitalocean: ['_do-metadata.sh'],
    linode: ['_linode-metadata.sh'],
    vultr: ['_vultr-metadata.sh'],
    scaleway: ['_scaleway-metadata.sh'],
  };
  // Hetzner's Floating IP is the one ingress address a node is not given by
  // its provider's own network config (Linode's reserved IP and Scaleway's
  // flexible IP are the instance's public address; DigitalOcean and Vultr
  // have none), so only its master binds one.
  const MASTER_BY_PROVIDER: Record<string, string[]> = {
    hetzner: ['_hetzner-floating-ip.sh'],
  };
  const boot = await k8sBootScripts();
  const rows = bootScriptFiles().map((file) => {
    const owners = boot.filter(({ files }) => files.includes(file));
    const kind = owners.some(({ role }) => role === 'master') ? 'master' : 'worker';
    const provider = owners[0]?.provider ?? '';
    return {
      file,
      owners,
      needs: [
        ...EVERY_SCRIPT,
        ...BY_ROLE[kind],
        ...(BY_PROVIDER[provider] ?? []),
        ...(kind === 'master' ? (MASTER_BY_PROVIDER[provider] ?? []) : []),
      ],
    };
  });

  it('walks every script in the directory, each booted by one provider', () => {
    expect(rows).toHaveLength(10);
    for (const { file, owners } of rows) {
      expect(owners.length, `${file}: no provider boots it`).toBeGreaterThan(0);
      expect(new Set(owners.map(({ provider }) => provider)).size, file).toBe(1);
      expect(Object.keys(BY_PROVIDER), file).toContain(owners[0].provider);
    }
  });

  it.each(rows)('$file includes exactly the snippets its role needs', ({ file, needs }) => {
    const included = [
      ...readRepoFile('carbon/cloud-init/k3s', file).matchAll(/^# @include (\S+)$/gm),
    ].map(([, snippet]) => snippet);
    expect(included.sort()).toEqual([...needs].sort());
    // Once each, and no second copy pasted in by hand.
    const loaded = loadCloudInit(file);
    for (const snippet of needs) {
      const body = readRepoFile('carbon/cloud-init/k3s', snippet).replace(/\n$/, '');
      expect(loaded.split(body).length - 1, `${file}: copies of ${snippet}`).toBe(1);
    }
  });

  it('every snippet in the directory is one a script includes, or a manifest a master carries', () => {
    const embedded = Object.values(EMBEDDED_CSI_MANIFESTS).map(({ file }) => file);
    const snippets = readdirSync(CLOUD_INIT_DIR).filter((f) => f.startsWith('_'));
    const needed = new Set(rows.flatMap(({ needs }) => needs));
    expect(snippets.filter((f) => !needed.has(f) && !embedded.includes(f))).toEqual([]);
  });
});

describe('loadCloudInit roles', () => {
  const DB_FLAGS = [
    '--node-label="dedicated=db"',
    '--node-label="node-pool=db-pool"',
    '--node-taint="dedicated=db:NoSchedule"',
  ];

  it.each([
    'worker-init.sh',
    'do-worker-init.sh',
    'linode-worker-init.sh',
    'vultr-worker-init.sh',
    'scaleway-worker-init.sh',
  ])(
    '%s: the worker load fills every role slot with the worker, the db load with the db node',
    (name) => {
      const worker = loadCloudInit(name);
      const db = loadCloudInit(name, { role: 'db' });
      for (const text of [worker, db]) expect(text).not.toMatch(/@\{/);
      for (const flag of DB_FLAGS) {
        expect(worker).not.toContain(flag);
        expect(db).toContain(flag);
      }
      // The db flags end the k3s agent's argument list.
      expect(db).toMatch(/--node-taint="dedicated=db:NoSchedule"\n/);
      expect(worker).toContain('echo "k3s worker installation complete!"');
      expect(db).toContain('echo "k3s database node installation complete!"');
      // The host reporter reaches the db node over SSH (prePullImages), so
      // its user data leaves the snippet out, and only that.
      expect(worker).toContain('vibecarbon-host-reporter.path');
      expect(db).not.toContain('vibecarbon-host-reporter.path');
    },
  );

  it('refuses a template without role slots as the db node, and an unknown role', () => {
    // A master script has neither the slots nor the reporter include the db
    // role drops; whichever check runs first names the script.
    expect(() => loadCloudInit('master-init.sh', { role: 'db' })).toThrow(/"master-init\.sh"/);
    expect(() => loadCloudInit('worker-init.sh', { role: 'nope' as 'db' })).toThrow(
      /unknown role "nope"/,
    );
  });
});
