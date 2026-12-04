/**
 * The ADMIN_EMAIL super admin's state in this process, reported as
 * `adminReady` + `adminStatus` on the public `GET /api/health`, which
 * `vibecarbon deploy` waits on. Only the state is exposed, never the email
 * or the cause.
 * - `pending`: waiting on the database, the migrations (`migrationStatus`
 *   says if they failed) or a standby without the admin row; db/startup.ts
 *   keeps checking.
 * - `ready`: the admin exists with a password. `skipped`: ADMIN_EMAIL /
 *   ADMIN_PASSWORD unset. `refused`: the email belongs to an account the
 *   password does not prove (the log says how to fix). Both terminal.
 * - `failed`: an error waiting will not fix; a deploy stops on it, but the
 *   loop keeps retrying. Dependency-free so the health route skips auth.
 */
export type AdminStatus = 'pending' | 'ready' | 'skipped' | 'refused' | 'failed';

/** What one bootstrap attempt settled on (auth/bootstrap-admin.ts). */
export type BootstrapResult = 'skipped' | 'created' | 'promoted' | 'unchanged' | 'refused';

/** The status a settled bootstrap outcome maps to. */
export function adminStatusAfter(result: BootstrapResult): AdminStatus {
  if (result === 'created' || result === 'promoted' || result === 'unchanged') return 'ready';
  return result;
}

let status: AdminStatus = 'pending';

export function setAdminStatus(next: AdminStatus): void {
  status = next;
}

export function getAdminStatus(): AdminStatus {
  return status;
}

export function isAdminReady(): boolean {
  return status === 'ready';
}
