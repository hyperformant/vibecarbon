/**
 * Weekly read-only audit: inventories every e2e provider account and reports
 * anything test-shaped that was left behind. Never deletes.
 *
 * Exit 1 when any residue is found, else 2 when an inventory was incomplete,
 * else 0. The summary goes to stdout and, in Actions, to $GITHUB_STEP_SUMMARY.
 * Output is public in CI: only test-shaped rows are named (see residue-audit.ts).
 *
 * Usage: REAL_INFRA=true tsx tests/e2e/audit-residue.ts
 */

import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyNetworkDefaults } from '../../src/lib/net-defaults.js';
import { testConfig } from '../config.js';
import { readE2EEnv } from './utils/e2e-env-file.js';
import {
  auditExitCode,
  classify,
  type InventoryRow,
  inFlightRunTags,
  inventory,
  renderSummary,
} from './utils/residue-audit.ts';

applyNetworkDefaults();

// The operator env file fills in only what the real env leaves blank; CI
// passes everything through env.
const env = readE2EEnv(join(import.meta.dirname, '..', '.env.e2e'));

const providers = [...Object.keys(testConfig.e2e.providers), 'cloudflare'];
const results = await Promise.all(
  providers.map(async (p) => {
    try {
      return await inventory(p, env);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return {
        rows: [] as InventoryRow[],
        complete: false,
        incomplete: [`${p}: ${why}`.slice(0, 200)],
        notCovered: [] as string[],
      };
    }
  }),
);

const now = Date.now();
const inventoried = results.flatMap((r) => r.rows);
const inFlightRuns = inFlightRunTags(inventoried, now);
const rows = inventoried.map((r) => ({ ...r, verdict: classify(r, now, inFlightRuns) }));
const incomplete = results.flatMap((r) => r.incomplete);
const notCovered = results.flatMap((r) => r.notCovered);
const summary = renderSummary(rows, incomplete, notCovered);

console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
process.exit(auditExitCode(rows, incomplete));
