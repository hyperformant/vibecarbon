/**
 * A project's k8s/base from before the app's address moved: its manifests
 * read SITE_URL from the shared vibecarbon-config ConfigMap, which no deploy
 * fills in any more (the address is in the app Secret, vibecarbon-app-secrets,
 * per environment). Applied as it is, by a deploy or by Flux from the
 * branch, the app (and each add-on that reads it) would start on the base's placeholder
 * address. Read from local files only, so a deploy refuses it before any
 * server is created, and configure cicd before anything is handed to Flux.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isK8sTier } from '../tier-registry.js';

const NAMES_CONFIG = /^\s*name:\s*["']?vibecarbon-config["']?\s*(?:#.*)?$/m;
const KEYS_SITE_URL = /^\s*key:\s*["']?SITE_URL["']?\s*(?:#.*)?$/m;

/** A line's indent, in characters. */
const indentOf = (line) => line.match(/^[ \t]*/)[0].length;

/**
 * Whether a manifest reads SITE_URL from the vibecarbon-config ConfigMap,
 * with `name:` and `key:` in either order: each `configMapKeyRef:` line, and
 * the lines under it indented deeper than it.
 *
 * @param {string} text
 * @returns {boolean}
 */
function readsSiteUrlFromConfigMap(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (const [at, line] of lines.entries()) {
    if (!/^\s*configMapKeyRef:\s*(?:#.*)?$/.test(line)) continue;
    const own = [];
    for (const next of lines.slice(at + 1)) {
      if (!next.trim() || /^\s*#/.test(next)) continue;
      if (indentOf(next) <= indentOf(line)) break;
      own.push(next);
    }
    const body = own.join('\n');
    if (NAMES_CONFIG.test(body) && KEYS_SITE_URL.test(body)) return true;
  }
  return false;
}

/**
 * The manifests under a k8s/base tree that still read SITE_URL from the
 * ConfigMap, relative to `dir`, sorted. A missing tree has none.
 *
 * @param {string} dir - a k8s/base tree
 * @returns {string[]}
 */
export function staleSiteUrlReaders(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf-8' })
    .filter((rel) => /\.ya?ml$/.test(rel))
    .filter((rel) => readsSiteUrlFromConfigMap(readFileSync(join(dir, rel), 'utf-8')))
    .sort();
}

/**
 * The refusal for staleSiteUrlReaders' files, or null when there are none.
 *
 * @param {string[]} files - relative to k8s/base
 * @returns {string | null}
 */
export function staleSiteUrlRefusal(files) {
  if (files.length === 0) return null;
  const named = files.map((rel) => `k8s/base/${rel}`).join(', ');
  return (
    `${named} ${files.length === 1 ? 'reads' : 'read'} SITE_URL from the vibecarbon-config config ` +
    'map, which no deploy fills in any more (the address is in the app secret now), so the app ' +
    'would start on a placeholder address. take the new manifests with: vibecarbon upgrade'
  );
}

/**
 * Refuse, before any server is created, a k8s deploy of a k8s/base that still
 * reads SITE_URL from the shared ConfigMap (the deploy prompts' preflight,
 * beside assertScaffoldSupportsRoleFile). Only `deploy` and `configure cicd`
 * ask: a scale, restore or failover never applies k8s/base, and must not stop
 * for it. A compose tier has no k8s/base to read.
 *
 * @param {string} projectDir
 * @param {string} tier
 */
export function assertK8sBaseCurrent(projectDir, tier) {
  if (!isK8sTier(tier)) return;
  const refusal = staleSiteUrlRefusal(staleSiteUrlReaders(join(projectDir, 'k8s', 'base')));
  if (refusal) throw new Error(refusal);
}
