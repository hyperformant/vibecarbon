/**
 * Sweep leaked resources for SPECIFIC e2e scratch project names via the
 * runner's own project-scoped sweep (utils/sweep-provider.ts), on every
 * provider whose compute token is set. This
 * is the sanctioned cleanup for testapp-* projects whose destroy already ran
 * but left raw out-of-state resources (the destroy's orphan handling is
 * stack-based and cannot see them; the account-wide sweep script is
 * deliberately not used here — this targets only the named projects).
 *
 * Usage: REAL_INFRA=true tsx tests/e2e/sweep-project.ts <projectName>...
 * Tokens: each provider's computeTokenEnv (tests/config.ts) from env or
 * tests/.env.e2e (same lookup the runner uses). A provider without one is
 * skipped, and at least one must be set.
 */

import { join } from 'node:path';
import { applyNetworkDefaults } from '../../src/lib/net-defaults.js';
import { testConfig } from '../config.js';
import { readE2EEnv } from './utils/e2e-env-file.js';
import { sweepAll } from './utils/sweep-all.ts';
import { sweepProjectOrphans } from './utils/sweep-provider.ts';

// IPv4 first and a connect budget Node's 250 ms default cannot give a slow path.
applyNetworkDefaults();

const names = process.argv.slice(2).filter((n) => n.startsWith('testapp-'));
if (names.length === 0) {
  console.error('usage: tsx tests/e2e/sweep-project.ts <testapp-...> [more...]');
  process.exit(2);
}

// Read the operator env file (same set the runner exports) so each sweep's
// bucket half can enumerate too: with only a compute token a sweep skips its
// storage half and a leaked bucket survives. Real env wins: a blank export
// counts as unset and falls back to this file, never the other way around.
const env = readE2EEnv(join(import.meta.dirname, '..', '.env.e2e'));
// The Scaleway provider reads SCALEWAY_DEFAULT_PROJECT_ID from the process
// environment, and lists and deletes nothing without it (configuredProjectId
// in src/lib/providers/scaleway.js), so a value only in the file is exported
// for it. The sweep's own walks get the same id (sweep-provider.ts).
if (!process.env.SCALEWAY_DEFAULT_PROJECT_ID && env.SCALEWAY_DEFAULT_PROJECT_ID) {
  process.env.SCALEWAY_DEFAULT_PROJECT_ID = env.SCALEWAY_DEFAULT_PROJECT_ID;
}

const providers = Object.entries(testConfig.e2e.providers)
  .map(([id, p]) => ({ id, token: env[p.computeTokenEnv] }))
  .filter((p): p is { id: string; token: string } => !!p.token);
if (providers.length === 0) {
  console.error('no provider compute token found in env or tests/.env.e2e');
  process.exit(2);
}

const failed = await sweepAll({
  names,
  providers,
  sweep: ({ id, token }, name) =>
    sweepProjectOrphans({ tag: '[sweep-project]', provider: id, projectName: name, token, env }),
});
if (failed.length > 0) {
  console.error(
    `[sweep-project] not clean, so leaks cannot be ruled out:\n  ${failed.join('\n  ')}`,
  );
  process.exit(1);
}
