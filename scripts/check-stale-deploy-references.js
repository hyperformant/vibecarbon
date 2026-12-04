#!/usr/bin/env node
/**
 * Pre-commit guard: src/ and carbon/ never name the retired build-strategy
 * flags (`--direct`, `--push`, `--build-local`, `--gitops`, `--no-gitops`) or
 * `applyKubernetesManifests`, so nobody re-adds them by reflex. Flags match
 * only as quoted strings (`'--direct'`), so `args.push(...)`, `git push` and
 * `direct: true` pass. Opt out with `// stale-deploy-ignore: <reason>` on
 * the line or the one above. Exits 1 on any unignored violation, 0 when clean.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scanRoots = [join(repoRoot, 'src'), join(repoRoot, 'carbon')];

// Each pattern is a [regex, label] pair. The regex uses quoted forms so
// runtime shell-argv constructions don't false-match. e.g. Array#push
// (the JavaScript method) is fine; `'--push'` is not.
const PATTERNS = [
  [/['"]--direct['"]/g, '--direct'],
  [/['"]--push['"]/g, '--push'],
  [/['"]--build-local['"]/g, '--build-local'],
  [/['"]--gitops['"]/g, '--gitops'],
  [/['"]--no-gitops['"]/g, '--no-gitops'],
  [/\bapplyKubernetesManifests\b/g, 'applyKubernetesManifests'],
];

// Files allowed to mention these strings — typically the guard script itself.
const ALLOWLIST = new Set([
  relative(repoRoot, join(repoRoot, 'scripts/check-stale-deploy-references.js')),
]);

const violations = [];

function shouldSkipDir(name) {
  return name === 'node_modules' || name === '.git' || name.startsWith('.');
}

function scanFile(absPath) {
  const rel = relative(repoRoot, absPath);
  if (ALLOWLIST.has(rel)) return;
  if (!/\.(js|ts|tsx|mjs|cjs|mdx|md|yaml|yml|json)$/.test(absPath)) return;

  let text;
  try {
    text = readFileSync(absPath, 'utf-8');
  } catch {
    return;
  }
  const lines = text.split('\n');

  for (const [pattern, label] of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const upToMatch = text.slice(0, match.index ?? 0);
      const lineIdx = upToMatch.split('\n').length - 1;
      const line = lines[lineIdx] ?? '';
      const prevLine = lines[lineIdx - 1] ?? '';

      // Opt-out: same-line or previous-line `stale-deploy-ignore:` marker.
      if (line.includes('stale-deploy-ignore:') || prevLine.includes('stale-deploy-ignore:')) {
        continue;
      }
      violations.push({ rel, line: lineIdx + 1, label, snippet: line.trim().slice(0, 120) });
    }
  }
}

function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (shouldSkipDir(name)) continue;
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(abs);
    else if (st.isFile()) scanFile(abs);
  }
}

for (const root of scanRoots) walk(root);

if (violations.length === 0) {
  console.log('stale-deploy: OK');
  process.exit(0);
}

console.error('stale-deploy: found references to retired deploy flags / functions:\n');
for (const v of violations) {
  console.error(`  ${v.rel}:${v.line}  [${v.label}]  ${v.snippet}`);
}
console.error(
  '\nThese flags were retired in the k3s pivot.\n' +
    'Compose modes auto-detect; k8s is local-first; GitOps moved to `vibecarbon configure cicd`.\n' +
    'If you have a legitimate reason to mention these strings (e.g., a migration note or release-notes line),\n' +
    'add `// stale-deploy-ignore: <reason>` on the same or previous line.',
);
process.exit(1);
