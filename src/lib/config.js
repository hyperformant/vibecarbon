/**
 * Project configuration management
 */

import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { vibecarbonHome } from './vibecarbon-home.js';

/**
 * The project config's file name. Only this module builds its path, and only
 * updateProjectConfig writes it (census: tests/unit/config/no-stale-save-census.test.ts).
 */
export const CONFIG_FILE = '.vibecarbon.json';

/**
 * The project's state file: what deploys and this machine record. It sits in
 * the git-ignored `.vibecarbon/` directory, so it is never committed.
 */
export const STATE_FILE = join('.vibecarbon', 'state.json');

/**
 * Which file owns each top-level key of the project config. Callers read and
 * write one merged object; this table is how the write splits it. A key that
 * is not listed cannot be saved, so a new key is placed here on purpose
 * (census: tests/unit/config/project-key-census.test.ts).
 */
export const PROJECT_KEY_OWNER = Object.freeze({
  // committed: .vibecarbon.json
  projectName: 'config',
  projectId: 'config',
  bucketSalt: 'config',
  stateBucketGeneration: 'config',
  stateBucket: 'config', // the hand-set pin
  templateVersion: 'config',
  fileChecksums: 'config',
  services: 'config',
  stateEncryption: 'config',
  cicdEnabled: 'config',
  github: 'config',
  stateStore: 'config', // where the state file's copy lives (lib/state-copy.js)
  // not committed: .vibecarbon/state.json
  environments: 'state',
  destroyedEnvironments: 'state',
  operatorCidrs: 'state',
  retiredAppKeys: 'state',
  provider: 'state',
});

/** Whether `cwd` has a project config file. */
export function projectConfigExists(cwd = process.cwd()) {
  return existsSync(join(cwd, CONFIG_FILE));
}

