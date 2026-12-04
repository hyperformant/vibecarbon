/**
 * net.core.txrehash=0 on servers created before v0.54.1.
 *
 * New servers set it at boot (tests/unit/deploy/stable-flowlabel-census.test.ts);
 * an older server never rereads user data. So every deploy also prefixes the
 * first remote command before each node's pulls with it, in the same session:
 * check-db-ledger's read on compose, and on k8s the master's runtime base pull
 * and every node's pre-pull. A socket reads it when it opens, so it covers
 * every later pull. Idempotent, with no removal date. Best effort: it changes
 * neither the carrier's output nor its exit status.
 * Why: docs/decisions/2026-11-14-a-stable-ipv6-flow-label-stops-pull-resets.md
 *
 * Census: tests/unit/deploy/stable-flowlabel-deploy-census.test.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLOUD_INIT_DIR } from '../iac/cloud-init.js';

/** The one source: the snippet every k3s node's cloud-init embeds. */
const STABLE_FLOWLABEL_SNIPPET = join(CLOUD_INIT_DIR, '_stable-flowlabel.sh');

let prefix;

/**
 * The snippet's commands, its comment lines left out: write
 * /etc/sysctl.d/99-vibecarbon-stable-flowlabel.conf and apply it. POSIX sh,
 * ending in a newline.
 *
 * @returns {string}
 */
export function stableFlowLabelPrefix() {
  prefix ??= `${readFileSync(STABLE_FLOWLABEL_SNIPPET, 'utf-8')
    .split('\n')
    .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
    .join('\n')}\n`;
  return prefix;
}

/**
 * A remote script or command that sets the stable flow label first.
 *
 * @param {string} script
 * @returns {string}
 */
export function withStableFlowLabel(script) {
  return `${stableFlowLabelPrefix()}${script}`;
}
