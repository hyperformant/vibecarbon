/**
 * Stale Pulumi stacks in the state bucket. The e2e sweeps delete a run's
 * cloud resources but never the stack that recorded them, so dead stacks
 * piled up: on 2026-11-13 five abandoned CI stacks were removed by hand, each
 * only after every resource it recorded returned 404 by id. This is that
 * check, done by the sweep.
 *
 * A stack is `.pulumi/stacks/<project>/<stack>.json` plus a `.json.bak`.
 *
 * Rules:
 * - Only projects the caller owns (the lifecycle sweep passes the run's own
 *   project, the CI sweep the `citest-` prefix). Anything else is not ours.
 * - Decide on the `.json` when it exists, else on an orphan `.bak`, and read
 *   it just before deciding: a listing is minutes old by the time a run
 *   finishes, and a stack another run is writing must be judged as it is now.
 * - Delete only when that file reads and every resource it recorded probes
 *   `gone` (a 404 by id). Zero recorded resources counts as gone. A resource
 *   that still answers, one that errors, one with no probe for its type, an
 *   unreadable file and an incomplete listing all keep the stack, with one
 *   log line naming why. A wrong delete orphans live cloud resources; a wrong
 *   keep costs one S3 object.
 * - A pending operation keeps the stack, and so does an incomplete stacks
 *   listing (nothing is deleted that pass).
 * - Delete history and locks first, then the backup, then the stack file in
 *   its own call, so a half-done delete leaves a stack the next sweep finds
 *   and finishes.
 * - A project's state copy (`vibecarbon/<project>/`) goes once none of its
 *   stacks is kept (sweepStateCopies).
 * - Never a failed sweep. Stacks cost nothing, so every failure is a warning.
 */

export interface StateStoreApi {
  /** Keys under a prefix; complete=false when a page was unreadable. */
  list(prefix: string): Promise<{ keys: string[]; complete: boolean }>;
  /** Parsed JSON of one key, null when it is missing or unreadable. */
  read(key: string): Promise<unknown | null>;
  /** Delete keys; returns the ones now gone (deleted now, or already absent). */
  remove(keys: string[]): Promise<string[]>;
}

export interface RecordedResource {
  type: string;
  id: string;
  urn?: string;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
}

export type ProbeResult = 'gone' | 'present' | 'unknown';
export type ResourceProbe = (r: RecordedResource) => Promise<ProbeResult>;

const STACKS = '.pulumi/stacks/';
const STATE_COPIES = 'vibecarbon/';
const PROBE_CONCURRENCY = 4;

/**
 * The resources a stack file records, from `checkpoint.latest.resources`.
 * Type and id stay plain JSON even when other fields are secrets, so no
 * passphrase is needed. Pulumi's own `pulumi:*` types (the stack, providers)
 * and resources without an id (never created) are dropped. An absent
 * `latest` is an empty stack.
 */
export function recordedResources(stackFile: unknown): RecordedResource[] {
  const resources = (stackFile as { checkpoint?: { latest?: { resources?: unknown } } } | null)
    ?.checkpoint?.latest?.resources;
  if (!Array.isArray(resources)) return [];
  return resources.filter(
    (r): r is RecordedResource =>
      r != null &&
      typeof r.type === 'string' &&
      !r.type.startsWith('pulumi:') &&
      typeof r.id === 'string' &&
      r.id !== '',
  );
}

/**
 * Whether a stack file has the shape recordedResources reads: an object with
 * a `checkpoint` object whose `latest` is absent (an empty stack) or an
 * object whose `resources` is absent or an array. Anything else (another
 * state version, a string, `{}`) may hold resources this code cannot see, so
 * the sweep keeps it instead of reading it as empty.
 */
export function isRecognizedStackFile(stackFile: unknown): boolean {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObj(stackFile) || !isObj(stackFile.checkpoint)) return false;
  const latest = stackFile.checkpoint.latest;
  if (latest === undefined) return true;
  if (!isObj(latest)) return false;
  return latest.resources === undefined || Array.isArray(latest.resources);
}

/**
 * An in-flight create from a killed run has no id yet and may exist at the
 * provider (shape: src/lib/iac/state-pending.js), so it is not "recorded".
 */
function hasPendingOperations(stackFile: unknown): boolean {
  const ops = (stackFile as { checkpoint?: { latest?: { pending_operations?: unknown } } } | null)
    ?.checkpoint?.latest?.pending_operations;
  return Array.isArray(ops) && ops.length > 0;
}

interface StackKeys {
  project: string;
  stack: string;
  json?: string;
  bak?: string;
  /** A `<stack>.json.gz` / `.json.zst` exists: a stack file this sweep cannot read. */
  compressed?: string;
}

function groupStacks(keys: string[], ownsProject: (p: string) => boolean): StackKeys[] {
  const byName = new Map<string, StackKeys>();
  for (const key of keys) {
    if (!key.startsWith(STACKS)) continue;
    const parts = key.slice(STACKS.length).split('/');
    if (parts.length !== 2) continue;
    const [project, file] = parts;
    const compression = /\.json\.(gz|zst)$/.exec(file);
    const isBak = file.endsWith('.json.bak');
    if (!compression && !isBak && !file.endsWith('.json')) continue;
    if (!ownsProject(project)) continue;
    const suffixLength = compression
      ? compression[0].length
      : isBak
        ? '.json.bak'.length
        : '.json'.length;
    const stack = file.slice(0, file.length - suffixLength);
    const id = `${project}/${stack}`;
    const entry = byName.get(id) ?? { project, stack };
    if (compression) entry.compressed = key;
    else if (isBak) entry.bak = key;
    else entry.json = key;
    byName.set(id, entry);
  }
  return [...byName.values()];
}

