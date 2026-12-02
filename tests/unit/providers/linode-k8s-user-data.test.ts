/**
 * LinodeProvider.getK8s{Master,Worker,Db}UserData render the
 * carbon/cloud-init/k3s/linode-{master,worker,db}-init.sh templates.
 * Mirrors digitalocean-k8s-user-data.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { csiImageRewriteVars, loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const masterVars = {
  k3s_version: 'v1.37.2+k3s1',
  k3s_token: 'deadbeefcafe1234567890abcdef',
  project_tag: 'project:quorum',
};
const agentVars = {
  k3s_version: 'v1.37.2+k3s1',
  k3s_token: 'deadbeefcafe1234567890abcdef',
  master_ip: '10.0.1.2',
};

function templatePlaceholders(source: string): string[] {
  return [...new Set([...source.matchAll(/\$\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))].sort();
}

const CSI_URL =
  'https://github.com/linode/linode-blockstorage-csi-driver/releases/download/v1.1.5/linode-blockstorage-csi-driver-v1.1.5.yaml';

const roles = [
  ['master', masterVars, (v: typeof masterVars) => LinodeProvider.getK8sMasterUserData(v)],
  ['worker', agentVars, (v: typeof agentVars) => LinodeProvider.getK8sWorkerUserData(v)],
  ['db', agentVars, (v: typeof agentVars) => LinodeProvider.getK8sDbUserData(v)],
] as const;

describe('LinodeProvider k8s user-data statics', () => {
  it.each(roles)('%s: placeholder set is exactly the documented vars', (role, vars) => {
    // The db node loads the worker script as the db role.
    const raw =
      role === 'db'
        ? loadCloudInit('linode-worker-init.sh', { role: 'db' })
        : loadCloudInit(`linode-${role}-init.sh`);
    // The master's static adds the CSI install's image rewrites itself.
    const added = role === 'master' ? Object.keys(csiImageRewriteVars('linode')) : [];
    expect(templatePlaceholders(raw)).toEqual([...Object.keys(vars), ...added].sort());
  });

  it.each(roles)('%s: renders with no placeholder left', async (_role, vars, render) => {
    const rendered = await (render as (v: unknown) => Promise<string>)(vars);
    expect(rendered).not.toMatch(/\$\{(k3s_|linode_|master_|project_)/);
    expect(rendered).not.toMatch(/\$\{[a-zA-Z0-9_]+\}/);
  });

  it.each(roles)(
    '%s: identity comes from the Linode metadata token flow',
    async (_r, vars, render) => {
      const rendered = await (render as (v: unknown) => Promise<string>)(vars);
      expect(rendered).toContain(
        '-X PUT -H "Metadata-Token-Expiry-Seconds: 3600" http://169.254.169.254/v1/token',
      );
      expect(rendered).toContain('fetch_metadata "instance"');
      expect(rendered).toContain('fetch_metadata "network"');
      expect(rendered).toContain('FATAL: could not determine');
      expect(rendered).toContain('--kubelet-arg="provider-id=linode://$NODE_ID"');
      expect(rendered).toContain('--flannel-iface "eth1"');
      expect(rendered).toContain('--node-ip "$PRIVATE_IP"');
      expect(rendered).toContain('--node-external-ip "$PUBLIC_IP"');
      expect(rendered).not.toContain('--disable-cloud-controller');
      expect(rendered).not.toContain('cloud-provider=external');
      expect(rendered).not.toMatch(/digitalocean|hetzner|hcloud|droplet/i);
    },
  );

  // Linode boots every image as `localhost`, and k3s names the node after the
  // hostname: live 2026-11-08, all three nodes registered as one node
  // "localhost" and the master's k3s crash-looped. Run the script's own
  // identity block against a fake metadata service.
  describe.each(roles)('%s: names the host after its Linode label', (_role, vars, render) => {
    const run = async (label: string) => {
      const rendered = await (render as (v: unknown) => Promise<string>)(vars);
      const start = rendered.indexOf('METADATA_TOKEN=""');
      const endMarker = 'echo "Node name: $NODE_NAME"';
      const end = rendered.indexOf(endMarker);
      expect(start, 'identity block start').toBeGreaterThan(-1);
      expect(end, 'identity block end').toBeGreaterThan(start);
      const dir = createTempDir('vc-linode-hostname-');
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'curl'),
        [
          '#!/bin/sh',
          'for a in "$@"; do last="$a"; done',
          'case "$last" in',
          '  */v1/token) echo tok ;;',
          `  */v1/instance) printf 'id: 42\\nlabel: %s\\nregion: us-iad\\n' "$FAKE_LABEL" ;;`,
          "  */v1/network) printf 'ipv4.public: 203.0.113.7/32\\nipv4.vpc: 10.0.1.10/32\\n' ;;",
          'esac',
        ].join('\n'),
        { mode: 0o755 },
      );
      writeFileSync(join(bin, 'hostnamectl'), '#!/bin/sh\necho "$@" >> "$HOSTNAME_LOG"\n', {
        mode: 0o755,
      });
      const log = join(dir, 'hostnamectl.log');
      const result = spawnSync('bash', ['-c', rendered.slice(start, end + endMarker.length)], {
        env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_LABEL: label, HOSTNAME_LOG: log },
        encoding: 'utf8',
        timeout: 20_000,
      });
      const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
      rmSync(dir, { recursive: true, force: true });
      return { status: result.status, stdout: result.stdout, calls };
    };

    it('sets the hostname to a valid label', async () => {
      const label = 'testapp-k8s-ha-1794098138605-8q2aul-l4-primary-ca-0a1b2c3d';
      const { status, calls } = await run(label);
      expect(status).toBe(0);
      expect(calls.trim()).toBe(`set-hostname ${label}`);
    });

    it.each([
      ['64 characters', 'a'.repeat(64)],
      ['upper case', 'Testapp-master'],
      ['an underscore', 'testapp_master'],
      ['empty', ''],
    ])('refuses a label with %s and sets nothing', async (_why, label) => {
      const { status, stdout, calls } = await run(label);
      expect(status).toBe(1);
      expect(stdout).toContain('FATAL');
      expect(calls).toBe('');
    });
  });

  it('master: applies the pinned CSI asset and the tagged StorageClass, and creates no Secret', async () => {
    const rendered = await LinodeProvider.getK8sMasterUserData(masterVars);
    // The CLI hands the Linode token to the cluster (applyCloudSecrets).
    expect(rendered).not.toContain('create secret');
    expect(rendered).toContain('--agent-token "deadbeefcafe1234567890abcdef"');
    // Commands only: the comment above the install says why there is no --token.
    const commands = rendered.split('\n').filter((line) => !line.trimStart().startsWith('#'));
    expect(commands.join('\n')).not.toMatch(/--token\b/);
    // Downloaded with its images rewritten onto the mirrors, then applied.
    expect(rendered).toContain(`csi_fetch_mirrored ${CSI_URL} /root/csi-driver.yaml`);
    expect(rendered).toContain('&& kubectl apply -f /root/csi-driver.yaml; then');
    expect(rendered).not.toContain(`kubectl apply -f ${CSI_URL}`);
    expect(rendered).toContain('name: linode-block-storage-vibecarbon');
    expect(rendered).toContain('provisioner: linodebs.csi.linode.com');
    expect(rendered).toContain('reclaimPolicy: Delete');
    expect(rendered).toContain('allowVolumeExpansion: true');
    expect(rendered).toContain('volumeBindingMode: WaitForFirstConsumer');
    expect(rendered).toContain('linodebs.csi.linode.com/volumeTags: "project:quorum"');
    expect(rendered).toContain('--advertise-address "$PRIVATE_IP"');
    // the marker comes after the StorageClass
    expect(rendered.indexOf('touch /tmp/k3s-ready')).toBeGreaterThan(
      rendered.indexOf('linode-block-storage-vibecarbon'),
    );
  });

  it('master mirrors its own private IP, agents mirror the master', async () => {
    const master = await LinodeProvider.getK8sMasterUserData(masterVars);
    // The registries.yaml snippet mirrors $REGISTRY_IP:5000.
    expect(master).toContain('REGISTRY_IP="$PRIVATE_IP"\n');
    for (const render of ['getK8sWorkerUserData', 'getK8sDbUserData'] as const) {
      const rendered = await LinodeProvider[render](agentVars);
      expect(rendered).toContain('REGISTRY_IP="10.0.1.2"\n');
      expect(rendered).toContain('K3S_URL="https://10.0.1.2:6443"');
    }
  });

  it('db: pins the dedicated=db label and taint', async () => {
    const rendered = await LinodeProvider.getK8sDbUserData(agentVars);
    expect(rendered).toContain('--node-label="dedicated=db"');
    expect(rendered).toContain('--node-taint="dedicated=db:NoSchedule"');
  });

  it('both templates and the db render are pure ASCII', async () => {
    // Loaded, so every include a node runs is read with its script.
    const texts = ['master', 'worker'].map((role) => loadCloudInit(`linode-${role}-init.sh`));
    texts.push(await LinodeProvider.getK8sDbUserData(agentVars));
    for (const text of texts) {
      expect([...text].every((ch) => (ch.codePointAt(0) ?? 0) <= 0x7f)).toBe(true);
    }
  });
});
