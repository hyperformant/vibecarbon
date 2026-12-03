/**
 * Every node this project provisions must configure sshd for the connection
 * concurrency the tooling legitimately generates.
 *
 * 2026-08-23, linode: THREE independent subsystems died in one leg with
 * `kex_exchange_identification: read: Connection reset by peer` — BuildKit's
 * dial-stdio (run 32640636398), the admin-user SSH tunnel, and the (since removed)
 * pooler check's own probe (run 32642715052). That error is sshd REFUSING connections
 * at the door: Ubuntu's default `MaxStartups 10:30:100` starts probabilistically
 * dropping unauthenticated connects at 10 concurrent, and a deploy fans
 * builds, pulls, tunnels, and probes across nodes at exactly that scale. Slow
 * provider links widen each connection's unauthenticated window, which is why
 * linode/vultr lost a race hetzner/DO mostly won.
 *
 * These are OUR nodes. The fix is to provision sshd for the workload, not to
 * throttle the tooling around a default nobody chose. Every cloud-init surface
 * must install the sshd concurrency drop-in; this census walks them all so a
 * new provider's init script cannot silently ship without it.
 */
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCloudInit, stripShellComments } from '../../../src/lib/iac/cloud-init.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const CLOUD_INIT_DIR = join(REPO_ROOT, 'carbon', 'cloud-init');

describe('sshd concurrency provisioning census', () => {
  const files = sourceFiles(CLOUD_INIT_DIR, { exts: ['.yaml', '.yml', '.sh'] });

  it('walks a non-trivial surface (never vacuously green)', () => {
    expect(files.length).toBeGreaterThanOrEqual(5);
  });

  // `_`-prefixed files (_private-net-guard.sh, _k3s-registries.sh)
  // are fragments spliced in by loadCloudInit's include, not node entrypoints.
  const entrypoints = files.filter((f) => !basename(f).startsWith('_'));

  it.each(entrypoints.map((f) => [f.slice(CLOUD_INIT_DIR.length + 1)]))(
    '%s raises sshd MaxStartups for the deploy’s connection fan-out',
    (rel) => {
      // A k3s script as a node runs it, its includes spliced in: the drop-in
      // lives in _boot-preamble.sh, not in the script's own file. Comments
      // go first: the preamble's comment quotes Ubuntu's `MaxStartups 10:30:100`.
      const text = rel.startsWith('k3s/')
        ? stripShellComments(loadCloudInit(basename(rel)))
        : readFileSync(join(CLOUD_INIT_DIR, rel), 'utf-8');
      expect(text, `${rel}: no MaxStartups provisioning`).toMatch(/MaxStartups\s+\d+:\d+:\d+/);
      // The drop-in is worthless unless sshd re-reads it.
      expect(text, `${rel}: sshd never reloaded`).toMatch(
        /reload.+ssh|restart.+ssh|systemctl (reload|restart) (ssh|sshd)/,
      );
    },
  );
});