async function probeAll(
  resources: RecordedResource[],
  probe: ResourceProbe,
  warn: (msg: string) => void,
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = new Array(resources.length);
  let next = 0;
  const worker = async () => {
    while (next < resources.length) {
      const i = next++;
      try {
        results[i] = await probe(resources[i]);
      } catch (e) {
        warn(`probe of ${resources[i].type} ${resources[i].id} threw: ${errText(e)}`);
        results[i] = 'unknown';
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, resources.length) }, worker));
  return results;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Delete the owned stacks whose every recorded resource is gone. Never throws. */
export async function sweepRunStacks(
  tag: string,
  ownsProject: (pulumiProject: string) => boolean,
  store: StateStoreApi,
  probe: ResourceProbe,
  listPrefix: string = STACKS,
): Promise<{ deleted: string[]; kept: string[] }> {
  const deleted: string[] = [];
  const kept: string[] = [];
  let stacks: StackKeys[];
  try {
    const listing = await store.list(listPrefix);
    stacks = groupStacks(listing.keys, ownsProject);
    if (!listing.complete) {
      // A .json on an unreadable page next to its .bak on a readable one
      // looks like an orphan .bak, and the stale backup would decide.
      console.warn(`${tag} [sweep] State listing incomplete; no stack is deleted this pass`);
      return { deleted, kept: stacks.map((s) => `${s.project}/${s.stack}`) };
    }
  } catch (e) {
    console.warn(`${tag} [sweep] Stack cleanup skipped: ${errText(e)}`);
    return { deleted, kept };
  }

  for (const s of stacks) {
    const name = `${s.project}/${s.stack}`;
    const keep = (why: string) => {
      kept.push(name);
      console.log(`${tag} [sweep] Stack ${name} kept: ${why}`);
    };
    const warn = (msg: string) => console.warn(`${tag} [sweep] Stack ${name}: ${msg}`);
    try {
      if (s.compressed) {
        keep('compressed stack file, not judged');
        continue;
      }
      const decidedOn = s.json ?? (s.bak as string);
      const file = await store.read(decidedOn);
      if (file == null) {
        keep(`could not read ${decidedOn}`);
        continue;
      }
      if (!isRecognizedStackFile(file)) {
        keep('unrecognized stack file');
        continue;
      }
      if (hasPendingOperations(file)) {
        keep('it has a pending operation (a create may exist at the provider)');
        continue;
      }
      const resources = recordedResources(file);
      const results = await probeAll(resources, probe, warn);
      const blocker = results.findIndex((r) => r !== 'gone');
      if (blocker !== -1) {
        const r = resources[blocker];
        keep(
          results[blocker] === 'present'
            ? `${r.type} ${r.id} still exists`
            : `${r.type} ${r.id} could not be confirmed gone`,
        );
        continue;
      }
      const history = await store.list(`.pulumi/history/${s.project}/${s.stack}/`);
      const locks = await store.list(`.pulumi/locks/organization/${s.project}/${s.stack}/`);
      if (!history.complete || !locks.complete) {
        keep('history or lock listing incomplete');
        continue;
      }
      const aux = [...history.keys, ...locks.keys];
      const auxGone = aux.length === 0 ? [] : await store.remove(aux);
      if (aux.some((k) => !auxGone.includes(k))) {
        keep('history or lock delete incomplete');
        continue;
      }
      // The backup first and the stack file in its own later call, so a
      // half failure leaves the .json, never a stale orphan .bak judged alone.
      let incomplete = false;
      for (const key of [s.bak, s.json]) {
        if (key === undefined) continue;
        const gone = await store.remove([key]);
        if (!gone.includes(key)) {
          incomplete = true;
          break;
        }
      }
      if (incomplete) {
        keep('stack file delete incomplete');
        continue;
      }
      deleted.push(name);
    } catch (e) {
      warn(`left alone: ${errText(e)}`);
      if (!kept.includes(name)) kept.push(name);
    }
  }
  if (deleted.length > 0) {
    console.log(`${tag} [sweep] Deleted ${deleted.length} stale stack(s): ${deleted.join(', ')}`);
  }
  await sweepStateCopies(tag, ownsProject, store, listPrefix, kept);
  return { deleted, kept };
}

/**
 * A project's state file has a copy in this bucket
 * (`vibecarbon/<project>/state.json`, src/lib/state-copy.js). A clean final
 * destroy deletes it; a run that died earlier leaves it, and one that died
 * before its first stack left a copy and no stack. So the copy of an owned
 * project goes unless one of its stacks was kept this pass. Never throws.
 */
async function sweepStateCopies(
  tag: string,
  ownsProject: (pulumiProject: string) => boolean,
  store: StateStoreApi,
  listPrefix: string,
  kept: string[],
): Promise<void> {
  try {
    const keptProjects = new Set(kept.map((name) => name.split('/')[0]));
    const copies = await store.list(`${STATE_COPIES}${listPrefix.slice(STACKS.length)}`);
    const stale = copies.keys.filter((key) => {
      const project = key.slice(STATE_COPIES.length).split('/')[0];
      return ownsProject(project) && !keptProjects.has(project);
    });
    if (stale.length === 0) return;
    const gone = await store.remove(stale);
    if (gone.length > 0) {
      console.log(`${tag} [sweep] Deleted ${gone.length} stale state file(s): ${gone.join(', ')}`);
    }
  } catch (e) {
    console.warn(`${tag} [sweep] State copy cleanup skipped: ${errText(e)}`);
  }
}
