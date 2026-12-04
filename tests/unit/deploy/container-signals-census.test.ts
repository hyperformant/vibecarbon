/**
 * Every k3s node turns off kernel.apparmor_restrict_unprivileged_unconfined
 * before k3s starts any container — carbon/cloud-init/k3s/_container-signals.sh.
 *
 * Otherwise AppArmor denies signals inside containers and db-0 never gets
 * Ready. Why: docs/decisions/2026-11-12-k3s-on-ubuntu-26-04-needs-one-apparmor-restriction-off.md
 *
 * It must run before the k3s install on every node class (master, db,
 * static and autoscaler workers), so this walks every k3s entrypoint script
 * rather than a hand-kept list.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderCarbonAutoscalerConfig } from '../../../src/lib/deploy/k8s/k3s.js';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const K3S_DIR = join(REPO_ROOT, 'carbon', 'cloud-init', 'k3s');
const SNIPPET = readFileSync(join(K3S_DIR, '_container-signals.sh'), 'utf-8');
const SYSCTL_WRITE = 'sysctl -q -w kernel.apparmor_restrict_unprivileged_unconfined=0';

// `_`-prefixed files are fragments spliced in by loadCloudInit's include.
const entrypoints = readdirSync(K3S_DIR)
  .filter((n) => n.endsWith('.sh') && !n.startsWith('_'))
  .sort();

describe('container signals: every k3s node lifts the unconfined restriction before k3s', () => {
  it('walks every k3s boot script (never vacuously green)', () => {
    // master and worker for Hetzner, DigitalOcean and Linode; each db node
    // boots its provider's worker script.
    expect(entrypoints.length).toBeGreaterThanOrEqual(6);
  });

  it.each(entrypoints)('%s embeds the snippet before the k3s install', (name) => {
    const script = loadCloudInit(name);
    const snippetAt = script.indexOf(SNIPPET);
    const installAt = script.indexOf('https://get.k3s.io');
    expect(snippetAt, `${name}: no _container-signals.sh include`).toBeGreaterThan(-1);
    expect(installAt, `${name}: no k3s install line`).toBeGreaterThan(-1);
    expect(snippetAt, `${name}: the sysctl must run before k3s starts containers`).toBeLessThan(
      installAt,
    );
  });

  it('persists the setting for reboots and applies it now', () => {
    // A reboot re-reads /usr/lib/sysctl.d/10-apparmor.conf (=1); a later-sorting
    // /etc/sysctl.d file wins, so the node keeps working after a kernel update.
    expect(SNIPPET).toContain(
      "printf 'kernel.apparmor_restrict_unprivileged_unconfined = 0\\n' > /etc/sysctl.d/99-vibecarbon-container-signals.conf",
    );
    expect(SNIPPET).toContain(SYSCTL_WRITE);
    // No `|| true`: a key that exists but cannot be set fails the boot loudly
    // instead of leaving every container on the node hung.
    expect(SNIPPET).not.toMatch(/apparmor_restrict_unprivileged_unconfined=0[^\n]*\|\|/);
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