/** The one shape either project file may hold. Anything else read as empty would be replaced by the next write. */
function assertJsonObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} is not a JSON object; fix it and rerun`);
  }
}

/**
 * The state file's keys and its revision counter, and `config` merged with
 * them. A missing state file is empty. A key in both files is refused: the
 * state file would shadow a hand edit of the other.
 */
function mergeStateFile(config, cwd) {
  assertJsonObject(config, join(cwd, CONFIG_FILE));
  const statePath = join(cwd, STATE_FILE);
  let rev = 0;
  let state = {};
  if (existsSync(statePath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf-8'));
    } catch (err) {
      throw new Error(`${statePath} is not valid JSON (${err.message}); fix it and rerun`);
    }
    assertJsonObject(parsed, statePath);
    ({ rev = 0, ...state } = parsed);
    if (!Number.isSafeInteger(rev) || rev < 0) {
      throw new Error(`${statePath} has a "rev" that is not a whole number; fix it and rerun`);
    }
  }
  for (const key of Object.keys(state)) {
    if (!Object.hasOwn(config, key)) continue;
    if (!Object.hasOwn(PROJECT_KEY_OWNER, key)) {
      throw new Error(
        `"${key}" is in both ${CONFIG_FILE} and ${STATE_FILE}, and it is not a key vibecarbon ` +
          'keeps. Remove it from both, then run this again.',
      );
    }
    const [keeper, other] =
      PROJECT_KEY_OWNER[key] === 'config' ? [CONFIG_FILE, STATE_FILE] : [STATE_FILE, CONFIG_FILE];
    throw new Error(
      `"${key}" is in both ${CONFIG_FILE} and ${STATE_FILE}. vibecarbon keeps it in ${keeper}, ` +
        `so remove it from ${other}, then run this again.`,
    );
  }
  return { rev, state, merged: { ...config, ...state } };
}

/**
 * The project config as written: .vibecarbon.json merged with the state
 * file. Null when there is no .vibecarbon.json.
 *
 * @param {string} [cwd]
 * @returns {object|null}
 */
export function readProjectConfigFile(cwd = process.cwd()) {
  const configPath = join(cwd, CONFIG_FILE);
  if (!existsSync(configPath)) return null;
  return mergeStateFile(JSON.parse(readFileSync(configPath, 'utf-8')), cwd).merged;
}

/**
 * The project config of `cwd`, or null when it is not a project (no
 * .vibecarbon.json). Nothing is made up from other files.
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {object|null}
 */
export function loadProjectConfig(cwd = process.cwd()) {
  return readProjectConfigFile(cwd);
}

/** How long a writer waits for another process's config write before refusing. */
const CONFIG_LOCK_TIMEOUT_MS = 30_000;
/** A lock file with no readable pid yet is trusted for this long (its writer is mid-create). */
const UNREADABLE_LOCK_GRACE_MS = 5_000;
const CONFIG_LOCK_POLL_MS = 25;
/** A wait this long gets one stderr line, so a queued write never reads as a hang. */
const CONFIG_LOCK_NOTICE_MS = 1_000;

/** Lock paths this process holds right now: a nested call would wait on itself. */
const heldConfigLocks = new Set();

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the pid exists under another user, so it is alive.
    return err?.code === 'EPERM';
  }
}

/**
 * The holder of an existing lock file: its pid, the text it holds, and
 * whether it is stale (a dead pid, or no pid long after its create).
 */
function inspectLock(lockPath) {
  let text;
  let st;
  try {
    st = statSync(lockPath);
    text = readFileSync(lockPath, 'utf-8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { gone: true };
    throw err;
  }
  const pid = /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
  if (pid === null) {
    return { pid: null, text, stale: Date.now() - st.mtimeMs > UNREADABLE_LOCK_GRACE_MS };
  }
  // Our own pid on a lock we do not hold is a leftover of a recycled pid.
  return { pid, text, stale: pid === process.pid || !pidAlive(pid) };
}

/** Create `path` exclusively, holding this pid. False when it already exists. */
function createLockFile(path) {
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Remove a stale lock, one breaker at a time: two waiters that both judged
 * the same lock stale must not have the second remove the fresh lock the
 * first one took after its break. Under `<lock>.break` the lock is re-read
 * and removed only if it still holds the stale text: a fresh lock can only
 * appear once the stale one is gone, and only a breaker removes that.
 */
function breakStaleLock(lockPath, stale) {
  const breakPath = `${lockPath}.break`;
  if (!createLockFile(breakPath)) {
    // Another process is breaking it right now (microseconds), or crashed
    // mid-break: clear a dead breaker's file, otherwise wait and retry.
    const breaker = inspectLock(breakPath);
    if (!breaker.gone && breaker.stale) {
      try {
        unlinkSync(breakPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    } else {
      sleepSync(CONFIG_LOCK_POLL_MS);
    }
    return;
  }
  try {
    const now = inspectLock(lockPath);
    if (!now.gone && now.text === stale.text) unlinkSync(lockPath);
  } finally {
    unlinkSync(breakPath);
  }
}

/**
 * Take `.vibecarbon.json.lock` (O_EXCL, so exactly one process wins across
 * terminals), waiting up to `timeoutMs` for a live holder. A lock whose holder
 * pid is dead is broken. Returns the release.
 */
function acquireConfigLock(lockPath, timeoutMs) {
  if (heldConfigLocks.has(lockPath)) {
    throw new Error(
      'updateProjectConfig: nested call while this process holds the config lock; ' +
        'make the change inside the outer mutator',
    );
  }
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let noticed = false;
  for (;;) {
    if (!createLockFile(lockPath)) {
      const holder = inspectLock(lockPath);
      if (holder.gone) continue;
      if (holder.stale) {
        breakStaleLock(lockPath, holder);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `${lockPath} is held by pid ${holder.pid ?? 'unknown'} (another vibecarbon command ` +
            `writing the project config); waited ${Math.round(timeoutMs / 1000)}s. ` +
            'If no vibecarbon command is running, delete the lock file and rerun.',
        );
      }
      if (!noticed && Date.now() - startedAt >= CONFIG_LOCK_NOTICE_MS) {
        noticed = true;
        process.stderr.write(
          `waiting for ${lockPath}, held by pid ${holder.pid ?? 'unknown'} ` +
            `(another vibecarbon command is writing the project config)\n`,
        );
      }
      sleepSync(CONFIG_LOCK_POLL_MS);
      continue;
    }
    heldConfigLocks.add(lockPath);
    return () => {
      heldConfigLocks.delete(lockPath);
      try {
        // Only our lock: a breaker can only have removed it if our pid read dead.
        if (readFileSync(lockPath, 'utf-8').trim() === String(process.pid)) unlinkSync(lockPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    };
  }
}

/**
 * Write one of the two project files atomically: `<file>.tmp` in the same
 * directory, fsync, rename over the file, fsync the directory. A crash at any
 * point leaves either the old file or the new one, never a truncated one. The
 * file keeps its permission bits (set with fchmod, so the umask cannot narrow
 * them). A symlinked .vibecarbon.json is replaced by a regular file holding
 * the new config; the link's target is left as it was.
 * Internal: every write goes through updateProjectConfig.
 */
function saveProjectConfig(file, config, cwd) {
  writeProjectFile(file, `${JSON.stringify(config, null, 2)}\n`, cwd);
}

/** The atomic write under saveProjectConfig, for content that is already bytes. */
function writeProjectFile(file, content, cwd) {
  const configPath = join(cwd, file);
  // .vibecarbon/ may not exist before the first state write.
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.tmp`;
  // Keep the file's mode: the rename replaces the inode.
  const mode = existsSync(configPath) ? statSync(configPath).mode & 0o777 : 0o644;
  const fd = openSync(tmpPath, 'w', mode);
  try {
    fchmodSync(fd, mode);
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // the original file is intact either way; the rename error is the cause
    }
    throw err;
  }
  try {
    const dirFd = openSync(dirname(configPath), 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is unsupported on some filesystems; the rename is atomic regardless.
  }
}

