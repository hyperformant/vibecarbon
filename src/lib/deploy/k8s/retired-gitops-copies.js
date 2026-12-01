/**
 * What an earlier vibecarbon copied to GitHub for its push-model deploy.yml,
 * and its removal.
 *
 * Up to v0.54.1, `configure cicd <env>` seeded a GitHub Environment named for
 * each cluster (`prod`, or `prod-primary` and `prod-standby`) with the app's
 * secrets and settings and the cluster's kubeconfig (KUBECONFIG_B64, admin
 * access to the cluster), and dispatched a deploy.yml that applied them from a
 * runner. CI/CD on k8s is pull only now: Flux reads the repo from inside the
 * cluster, `vibecarbon deploy` applies the secrets from .env.local, and
 * nothing reads those copies. They are stale copies of the app's secrets, and
 * one of them is a cluster-admin credential nothing uses, so
 * `configure cicd` removes them (removeRetiredGitopsCopies), once the run's
 * checks pass. `vibecarbon upgrade` removes the workflow file itself
 * (src/upgrade.js, RETIRED_WORKFLOWS in src/lib/shipped-workflows.js).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { spinner } from '../../cli/progress.js';
import { gitSafeEnv } from '../../command.js';
import {
  deleteEmptyEnvironment,
  deleteEnvironmentEntry,
  environmentHasRules,
  listEnvironmentSecretNames,
  listEnvironmentVariables,
} from '../../github-environments.js';
import { isRetiredWorkflow } from '../../shipped-workflows.js';
import { DEPLOY_BRANCH_ENVIRONMENT } from './deploy-branch-guard.js';

/** Each gh call, at most this long: a stalled gh holds up no handover. */
const GH_TIMEOUT_MS = 20_000;

/**
 * The secret every version of the retired seeding wrote into each
 * Environment it made, with the others (uploadKubeconfig, 32afb12d to
 * deac42c2): admin access to the cluster. An Environment that holds it is
 * one `configure cicd` seeded; one without it is not known to be, so nothing
 * in it is touched (a `prod` Environment of the operator's own may well hold
 * a DB_PASSWORD or SMTP_HOST of its own).
 */
const SIGNATURE = 'KUBECONFIG_B64';

/**
 * Every name the retired GitHub Environment seeding ever wrote for deploy.yml
 * (seedEnvironmentSecrets and uploadKubeconfig, fed by deployK8sGitOps and
 * buildPerEnvSecrets, and the TLS re-seed after a failover): the names
 * removeRetiredGitopsCopies may remove, and no others. A name the seeding
 * never wrote is the operator's own.
 *
 * Read from git history, every version of src/lib/deploy/k8s/gitops-deploy.js
 * and src/lib/github-environments.js from 32afb12d to deac42c2 (v0.54.1 has
 * deac42c2's), with the feature keys of every src/lib/config-registry.js
 * version in that range (32afb12d, 075a91df, 932266fe, 0e327785, 717211ef,
 * c30d120c, 14c0895e, 3a000149, 12c76b22, deac42c2). FROZEN: the seeding is
 * gone, so a key the registry or SECRET_KEYS gains later must never widen
 * this list.
 *
 * Left out: three secrets of the stack before 0e327785 and one feature key of
 * its auth server, whose names the terminology census keeps out of src
 * (tests/unit/lib/terminology-census.test.ts). Any Environment that holds
 * them was seeded before 0e327785, so `gh secret list --env` names them for
 * the operator.
 */
