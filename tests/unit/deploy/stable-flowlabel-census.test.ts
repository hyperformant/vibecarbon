/**
 * Every node we boot sets net.core.txrehash=0 before it downloads anything, so
 * a socket's IPv6 flow label never changes mid-connection (Linux rehashes on
 * duplicate data, the new label sent our ACKs to a CDN server without the
 * connection, and pulls reset; the value is copied into each socket at
 * creation). It must precede the first download on every node class: compose
 * servers (bootcmd, ahead of the Docker install) and the k3s master, db,
 * static and autoscaled workers (the shared snippet, ahead of the k3s
 * install). So this walks every k3s boot script and every provider's compose
 * user data; docker-daemon-config-census.test.ts proves each compose program
 * hands its servers exactly getComposeUserData's text. Servers older than
 * v0.54.1 get it on every deploy (stable-flowlabel-deploy-census.test.ts).
 * Why: docs/decisions/2026-11-14-a-stable-ipv6-flow-label-stops-pull-resets.md
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { renderCarbonAutoscalerConfig } from '../../../src/lib/deploy/k8s/k3s.js';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const K3S_DIR = join(REPO_ROOT, 'carbon', 'cloud-init', 'k3s');
const SNIPPET = readFileSync(join(K3S_DIR, '_stable-flowlabel.sh'), 'utf-8');
const SYSCTL_WRITE = 'sysctl -q -w net.core.txrehash=0';
const SYSCTL_FILE = '/etc/sysctl.d/99-vibecarbon-stable-flowlabel.conf';
const SYSCTL_LINE = 'net.core.txrehash = 0';

// `_`-prefixed files are fragments spliced in by loadCloudInit's include.
const entrypoints = readdirSync(K3S_DIR)
  .filter((n) => n.endsWith('.sh') && !n.startsWith('_'))
  .sort();

type CloudConfig = {
  bootcmd?: unknown[];
  write_files?: Array<{ path?: string; content?: string }>;
  runcmd?: unknown[];
};

function commandText(entry: unknown): string {
  return Array.isArray(entry) ? entry.map(String).join(' ') : String(entry);
}

describe('stable flow label: every k3s node sets it before the k3s install', () => {
  it('walks every k3s boot script (never vacuously green)', () => {
    // master and worker for Hetzner, DigitalOcean and Linode; each db node
    // boots its provider's worker script.
    expect(entrypoints.length).toBeGreaterThanOrEqual(6);
  });

  it.each(entrypoints)('%s embeds the snippet before any download', (name) => {
    const script = loadCloudInit(name);
    const snippetAt = script.indexOf(SNIPPET);
    const installAt = script.indexOf('https://get.k3s.io');
    expect(snippetAt, `${name}: no _stable-flowlabel.sh include`).toBeGreaterThan(-1);
    expect(installAt, `${name}: no k3s install line`).toBeGreaterThan(-1);
    expect(snippetAt, `${name}: the sysctl must run before k3s downloads or pulls`).toBeLessThan(
      installAt,
    );
  });

  it('persists the setting for reboots and applies it now', () => {
    expect(SNIPPET).toContain(`printf '${SYSCTL_LINE}\\n' > ${SYSCTL_FILE}`);
    expect(SNIPPET).toContain(SYSCTL_WRITE);
    // No `|| true`: a key that exists but cannot be set fails the boot loudly.
    expect(SNIPPET).not.toMatch(/txrehash=0[^\n]*\|\|/);
    // ASCII only (DigitalOcean user data), and no ${...} for renderScript to eat.
    expect([...SNIPPET].every((c) => c.charCodeAt(0) < 128)).toBe(true);
    expect(SNIPPET).not.toMatch(/\$\{/);
  });

  it.each([
    ['hetzner', HetznerProvider, 'nbg1', 'cx23'],
    ['digitalocean', DigitalOceanProvider, 'nyc3', 's-2vcpu-4gb'],
    ['linode', LinodeProvider, 'us-ord', 'g6-standard-2'],
  ])(
    '%s: autoscaler-created workers boot with it',
    async (providerId, ProviderClass, region, type) => {
      const cfg = JSON.parse(
        await renderCarbonAutoscalerConfig({
          k3sVersion: 'v1.37.2+k3s1',
          k3sToken: 'deadbeefcafe1234567890abcdef',
          clusterName: 'acme-prod',
          environment: 'prod',
          providerId,
          ProviderClass,
          region,
          workerServerType: type,
          minWorkers: 1,
          maxWorkers: 4,
        }),
      );
      expect(cfg.nodeGroups['worker-pool'].cloudInit).toContain(SYSCTL_WRITE);
    },
  );
});

describe('stable flow label: every compose server sets it before the Docker install', () => {
  it('covers every provider (never vacuously green)', () => {
    expect(Object.keys(PROVIDERS).length).toBeGreaterThanOrEqual(5);
  });

  it.each(Object.keys(PROVIDERS))('%s compose user data', async (id) => {
    const P = PROVIDERS[id as keyof typeof PROVIDERS];
    const text = (await P.getComposeUserData()) as string;
    const doc = loadYaml(text) as CloudConfig;

    // bootcmd runs in cloud-init's init stage, before runcmd (where every
    // provider splices the Docker install, which downloads from Docker's CDN).
    const boot = (doc.bootcmd ?? []).map(commandText);
    expect(
      boot.some((c) => c.includes(SYSCTL_WRITE)),
      `${id}: bootcmd must set txrehash`,
    ).toBe(true);
    expect(boot.join('\n')).not.toMatch(/txrehash=0[^\n]*\|\|/);
    // Nothing in runcmd may undo it.
    expect((doc.runcmd ?? []).map(commandText).join('\n')).not.toContain('txrehash');

    const file = (doc.write_files ?? []).find((f) => f.path === SYSCTL_FILE);
    expect(file, `${id}: ${SYSCTL_FILE} keeps it across reboots`).toBeDefined();
    expect(file?.content?.trim()).toBe(SYSCTL_LINE);
  });
});