/**
 * The one way to change the project config: under the cross-process config
 * lock, reload both files from disk, apply `mutator` to the merged object,
 * split the result by PROJECT_KEY_OWNER and write each file that changed,
 * atomically.
 *
 * .vibecarbon.json is written before the state file. Only a destroy changes
 * both at once (it removes the environment and rotates
 * stateBucketGeneration), and a crash between the two writes then leaves the
 * rotation done and the environment still listed, which a rerun of destroy
 * finishes. The other order would leave the environment gone and the old
 * bucket name in use.
 *
 * The mutator receives the freshly read config and either changes it in
 * place or returns a replacement. Patch only the fields you own: whatever another
 * step or another terminal saved since you last read is in `config` and must
 * be kept. A mutator that throws writes nothing. It must be synchronous.
 *
 * @param {(config: object) => object|void} mutator
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @param {{ lockTimeoutMs?: number }} [opts]
 * @returns {object} the config as written
 */
export function updateProjectConfig(
  mutator,
  cwd = process.cwd(),
  { lockTimeoutMs = CONFIG_LOCK_TIMEOUT_MS } = {},
) {
  const configPath = join(cwd, CONFIG_FILE);
  const release = acquireConfigLock(`${configPath}.lock`, lockTimeoutMs);
  try {
    let onDisk = {};
    const hasConfigFile = existsSync(configPath);
    if (hasConfigFile) {
      try {
        onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
      } catch (err) {
        throw new Error(`${configPath} is not valid JSON (${err.message}); fix it and rerun`);
      }
    }
    const { rev, state, merged: current } = mergeStateFile(onDisk, cwd);
    // Taken before the mutator runs: it changes these objects in place. A
    // missing .vibecarbon.json always counts as changed, so a state file never
    // exists without it (the reader takes that for "no project").
    const was = {
      config: hasConfigFile ? JSON.stringify(onDisk) : null,
      state: JSON.stringify(state),
    };
    const unchanged = JSON.stringify(current);
    const returned = mutator(current);
    if (typeof returned?.then === 'function') {
      throw new Error(
        'updateProjectConfig: the mutator must be synchronous (it runs under the lock)',
      );
    }
    const next = returned ?? current;
    // A no-op mutator writes nothing (and never creates a missing file).
    if (JSON.stringify(next) === unchanged) return next;
    const split = { config: {}, state: {} };
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) continue; // JSON drops it
      if (!Object.hasOwn(PROJECT_KEY_OWNER, key)) {
        // `state` is the state file as read: the mutator changes `current`, never it.
        throw new Error(
          `"${key}" is not a key vibecarbon keeps, so the project config was not saved. ` +
            `Remove it from ${Object.hasOwn(state, key) ? STATE_FILE : CONFIG_FILE}, then run this again.`,
        );
      }
      split[PROJECT_KEY_OWNER[key]][key] = value;
    }
    if (JSON.stringify(split.config) !== was.config) {
      saveProjectConfig(CONFIG_FILE, split.config, cwd);
    }
    if (JSON.stringify(split.state) !== was.state) {
      saveProjectConfig(STATE_FILE, { rev: rev + 1, ...split.state }, cwd);
    }
    return next;
  } finally {
    release();
  }
}

// The three calls below are for lib/state-copy.js, which keeps a copy of the
// state file in the project's state bucket (and for the e2e check that reads
// the copy back). They work on the file's bytes: the copy is compared and sent
// byte for byte.

/** Run `fn` under the project's config lock, the one updateProjectConfig takes. */
function withConfigLock(cwd, fn) {
  const release = acquireConfigLock(`${join(cwd, CONFIG_FILE)}.lock`, CONFIG_LOCK_TIMEOUT_MS);
  try {
    return fn();
  } finally {
    release();
  }
}

/**
 * The state file's bytes as they are on disk, or null when there is none.
 * @param {string} [cwd]
 * @returns {Buffer|null}
 */