const RETIRED_GITOPS_COPIES = Object.freeze({
  secrets: Object.freeze([
    // Every version, 32afb12d to deac42c2.
    'KUBECONFIG_B64',
    'DB_PASSWORD',
    'ADMIN_EMAIL',
    'ADMIN_PASSWORD',
    // Before the lean stack, 32afb12d to f2058f5d (0e327785 dropped them).
    'DB_ENC_KEY',
    'JWT_SECRET',
    'LOGFLARE_API_KEY',
    'PG_META_CRYPTO_KEY',
    'VAULT_ENC_KEY',
    // From 0e327785.
    'BETTER_AUTH_SECRET',
    'METABASE_DB_PASSWORD',
    'N8N_DB_PASSWORD',
    // From 717211ef: the app's own role and its storage pair.
    'APP_DB_PASSWORD',
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
    // From 4b02b38d.
    'N8N_ENCRYPTION_KEY',
    // From 6095af55.
    'VIBECARBON_ENV',
    // The registry's feature keys (featureSecretKeys, featureConfigKeys), the
    // union over every version above.
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_PRICE_STARTER',
    'STRIPE_PRICE_PRO',
    'PADDLE_API_KEY',
    'PADDLE_WEBHOOK_SECRET',
    'PADDLE_ENVIRONMENT',
    'PADDLE_PRICE_STARTER',
    'PADDLE_PRICE_PRO',
    'POLAR_ACCESS_TOKEN',
    'POLAR_WEBHOOK_SECRET',
    'POLAR_ORGANIZATION_ID',
    'POLAR_PRICE_STARTER',
    'POLAR_PRICE_PRO',
    'BILLING_PROVIDER',
    'GOOGLE_ENABLED',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'MICROSOFT_ENABLED',
    'MICROSOFT_CLIENT_ID',
    'MICROSOFT_CLIENT_SECRET',
    'MICROSOFT_TENANT_ID',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_ADMIN_EMAIL',
    'SMTP_SENDER_NAME',
    // From 932266fe.
    'ACME_CA_SERVER',
    'ALLOWED_SSH_IPS',
  ]),
  vars: Object.freeze([
    // Every version.
    'SITE_URL',
    // 32afb12d to 8b3c41f7 (c30d120c dropped it).
    'DNS_PROVIDER',
    // 32afb12d to c198a4fd (e237e3ea dropped it).
    'HCLOUD_NETWORK_ID',
    // From 63717682.
    'BACKUP_SCHEDULE',
    'BACKUP_RETENTION_DAYS',
    // From 8b3c41f7, also written by the failover re-seed.
    'TLS_SNAPSHOT_S3_PREFIX',
    'TLS_CERT_ISSUER',
    'TLS_CERT_EFFECTIVE_ISSUER',
    'TLS_CERT_DNS_NAMES',
    // From 14c0895e.
    'KUBECTL_IMAGE',
    'TRAEFIK_VERSION',
  ]),
});

/**
 * Every workflow GitHub would run for this project, with its path: each
 * .github/workflows/*.yml or *.yaml in the working tree and in the HEAD
 * commit (what a push sends). A project with no commit, or no workflow
 * directory, has fewer; none is an empty list.
 *
 * @param {string} projectDir
 * @returns {Array<{ path: string, text: string }>} `path` relative to the project
 */
