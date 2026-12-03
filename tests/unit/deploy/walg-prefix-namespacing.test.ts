/**
 * Regression (finding #3, revised): the wal-g S3 prefix is a SINGLE canonical
 * path shared by reads (backup-fetch/restore/reseed) and writes (backup-push/
 * wal-push). A role-segmented prefix (`…/walg/${WALG_ROLE}`) made the standby
 * read an empty `…/walg/standby` and fail restore/reseed with "No backups
 * found" (caught by compose-ha `scale` on real Hetzner). The anti-collision
 * guarantee (a standby must NEVER WRITE into the canonical prefix) is preserved
 * by a WRITE-ONLY GUARD: the wal-g role file (walg-env.sh reads it into
 * VC_WALG_ROLE). wal-archive.sh, compose-backup.sh and the k8s backup CronJob
 * all no-op on a standby and refuse with no role.
 */

import { describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';
import { composeRoleReply, composeRoleWriteOf } from '../helpers/compose-role-ssh.js';

// The ssh seam the role write runs over: each role-file write, by server.
const ssh = vi.hoisted(() => ({ writes: [] as Array<{ ip: string; role: string }> }));
vi.mock('../../../src/lib/ssh.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  sshRun: vi.fn(async (ip: string, _k: string, argv: string[]) => {
    const command = argv.join(' ');
    const role = composeRoleWriteOf(command);
    if (role) ssh.writes.push({ ip, role });
    return composeRoleReply(command) ?? '';
  }),
}));

describe('wal-g S3 prefix is a single canonical path (NO role segment)', () => {
  it('compose docker-compose.yml uses …/walg with no WALG_ROLE path segment', () => {
    const compose = readRepoFile('carbon/docker-compose.yml');
    // Canonical prefix ends at /walg (end of line — no trailing /role). The
    // lineage folder under it is walg-env.sh's, never a role.
    expect(compose).toMatch(
      /WALG_S3_PREFIX_BASE:\s*s3:\/\/[^\n]*\/backups\/\$\{PROJECT_NAME\}\/\$\{VC_ENV:-local\}\/walg\s*$/m,
    );
    // The old role-segmented form must be gone.
    expect(compose).not.toMatch(/walg\/\$\{WALG_ROLE/);
  });

  it('k8s buildDbManifestValues builds …/walg with no /<role> segment', async () => {
    const { buildDbManifestValues } = await import('../../../src/lib/deploy/k8s/k3s.js');
    const values = buildDbManifestValues({
      dbImageTag: 'ghcr.io/org/postgres:17-walg1',
      s3Config: { bucket: 'b', walgPrefix: 'backups/p/e/walg' },
      storageClass: 'provider-csi',
      walArchiveSha: 'abc',
    });
    expect(values.WALG_S3_PREFIX_BASE).toBe('s3://b/backups/p/e/walg');
  });
});

describe('the write-guard signal is the role file, never a WALG_ROLE env', () => {
  it('k3s.js renders no {{WALG_ROLE}}', () => {
    const k3s = readRepoFile('src/lib/deploy/k8s/k3s.js');
    expect(k3s).not.toContain('WALG_ROLE: walgRole');
    expect(k3s).not.toMatch(/environment\?\.endsWith\('-standby'\)/);
  });

  it('compose-HA writes the role FILE onto each node (writeComposeWalgRole), never a .env key', async () => {
    // The .env WALG_ROLE is retired (D4): the role lives in
    // /opt/<project>/.vibecarbon-role/walg-role, bound read-only into db.
    // compose-role-not-in-dotenv-census.test.ts keeps it out of .env.
    ssh.writes.length = 0;
    const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
    await EFFECTS.writeNodeRoles({
      sshKeyPath: '/k',
      projectConfig: { projectName: 'acme' },
      primary: { ip: '192.0.2.1' },
      standby: { ip: '192.0.2.2' },
    } as never);
    expect(ssh.writes.sort((a, b) => a.ip.localeCompare(b.ip))).toEqual([
      { ip: '192.0.2.1', role: 'primary' },
      { ip: '192.0.2.2', role: 'standby' },
    ]);
  });
});