export function readStateFileBytes(cwd = process.cwd()) {
  try {
    return readFileSync(join(cwd, STATE_FILE));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Replace the state file with `bytes` (the bucket's copy), under the config
 * lock, only if the file is still what the caller decided on: `expected`, its
 * bytes then, or null for no file. A command that wrote meanwhile keeps what
 * it wrote.
 *
 * @param {Buffer} bytes
 * @param {Buffer|null} expected
 * @param {string} [cwd]
 * @returns {boolean} whether the file was replaced
 */
export function adoptStateFile(bytes, expected, cwd = process.cwd()) {
  return withConfigLock(cwd, () => {
    const now = readStateFileBytes(cwd);
    if (expected === null ? now !== null : !now?.equals(expected)) return false;
    writeProjectFile(STATE_FILE, bytes, cwd);
    return true;
  });
}

/**
 * Raise the state file's `rev` to at least `minRev`, under the config lock.
 * A hand edit changes the file and not its revision, and the copy sent to the
 * bucket has to outrank the one it replaces.
 *
 * @param {number} minRev
 * @param {string} [cwd]
 */
export function bumpStateRev(minRev, cwd = process.cwd()) {
  withConfigLock(cwd, () => {
    const { rev = 0, ...state } = JSON.parse(readFileSync(join(cwd, STATE_FILE), 'utf-8'));
    if (rev < minRev) saveProjectConfig(STATE_FILE, { rev: minRev, ...state }, cwd);
  });
}

/**
 * Load S3 configuration for a specific environment
 *
 * @param {string} envName - Environment name (e.g., 'prod', 'staging')
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {object|null} - S3 config or null if not configured
 */
export function loadS3Config(envName, cwd = process.cwd()) {
  const config = loadProjectConfig(cwd);
  return config?.environments?.[envName]?.s3 || null;
}

// ============================================================================
// GLOBAL PROJECT REGISTRY (~/.vibecarbon/projects.json)
// ============================================================================

/**
 * Ensure the global config directory exists with secure permissions
 *
 * @param {string} [configDir] - Config directory (default: ~/.vibecarbon/)
 */
function ensureConfigDir(configDir = vibecarbonHome()) {
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }
}

/** @param {unknown} entry */
function isProjectRecord(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    typeof (/** @type {{path?: unknown}} */ (entry).path) === 'string'
  );
}

/**
 * Load the global project registry
 *
 * @param {string} [configDir] - Config directory for testability
 * @returns {{ projects: Array<{ name: string, path: string, createdAt: string, updatedAt: string }> }}
 */
export function loadGlobalRegistry(configDir = vibecarbonHome()) {
  const registryPath = join(configDir, 'projects.json');
  if (!existsSync(registryPath)) {
    return { projects: [] };
  }

  try {
    const content = readFileSync(registryPath, 'utf-8');
    const data = JSON.parse(content);
    if (!Array.isArray(data.projects)) {
      return { projects: [] };
    }
    // The file is on the operator's disk, so an entry may be anything. Keep
    // only project records: a registry once held 610 `null` entries, and
    // every caller reads `.path`. The next write saves the healed list.
    // (Nothing here wrote them: a hand-run cleanup script used `delete` on
    // the array, and JSON writes the holes that leaves as `null`.)
    return { ...data, projects: data.projects.filter(isProjectRecord) };
  } catch {
    return { projects: [] };
  }
}

/**
 * Register (or update) a project in the global registry.
 * Upserts by resolved absolute path.
 *
 * @param {string} name - Project name
 * @param {string} projectPath - Project directory path
 * @param {string} [configDir] - Config directory for testability
 */
export function registerProject(name, projectPath, configDir = vibecarbonHome()) {
  ensureConfigDir(configDir);
  const absPath = resolve(projectPath);
  const registry = loadGlobalRegistry(configDir);

  const existing = registry.projects.find((p) => p.path === absPath);
  const now = new Date().toISOString();

  if (existing) {
    existing.name = name;
    existing.updatedAt = now;
  } else {
    registry.projects.push({ name, path: absPath, createdAt: now, updatedAt: now });
  }

  const registryPath = join(configDir, 'projects.json');
  writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Remove registry entries where the directory no longer exists.
 *
 * @param {string} [configDir] - Config directory for testability
 */
export function cleanStaleProjects(configDir = vibecarbonHome()) {
  const registry = loadGlobalRegistry(configDir);
  const before = registry.projects.length;
  registry.projects = registry.projects.filter((p) => existsSync(p.path));

  if (registry.projects.length !== before) {
    const registryPath = join(configDir, 'projects.json');
    writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  }
}

// ============================================================================
// PROJECT DETECTION UTILITIES
// ============================================================================

/**
 * Check if docker-compose.yml exists in the given directory
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {boolean}
 */
export function hasDockerCompose(cwd = process.cwd()) {
  return existsSync(join(cwd, 'docker-compose.yml'));
}

/**
 * Walk up from `startDir` looking for the root of the Vibecarbon project it
 * sits inside, and return that directory (null once the filesystem root is
 * reached). `startDir` itself is checked first.
 *
 * The same predicate as `assertInProjectDir`, applied upward: the directory
 * carries `.vibecarbon.json` and `docker-compose.yml`.
 *
 * @param {string} [startDir] - Directory to start from
 * @returns {string|null} - Absolute project root, or null if there is none
 */
export function findProjectRoot(startDir = process.cwd()) {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, CONFIG_FILE)) && hasDockerCompose(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