export function workflowFiles(projectDir) {
  const rel = '.github/workflows';
  const dir = join(projectDir, rel);
  const isWorkflow = (name) => /\.ya?ml$/.test(name);
  const files = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter(isWorkflow)) {
      try {
        files.push({ path: `${rel}/${name}`, text: readFileSync(join(dir, name), 'utf-8') });
      } catch {
        // A directory named *.yml, say: no workflow.
      }
    }
  }
  const git = (args) =>
    execFileSync('git', args, {
      cwd: projectDir,
      env: gitSafeEnv(),
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  let committed = [];
  try {
    committed = git(['ls-tree', '--name-only', 'HEAD', `${rel}/`])
      .split('\n')
      .filter((path) => isWorkflow(path));
  } catch {
    // No commit yet: the working tree's are all there are.
  }
  for (const path of committed) {
    try {
      files.push({ path, text: git(['show', `HEAD:${path}`]) });
    } catch {
      // A submodule or another entry `git show` can't print as a file.
    }
  }
  return files;
}

/**
 * Whether a workflow's text reads this Actions secret or variable by name,
 * `secrets.NAME` or `secrets['NAME']` (`vars.` for a variable), in any case:
 * GitHub's expressions match context and property names whatever their case
 * (`secrets.db_password` reads DB_PASSWORD).
 *
 * @param {string} text
 * @param {'secrets'|'vars'} context
 * @param {string} name - an Actions secret or variable name, [A-Z0-9_]
 */
function readsName(text, context, name) {
  return new RegExp(
    `\\b${context}\\s*(?:\\.\\s*${name}\\b|\\[\\s*['"]${name}['"]\\s*\\])`,
    'i',
  ).test(text);
}

/**
 * The ways an expression reads every Actions secret or variable at once,
 * each with the words a warning names it by: the whole context as json, a
 * lookup by an expression (`secrets[matrix.name]`), and an object filter
 * (`secrets.*`). A false match keeps copies; it never removes one.
 */
const READS_EVERY = [
  [/\btoJSON\s*\(\s*(secrets|vars)\s*\)/i, (m) => `toJSON(${m[1].toLowerCase()})`],
  [/\b(secrets|vars)\s*\[\s*(?!['"])/i, (m) => `a ${m[1].toLowerCase()}[...] lookup by expression`],
  [/\b(secrets|vars)\s*\.\s*\*/i, (m) => `the ${m[1].toLowerCase()}.* filter`],
];

/**
 * Every secret a job hands to the reusable workflow it calls: the repo's
 * and the organization's, never an Environment's (GitHub passes those to no
 * reusable workflow), so it counts for a repo secret alone.
 */
const PASSES_EVERY = /^\s*secrets\s*:\s*inherit\b/im;

/**
 * A reference to a reusable workflow from another repo
 * (`org/repo/.github/workflows/x.yml@v1`), anywhere in the text, its
 * reference in group 1. Its reads can't be seen here, and a job of its may
 * name any Environment. Not only after a `uses:` at the start of a line: a
 * flow mapping (`{ uses: ... }`), a quoted key, a folded scalar or an alias
 * calls it just the same, and a reference that calls nothing (a comment)
 * only keeps copies.
 */
const CALLS_ANOTHER_REPO =
  /(?:^|[\s'"{:,*&])([\w.-]+\/[\w.-]+\/\.github\/workflows\/[^\s'"#,}\]@]+@[^\s'"#,}\]]+)/m;

/** A job calling a reusable workflow in this repo, its path (`.github/...`) in group 1. */
const CALLS_THIS_REPO = /^\s*(?:-\s*)?uses\s*:\s*['"]?\.\/(\.github\/workflows\/[^\s'"#]+)/gim;

/**
 * How a text reads every Actions secret or variable at once (READS_EVERY),
 * or null when it reads them one name at a time, if at all.
 *
 * @param {string} text
 * @returns {string | null}
 */
function readsEvery(text) {
  for (const [pattern, words] of READS_EVERY) {
    const m = text.match(pattern);
    if (m) return words(m);
  }
  return null;
}

/**
 * The words a kept copy's line says of a workflow from another repo: that
 * its reads can't be seen, and why that keeps the copy.
 *
 * @param {string} ref - the `uses:` reference
 * @param {string | null} envName - the Environment, or null for a repo secret
 */
const anotherRepo = (ref, envName) =>
  `calls ${ref}, a workflow in another repo that vibecarbon can't read, and a job there may ` +
  (envName ? `run in the ${envName} environment, where it can read every copy` : 'read any secret');

/**
 * A YAML anchor, alias or merge key where a value or key starts: a job could
 * then take an `environment:` or a read from elsewhere in the file, which
 * reading by indentation can't follow.
 */
const YAML_REFERENCE =
  /(?:^[ \t]*(?:-[ \t]+)?|:[ \t]+|[[{,][ \t]*)[&*][\w-]|^[ \t]*(?:-[ \t]+)?<<[ \t]*:/m;

const indentOf = (line) => line.length - line.trimStart().length;
/** A line that is part of the YAML's shape: not blank, not a comment. */
const shaped = (line) => line.trim() !== '' && !line.trimStart().startsWith('#');
/** A plain mapping key and the rest of its line: `environment: prod # x`. */
const KEY_LINE = /^([A-Za-z_][\w-]*)[ \t]*:(?=\s|$)[ \t]*(.*)$/;

/**
 * One YAML scalar as written on its line: quoted, or plain with any
 * trailing comment dropped. Null for what is not a plain scalar (a block
 * scalar, a flow collection, a tag).
 *
 * @param {string} raw
 * @returns {string | null}
 */
function scalarOf(raw) {
  const value = raw.trim();
  if (value.startsWith("'"))
    return value.match(/^'((?:[^']|'')*)'/)?.[1].replace(/''/g, "'") ?? null;
  // A double-quoted scalar with an escape (`"pro\x64"`) is decoded by
  // GitHub's YAML, not here: it may name any.
  if (value.startsWith('"')) {
    const quoted = value.match(/^"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
    return quoted === null || quoted.includes('\\') ? null : quoted;
  }
  const plain = value.replace(/\s#.*$/, '').trim();
  return plain === '' || /^[|>[{!&*%@`]/.test(plain) ? null : plain;
}

/**
 * The Environment an `environment:` value names, or null when it may name
 * any: an expression (`${{ inputs.env }}`), or a shape this can't read.
 *
 * @param {string} value - the rest of the `environment:` line
 * @param {string[]} nested - the lines under it, for the block form (`name: prod`)
 * @returns {string | null}
 */
function environmentNamed(value, nested) {
  const inline = value.replace(/^\s*(?:#.*)?$/, '');
  let name;
  if (inline === '') {
    const first = nested.find(shaped);
    const at = first ? indentOf(first) : -1;
    const line = nested.find((l) => shaped(l) && indentOf(l) === at && /^name\s*:/.test(l.trim()));
    name = line ? scalarOf(line.trim().replace(/^name\s*:/, '')) : null;
  } else if (inline.trim().startsWith('{')) {
    const m = inline.match(/[{,]\s*name\s*:\s*([^,}]*)/);
    name = m ? scalarOf(m[1]) : null;
  } else {
    name = scalarOf(inline);
  }
  return name && !name.includes('${{') ? name : null;
}

/**
 * A workflow's jobs, read by indentation from its text (the CLI ships no
 * YAML parser): each job's text, the Environments its `environment:` names
 * (null for one that may name any), and the workflows in this repo it
 * calls, with the workflow's own text outside `jobs:`. Null when the text is
 * not the plain block form this reads (no `jobs:` key, a flow mapping, an
 * anchor, alias or merge key, a key it can't place): the caller then reads
 * the whole file as one job that may name any Environment.
 *
 * @param {string} text
 * @returns {{ outside: string, jobs: Array<{ text: string,
 *   environments: Array<string | null>, calls: string[] }> } | null}
 */
function jobsOf(text) {
  if (YAML_REFERENCE.test(text)) return null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => /^jobs[ \t]*:[ \t]*(?:#.*)?$/.test(line));
  if (start === -1) return null;
  let end = lines.findIndex((line, i) => i > start && shaped(line) && indentOf(line) === 0);
  if (end === -1) end = lines.length;
  const body = lines.slice(start + 1, end);
  const first = body.find(shaped);
  if (!first) return null;
  const jobIndent = indentOf(first);
  /** @type {string[][]} */
  const blocks = [];
  for (const line of body) {
    if (!shaped(line)) {
      blocks.at(-1)?.push(line);
      continue;
    }
    const indent = indentOf(line);
    if (indent < jobIndent) return null;
    if (indent === jobIndent) {
      const key = line.trim().match(KEY_LINE);
      if (!key || !/^(?:#.*)?$/.test(key[2])) return null;
      blocks.push([line]);
    } else {
      blocks.at(-1)?.push(line);
    }
  }
  const jobs = [];
  for (const [, ...rest] of blocks) {
    const job = { text: '', environments: [], calls: [] };
    const firstChild = rest.find(shaped);
    const child = firstChild ? indentOf(firstChild) : 0;
    for (const [i, line] of rest.entries()) {
      if (!shaped(line) || indentOf(line) > child) continue;
      if (indentOf(line) < child) return null;
      // A list item at the key's own indent belongs to the key above it (`steps:`).
      if (/^-(?:\s|$)/.test(line.trim())) continue;
      const key = line.trim().match(KEY_LINE);
      if (!key) return null;
      if (key[1] === 'environment') {
        const after = rest.slice(i + 1);
        const stop = after.findIndex((l) => shaped(l) && indentOf(l) <= child);
        job.environments.push(environmentNamed(key[2], stop === -1 ? after : after.slice(0, stop)));
      }
    }
    job.text = rest.join('\n');
    job.calls = [...job.text.matchAll(CALLS_THIS_REPO)].map((m) => m[1]);
    jobs.push(job);
  }
  return { outside: [...lines.slice(0, start), ...lines.slice(end)].join('\n'), jobs };
}

/**
 * What of each workflow can read one Environment's own secrets and
 * variables. GitHub hands a job an Environment's entries only when that job
 * names it (`environment: prod`, or `environment: { name: prod }`), so a read
 * anywhere else reads the repo's own entry of that name, never the copy.
 * What counts:
 * - each job whose `environment:` names it, or is an expression this can't
 *   resolve (`${{ inputs.env }}`), which may;
 * - the workflow's own text outside its jobs, once such a job is there: its
 *   `env:` is worked out inside each job;
 * - every workflow in this repo such a job calls, in full. A reusable
 *   workflow that names the Environment itself is read for its own jobs,
 *   as every workflow is.
 * A file this can't read by indentation counts whole (jobsOf). Each part is
 * returned with the file it is in; a workflow such a job calls that is not
 * here is returned as `missing`, since what it reads can't be seen.
 *
 * @param {Array<{ path: string, text: string }>} readers
 * @param {string} envName
 * @returns {{ parts: Array<{ path: string, text: string }>,
 *   missing: { path: string, calls: string } | null }}
 */
function environmentParts(readers, envName) {
  const names = (env) => env === null || env.toLowerCase() === envName.toLowerCase();
  const parts = [];
  /** @type {Array<{ by: string, path: string }>} */
  const called = [];
  for (const file of readers) {
    const shape = jobsOf(file.text);
    if (!shape) {
      parts.push(file);
      for (const m of file.text.matchAll(CALLS_THIS_REPO))
        called.push({ by: file.path, path: m[1] });
      continue;
    }
    const jobs = shape.jobs.filter((job) => job.environments.some(names));
    if (jobs.length === 0) continue;
    parts.push({
      path: file.path,
      text: [shape.outside, ...jobs.map((job) => job.text)].join('\n'),
    });
    for (const job of jobs) for (const path of job.calls) called.push({ by: file.path, path });
  }
  // What such a job calls reads in full, and so does what that calls.
  const seen = new Set();
  while (called.length > 0) {
    const { by, path } = /** @type {{ by: string, path: string }} */ (called.shift());
    if (seen.has(path)) continue;
    seen.add(path);
    const files = readers.filter((file) => file.path === path);
    if (files.length === 0) return { parts, missing: { path: by, calls: `./${path}` } };
    for (const file of files) {
      parts.push(file);
      for (const m of file.text.matchAll(CALLS_THIS_REPO)) called.push({ by: path, path: m[1] });
    }
  }
  return { parts, missing: null };
}

/**
 * The workflow that reads an entry, and how, said as the words after its
 * path (`reads every one at once, with toJSON(secrets)`), or `how: null`
 * for a read by name. Null when none reads it.
 *
 * A repo secret (no `environment`) is read by any job of any workflow: by
 * name, every name at once (READS_EVERY), every one handed to a reusable
 * workflow (`secrets: inherit`), or a reusable workflow from another repo.
 *
 * An Environment's own entry (`environment` given) is read only where
 * GitHub hands a job that Environment's entries (environmentParts), by name
 * or every name at once. A reusable workflow from another repo anywhere
 * still counts as reading every name, since its jobs may name the
 * Environment and can't be seen here, as does one in this repo that is not
 * here to read.
 *
 * @param {Array<{ path: string, text: string }>} readers
 * @param {{ kind: string, name: string }} entry
 * @param {{ environment?: string }} [scope]
 * @returns {{ path: string, how: string | null } | null}
 */
export function readerOf(readers, { kind, name }, { environment } = {}) {
  const context = kind === 'secrets' ? 'secrets' : 'vars';
  for (const file of readers) {
    const ref = file.text.match(CALLS_ANOTHER_REPO)?.[1];
    if (ref) return { path: file.path, how: anotherRepo(ref, environment ?? null) };
  }
  let parts = readers;
  if (environment) {
    const scoped = environmentParts(readers, environment);
    if (scoped.missing) {
      return {
        path: scoped.missing.path,
        how:
          `calls ${scoped.missing.calls}, which is not in this project, so vibecarbon can't ` +
          'see what it reads',
      };
    }
    parts = scoped.parts;
  } else {
    const passes = readers.find((file) => PASSES_EVERY.test(file.text));
    if (passes) return { path: passes.path, how: 'reads every one at once, with secrets: inherit' };
  }
  for (const part of parts) {
    const how = readsEvery(part.text);
    if (how) return { path: part.path, how: `reads every one at once, with ${how}` };
  }
  const file = parts.find((part) => readsName(part.text, context, name));
  return file ? { path: file.path, how: null } : null;
}

/** What a failed gh call said, on one line: its stderr, else its message. */
function ghSaid(err) {
  const said = String(err?.stderr || err?.message || err).trim();
  return said.split('\n').find((line) => line.trim()) ?? 'no reason given';
}

/** `a`, `a and b`, `a, b and c`. */
const andList = (items) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** `n word`, with an s past one. */
const counted = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * What was removed from an Environment, as one phrase: KUBECONFIG_B64 by
 * name, the rest counted (`prod's KUBECONFIG_B64, 12 more secrets and 9
 * variables`). What stays is named in full (namesOf).
 *
 * @param {string} envName
 * @param {Array<{ kind: string, name: string }>} entries
 */
function describeRemoved(envName, entries) {
  const hasSignature = entries.some((e) => e.kind === 'secrets' && e.name === SIGNATURE);
  const secrets = entries.filter((e) => e.kind === 'secrets' && e.name !== SIGNATURE).length;
  const vars = entries.filter((e) => e.kind === 'variables').length;
  const items = [
    ...(hasSignature ? [SIGNATURE] : []),
    ...(secrets > 0 ? [counted(secrets, hasSignature ? 'more secret' : 'secret')] : []),
    ...(vars > 0 ? [counted(vars, 'variable')] : []),
  ];
  return `${envName}'s ${andList(items)}`;
}

/**
 * An Environment's entries by name, secrets then variables:
 * `KUBECONFIG_B64 and DB_PASSWORD (secrets) and SITE_URL (variable)`.
 *
 * @param {Array<{ kind: string, name: string }>} entries
 */
function namesOf(entries) {
  const parts = [];
  for (const kind of ['secrets', 'variables']) {
    const names = entries.filter((e) => e.kind === kind).map((e) => e.name);
    if (names.length > 0) {
      parts.push(`${names.join(', ')} (${names.length === 1 ? kind.slice(0, -1) : kind})`);
    }
  }
  return parts.join(' and ');
}

/** The gh command that deletes one entry, or the Environment, by hand. */
function deleteCommand({ envName, kind, name }, repo) {
  if (kind === 'environment') return `gh api -X DELETE repos/${repo}/environments/${envName}`;
  const noun = kind === 'secrets' ? 'secret' : 'variable';
  return `gh ${noun} delete ${name} --env ${envName} --repo ${repo}`;
}

/**
 * Remove what an earlier vibecarbon copied to GitHub for its push-model
 * deploy.yml: in each GitHub Environment named for a cluster of this
 * environment (`envNames`: the environment and each side), the secrets and
 * variables its seeding wrote (RETIRED_GITOPS_COPIES), KUBECONFIG_B64 among
 * them, a cluster-admin credential nothing uses now. Then the Environment
 * itself, when it is left empty.
 *
 * What it touches, and why that is safe:
 * - only an Environment that holds KUBECONFIG_B64 (SIGNATURE), which every
 *   seeding wrote with the rest. One without it is not known to be
 *   vibecarbon's, so nothing there is touched. Never the deploy branch
 *   lock's own Environment (DEPLOY_BRANCH_ENVIRONMENT);
 * - only the names the seeding wrote. A name it never wrote is the
 *   operator's own;
 * - never one a workflow still reads (workflowFiles, readerOf), other than
 *   a copy of the retired deploy.yml exactly as it shipped, which nothing
 *   dispatches and upgrade removes. Only a job GitHub hands that
 *   Environment's entries can read a copy: one whose `environment:` names
 *   it (or may, as an expression does), and what such a job calls. A read
 *   anywhere else reads the repo's own secret of that name, so it keeps
 *   nothing, and neither does `secrets: inherit`, which passes no
 *   Environment's secrets. Such a job reading every name at once
 *   (toJSON(secrets), a lookup by expression, the secrets.* filter) keeps
 *   every copy, and so does a reusable workflow from another repo anywhere,
 *   whose jobs can't be read here and may name the Environment. What stays
 *   is named, with the workflow that reads it and why;
 * - KUBECONFIG_B64 last, and only once every other copy in that Environment
 *   is gone: one that failed or a workflow reads keeps it there, so a run
 *   cut short or left with copies always leaves the signature, and the next
 *   run finds the rest;
 * - the Environment only when `configure cicd` made it (it held the
 *   signature, and its name is a cluster's: v0.54.1 made it with a bare PUT)
 *   and it is then empty: no secret, no variable, no protection rule, no
 *   deployment branch policy. Nothing is lost with it: a workflow that names
 *   it gets it back, as GitHub makes any Environment a job names.
 *
 * A 404 on a delete is a copy already gone (a run beside this one took it).
 * Any other failure, a 403 for a token without admin rights say, is said in
 * one warning that names each copy left, with the rerun and one gh command
 * per copy, and stops nothing: the handover does not need these copies gone.
 * An Environment left holding names of no known copy is named, with the
 * command to look.
 *
 * @param {{ projectDir: string, owner: string, repo: string, envNames: string[],
 *   rerun?: string }} args - rerun: the command that runs this again
 * @returns {Promise<{
 *   removed: string[],
 *   failed: string[],
 *   kept: string[],
 * }>} each entry as `<env>:<NAME>`, and an Environment removed as `<env>`
 */
export async function removeRetiredGitopsCopies({
  projectDir,
  owner,
  repo,
  envNames,
  rerun = `vibecarbon configure cicd ${envNames[0]}`,
}) {
  const slug = `${owner}/${repo}`;
  const bound = { timeout: GH_TIMEOUT_MS, repo: slug };
  const result = { removed: [], failed: [], kept: [] };
  /** @type {Array<{ envName: string, entries: Array<{ kind: string, name: string }>, environment: boolean }>} */
  const removed = [];
  /** @type {Array<{ envName: string, kind: string, name: string, reason: string }>} */
  const failed = [];
  /** @type {Array<{ envName: string, kind: string, name: string, by: string, how: string | null }>} */
  const kept = [];
  /** Environments whose KUBECONFIG_B64 stays because another copy there did. */
  const held = new Set();
  /** @type {Array<{ envName: string, secrets: string[], vars: string[] }>} */
  const others = [];
  /** @type {Array<{ envName: string, reason: string }>} */
  const unread = [];

  const s = spinner();
  s.start('Looking for what an earlier vibecarbon copied to github for its old deploy workflow');
  try {
    const readers = workflowFiles(projectDir).filter(
      (file) => !isRetiredWorkflow(file.path, file.text),
    );
    for (const envName of [...new Set(envNames)]) {
      if (envName === DEPLOY_BRANCH_ENVIRONMENT) continue;
      let secrets;
      let vars;
      try {
        [secrets, vars] = await Promise.all([
          listEnvironmentSecretNames(envName, bound),
          listEnvironmentVariables(envName, bound),
        ]);
      } catch (err) {
        unread.push({ envName, reason: ghSaid(err) });
        continue;
      }
      if (!secrets.includes(SIGNATURE)) continue;
      const entries = [
        ...RETIRED_GITOPS_COPIES.secrets
          .filter((name) => name !== SIGNATURE && secrets.includes(name))
          .map((name) => ({ kind: 'secrets', name })),
        ...RETIRED_GITOPS_COPIES.vars
          .filter((name) => vars.includes(name))
          .map((name) => ({ kind: 'variables', name })),
      ];
      const done = { envName, entries: [], environment: false };
      /** Remove one copy, or keep it for the workflow that reads it. */
      const take = async (entry) => {
        const reader = readerOf(readers, entry, { environment: envName });
        if (reader) {
          kept.push({ envName, ...entry, by: reader.path, how: reader.how });
          return;
        }
        try {
          await deleteEnvironmentEntry({ ...bound, envName, ...entry });
          done.entries.push(entry);
        } catch (err) {
          failed.push({ envName, ...entry, reason: ghSaid(err) });
        }
      };
      for (const entry of entries) await take(entry);
      const untouched = (list) => !list.some((e) => e.envName === envName);
      // The signature last, and only once every other copy here is gone:
      // while one is left, it is how the next run knows to finish the job.
      if (untouched(failed) && untouched(kept)) await take({ kind: 'secrets', name: SIGNATURE });
      else held.add(envName);
      if (untouched(failed) && untouched(kept)) {
        try {
          const [left, leftVars] = await Promise.all([
            listEnvironmentSecretNames(envName, bound),
            listEnvironmentVariables(envName, bound),
          ]);
          if (left.length > 0 || leftVars.length > 0) {
            others.push({ envName, secrets: left, vars: leftVars });
          } else if (
            (await environmentHasRules({ ...bound, envName })) === false &&
            (await deleteEmptyEnvironment({ ...bound, envName })) === 'deleted'
          ) {
            done.environment = true;
          }
        } catch (err) {
          failed.push({ envName, kind: 'environment', name: envName, reason: ghSaid(err) });
        }
      }
      if (done.entries.length > 0 || done.environment) removed.push(done);
    }
  } finally {
    s.stop(
      removed.length > 0
        ? 'Removed what the old deploy workflow left at github'
        : 'Checked github for what the old deploy workflow left',
    );
  }

  if (removed.length > 0) {
    const parts = removed.map(({ envName, entries, environment }) => {
      const what = entries.length > 0 ? describeRemoved(envName, entries) : null;
      const env = environment ? `the ${envName} environment, left empty` : null;
      return andList([what, env].filter(Boolean));
    });
    const tookSignature = removed.some(({ entries }) => entries.some((e) => e.name === SIGNATURE));
    p.log.info(
      `removed what an earlier vibecarbon copied to github for its old deploy workflow, which ` +
        `nothing reads now: ${parts.join('; ')}.` +
        (tookSignature
          ? ` ${SIGNATURE} was a cluster-admin credential nothing uses any more. removing the ` +
            'copy does not revoke it on the cluster: the configure cicd docs say what to do if ' +
            'you think someone else read it.'
          : ''),
    );
  }
  for (const { envName, secrets, vars } of others) {
    p.log.info(
      [
        `the github environment ${envName} still holds ${andList([...secrets, ...vars])}, which ` +
          'this version does not know an earlier vibecarbon copied there, so it stays. look with:',
        ...(secrets.length > 0 ? [`gh secret list --env ${envName} --repo ${slug}`] : []),
        ...(vars.length > 0 ? [`gh variable list --env ${envName} --repo ${slug}`] : []),
      ].join('\n'),
    );
  }
  /** Environments whose signature lines a warning has said already. */
  const signatureSaid = new Set();
  /**
   * What a warning ends on: where the signature stays, that the next run
   * finds what is left, then the rerun and one gh command per copy left. An
   * Environment's signature lines are said once, in the first warning that
   * names it: one with both a failed copy and a kept one says them in the
   * first only.
   */
  const ending = (left, { once = '' } = {}) => {
    const envs = [...new Set(left.map((e) => e.envName))].filter((e) => !signatureSaid.has(e));
    const signed = envs.filter(
      (envName) =>
        held.has(envName) ||
        left.some((e) => e.envName === envName && e.kind === 'secrets' && e.name === SIGNATURE),
    );
    for (const envName of signed) signatureSaid.add(envName);
    const heldHere = envs.filter((envName) => held.has(envName));
    const lines = [];
    if (heldHere.length > 0) {
      lines.push(
        `${SIGNATURE}, a cluster-admin credential nothing vibecarbon runs needs now, stays in ` +
          `${andList(heldHere)} with them, so the next run finds them.`,
      );
    } else if (signed.length > 0) {
      lines.push(
        `${SIGNATURE} is a cluster-admin credential, and nothing vibecarbon runs needs it now.`,
      );
    }
    if (signed.length > 0) lines.push(`${once}run this again:`, rerun, 'or delete each with gh:');
    else lines.push('delete each with gh:');
    for (const entry of left) lines.push(deleteCommand(entry, slug));
    for (const envName of heldHere) {
      lines.push(deleteCommand({ envName, kind: 'secrets', name: SIGNATURE }, slug));
    }
    return lines;
  };
  if (failed.length > 0) {
    const reasons = [...new Set(failed.map((f) => f.reason))].join('; ');
    const lines = Object.entries(Object.groupBy(failed, (f) => f.envName)).flatMap(
      ([envName, list]) => [
        ...(list.some((f) => f.kind !== 'environment')
          ? [`${envName}: ${namesOf(list.filter((f) => f.kind !== 'environment'))}`]
          : []),
        ...(list.some((f) => f.kind === 'environment')
          ? [`the ${envName} environment, left empty`]
          : []),
      ],
    );
    p.log.warn(
      [
        'could not remove these copies an earlier vibecarbon made at github for its old deploy ' +
          `workflow (gh said: ${reasons}), so they stay:`,
        ...lines,
        ...ending(failed),
      ].join('\n'),
    );
  }
  if (kept.length > 0) {
    const groups = Object.values(
      Object.groupBy(kept, (k) => `${k.envName}\n${k.by}\n${k.how ?? ''}`),
    );
    const lines = groups.map((group) => {
      const { envName, by, how } = group[0];
      const reads = how ? `${by} ${how}` : `${by} reads ${group.length === 1 ? 'it' : 'them'}`;
      return `${envName}: ${namesOf(group)}, since ${reads}`;
    });
    p.log.warn(
      [
        'kept these copies an earlier vibecarbon made at github for its old deploy workflow, ' +
          'since a workflow still reads them:',
        ...lines,
        ...ending(kept, { once: 'once no workflow reads them, ' }),
      ].join('\n'),
    );
  }
  if (unread.length > 0) {
    p.log.warn(
      `could not read what the github environment ${andList(unread.map((u) => u.envName))} ` +
        `${unread.length === 1 ? 'holds' : 'hold'} (gh said: ` +
        `${[...new Set(unread.map((u) => u.reason))].join('; ')}), so any copy an earlier ` +
        `vibecarbon made there for its old deploy workflow stays, ${SIGNATURE} among them, a ` +
        `cluster-admin credential. look with: gh secret list --env ${unread[0].envName} --repo ${slug}`,
    );
  }

  result.removed = removed.flatMap(({ envName, entries, environment }) => [
    ...entries.map((e) => `${envName}:${e.name}`),
    ...(environment ? [envName] : []),
  ]);
  result.failed = failed.map((f) =>
    f.kind === 'environment' ? f.envName : `${f.envName}:${f.name}`,
  );
  result.kept = kept.map((k) => `${k.envName}:${k.name}`);
  return result;
}
