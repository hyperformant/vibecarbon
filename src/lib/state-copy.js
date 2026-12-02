/**
 * The project's state, copied to its state bucket.
 *
 * `.vibecarbon/state.json` is git-ignored, so another machine has none of it:
 * no environments, and none of the journals that say a failover or a scale is
 * half done. Once a deploy has created the state bucket, the file is also kept
 * there as `vibecarbon/<project>/state.json`, byte for byte, and the committed
 * `.vibecarbon.json` records where under `stateStore`.
 *
 * One function, syncProjectState, brings the two together. It runs when a
 * command starts (src/cli.js), when it ends, when a deploy first has a bucket,
 * and before each guarded step (the four journal setters). A project with no
 * `stateStore` is local only: the function returns before any network call.
 *
 * Neither side ever replaces the other when both changed. `.vibecarbon/state.synced`
 * holds the document this machine last knew to be equal on both sides, and
 * decideSync compares the three. A conflict is the operator's to choose.
 *
 * Every call is one attempt under a 10 s abort signal (STATE_COPY_TIMEOUT_MS).
 * There is no retry: what could not be sent stays in the local file, and the
 * next command sends it. The bucket is never created or probed for this: the
 * pointer is written only after the deploy's own bucket check returned.
 *
 * The provider classes and the S3 client load only once there is a pointer.
 */

import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import {
  adoptStateFile,
  bumpStateRev,
  readProjectConfigFile,
  readStateFileBytes,
} from './config.js';
import { readOperatorVar } from './operator-env.js';
import { perfAsync } from './perf.js';
import { STATE_COPY_TIMEOUT_MS } from './s3-timeouts.js';

/**
 * The object's key. Per project, because a pinned bucket is shared, and
 * outside `.pulumi/`, where Pulumi lists `stacks/<project>/*.json` as stacks.
 * @param {string} projectName
 */
export function stateCopyKey(projectName) {
  return `vibecarbon/${projectName}/state.json`;
}

/**
 * @typedef {{ rev: number, sha: string }} DocId
 * @typedef {DocId & { bytes: Buffer, doc: object }} Doc
 */

/**
 * What to do with the local document, the one last synced and the bucket's.
 * Each is `{ rev, sha }` or absent. First match wins.
 *
 * @param {{ local?: DocId|null, synced?: DocId|null, remote?: DocId|null }} sides
 * @returns {'none'|'push'|'adopt'|'in-sync'|'conflict'}
 */
export function decideSync({ local, synced, remote }) {
  if (!remote) return local ? 'push' : 'none';
  if (!local) return 'adopt';
  if (remote.sha === local.sha) return 'in-sync';
  // The bucket holds nothing this machine has not seen: it is unchanged, or
  // the read returned an older revision than the one last synced (Hetzner has
  // answered late for a just-written object). Never a reason to roll back.
  if (synced && (remote.sha === synced.sha || remote.rev < synced.rev)) return 'push';
  // This machine has no changes of its own and the bucket moved on.
  if (synced && local.sha === synced.sha && remote.rev > local.rev) return 'adopt';
  return 'conflict';
}

/**
 * The unfinished journals a state document holds, as `<env> <journal>`.
 * @param {{ environments?: Record<string, any> }|null|undefined} doc
 * @returns {string[]}
 */
export function openJournals(doc) {
  return Object.entries(doc?.environments ?? {}).flatMap(([env, record]) =>
    [
      record?.ha?.failoverInFlight && 'failover in flight',
      record?.ha?.writeFence && 'write fence',
      record?.ha?.writeFence?.cutover && 'scale cutover',
      record?.pendingServerState?.length > 0 && 'server replacement',
    ]
      .filter(Boolean)
      .map((journal) => `${env} ${journal}`),
  );
}

/** @returns {Doc|null} */
function docOf(bytes, what) {
  if (!bytes) return null;
  let doc;
  try {
    doc = JSON.parse(bytes.toString('utf-8'));
  } catch {
    doc = null;
  }
  const rev = doc?.rev ?? 0;
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc) || !Number.isSafeInteger(rev)) {
    throw new Error(`${what} is not a state document`);
  }
  return { bytes, doc, rev, sha: createHash('sha256').update(bytes).digest('hex') };
}

/** How an unreadable local document is named. A label, never a path. */
const LOCAL = "this machine's state file";

const markerPath = (cwd) => join(cwd, '.vibecarbon', 'state.synced');

/** The marker, or null when there is none or it is for another bucket. */
function readMarker(cwd, bucket) {
  try {
    const marker = JSON.parse(readFileSync(markerPath(cwd), 'utf-8'));
    return marker?.bucket === bucket ? marker : null;
  } catch {
    return null;
  }
}

/**
 * Record `doc` as equal on both sides. A marker another command wrote
 * meanwhile for a later revision stays: replacing it with an older one would
 * make that command's push look like someone else's change.
 */
function markSynced(cwd, bucket, { rev, sha }) {
  if (readMarker(cwd, bucket)?.rev > rev) return;
  const path = markerPath(cwd);
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ bucket, rev, sha })}\n`);
  renameSync(`${path}.tmp`, path);
}

/** One attempt under the 10 s signal. */
async function bounded(name, call) {
  const abortSignal = AbortSignal.timeout(STATE_COPY_TIMEOUT_MS);
  try {
    return await perfAsync(name, () => call({ maxAttempts: 1, abortSignal }));
  } catch (err) {
    // The SDK words an abort "Request aborted". The signal's own reason is a
    // TimeoutError, which describeS3Error words as no answer from the endpoint.
    throw abortSignal.aborted ? abortSignal.reason : err;
  }
}

/**
 * Delete the bucket's copy: `destroy -purge` took the project's last
 * environment. A bucket or a key that is not there is what was asked for.
 * Throws with the reason in plain words.
 * @param {object} store - an object storage client for the bucket's region
 * @param {string} bucket
 * @param {string} projectName
 */
export async function deleteStateCopy(store, bucket, projectName) {
  const { describeS3Error, isS3NotFound } = await import('./providers/s3-base.js');
  try {
    await bounded('stateCopy.delete', (opts) =>
      store.deleteObjectKeys(bucket, [stateCopyKey(projectName)], opts),
    );
  } catch (err) {
    if (isS3NotFound(err)) return;
    throw new Error(describeS3Error(err, { endpoint: store.endpoint }));
  }
}

/**
 * Send a journal its setter just wrote, before the step it guards starts.
 * When it did not reach the bucket, `undo` puts the local file back as it was
 * and the refusal is rethrown: the step must not start, and no journal may
 * say it did.
 * @param {{ what: string, step: string }} guard
 * @param {() => void} undo
 */
export async function sendGuardJournal(guard, undo) {
  try {
    await syncProjectState(process.cwd(), { when: 'guard', guard });
  } catch (err) {
    try {
      undo();
    } catch {
      // The refusal is the cause. A journal left behind errs on the safe side.
    }
    throw err;
  }
}

/** Warnings and notes go to stderr: stdout belongs to the command. */
const STDERR_LOG = {
  info: (message) => p.log.info(message, { output: process.stderr }),
  warn: (message) => p.log.warn(message, { output: process.stderr }),
};

/**
 * Bring the local state file and the bucket's copy together.
 *
 * - `start`: before a command runs. Takes the bucket's copy when this machine
 *   has none or has no changes of its own, sends what an earlier command left
 *   unsent, and throws (the command must not run) when this machine has no
 *   copy and the bucket's cannot be read, or when both sides changed and there
 *   is no `prompt` to ask.
 * - `end`: after a command, or once a deploy's bucket exists. Sends this run's
 *   changes. Never throws for a failed send: it warns, and the next command
 *   sends them.
 * - `guard`: right after a journal was written locally, before the step it
 *   guards. Throws unless the journal reached the bucket.
 *
 * @param {string} [cwd]
 * @param {object} opts
 * @param {'start'|'end'|'guard'} opts.when
 * @param {object} [opts.store] - an object storage client for the state
 *   bucket's region (the deploy passes the one it just verified). Without it
 *   one is built from the pointer and the provider's storage key pair.
 * @param {(question: { message: string, options: Array<{ value: 'bucket'|'machine', label: string, hint: string }> }) => Promise<'bucket'|'machine'>} [opts.prompt]
 *   asks which copy to keep on a conflict (`start` only).
 * @param {{ what: string, step: string }} [opts.guard] - for `guard`: what is
 *   being recorded and the step that waits on it.
 * @param {{ info: (m: string) => void, warn: (m: string) => void }} [opts.log]
 */
export async function syncProjectState(
  cwd = process.cwd(),
  { when, store, prompt, guard, log = STDERR_LOG } = {},
) {
  let config;
  try {
    config = readProjectConfigFile(cwd);
  } catch {
    // An unreadable project config is the command's to report, in its own words.
    return;
  }
  const pointer = config?.stateStore;
  if (!pointer) return;
  const { bucket } = pointer;
  const key = stateCopyKey(config.projectName);

  let local = docOf(readStateFileBytes(cwd), LOCAL);
  const synced = readMarker(cwd, bucket);
  // Nothing to send, so no network call.
  if (when === 'end' && (!local || local.sha === synced?.sha)) return;

  /** A read or write that did not happen: `why` in plain words. */
  const failed = (why, vars) => {
    if (when === 'guard') {
      throw new Error(
        `could not record ${guard.what} in the state bucket ${bucket} (${why}), so ${guard.step} ` +
          'did not start. Nothing was changed. Check your connection, then run this again.',
      );
    }
    if (when === 'end') {
      return log.warn(
        `could not save this run's changes to the state bucket ${bucket} (${why}). They are ` +
          'safe in .vibecarbon/state.json on this machine, and the next vibecarbon command sends them.',
      );
    }
    if (vars) {
      if (!local) {
        throw new Error(
          `this project keeps its environments in the bucket ${bucket}, and reading it needs ` +
            `${vars}. Add them to .env.local, then run this again.`,
        );
      }
      return log.warn(
        `${vars} are not set, so vibecarbon could not check the state bucket ${bucket}. ` +
          'This run uses the copy on this machine.',
      );
    }
    if (!local) {
      throw new Error(
        `could not reach the state bucket ${bucket} (${why}), and this machine has no copy of ` +
          "this project's environments yet. Nothing was changed. Check your connection, then run this again.",
      );
    }
    return log.warn(
      `could not reach the state bucket ${bucket} (${why}), so this run uses the copy on this ` +
        `machine, revision ${local.rev}. vibecarbon syncs the two the next time the bucket answers.`,
    );
  };

  const { describeS3Error, isS3NotFound } = await import('./providers/s3-base.js');
  const describe = (err) => describeS3Error(err, { endpoint: store?.endpoint });

  let remote;
  try {
    if (!store) {
      const { getObjectStorageProvider, getProviderClass } = await import('./providers/index.js');
      const names = getProviderClass(pointer.provider).OBJECT_STORAGE_ENV;
      const [accessKey, secretKey] = names.map((name) => readOperatorVar(name).value);
      if (!accessKey || !secretKey) {
        const vars = names.join(' and ');
        return failed(`${vars} are not set`, vars);
      }
      store = await getObjectStorageProvider(
        pointer.provider,
        accessKey,
        secretKey,
        pointer.region,
      );
    }
    const bytes = await bounded('stateCopy.get', (opts) =>
      store.getObjectBytes(bucket, key, opts),
    ).catch((err) => {
      if (isS3NotFound(err)) return null;
      throw err;
    });
    remote = docOf(bytes, `${key} in the bucket`);
  } catch (err) {
    return failed(describe(err));
  }

  let outcome = decideSync({ local, synced, remote });
  // A guard is called to send the journal it just wrote. Anything that would
  // replace the local file instead is a change this machine has not seen.
  if (when === 'guard' && outcome === 'adopt') outcome = 'conflict';
  let chosen = false;
  if (outcome === 'conflict') {
    if (when === 'guard') {
      throw new Error(
        `the state bucket ${bucket} holds changes this machine has not seen, so ${guard.step} ` +
          'did not start. Nothing was changed. Run vibecarbon status to bring the two copies ' +
          'together, then run this again.',
      );
    }
    if (when === 'end') {
      return log.warn(
        `the state bucket ${bucket} changed while this command ran, so this run's changes were ` +
          'not sent. They are in .vibecarbon/state.json on this machine, and the next vibecarbon ' +
          'command asks which copy to keep.',
      );
    }
    const mine = openJournals(local.doc);
    const theirs = openJournals(remote.doc);
    if (!prompt) {
      throw new Error(
        [
          `this project's state changed on this machine (revision ${local.rev}) and in the ` +
            `bucket ${bucket} (revision ${remote.rev}) since they last matched. To choose ` +
            'which copy to keep, run this in a terminal:',
          '  vibecarbon status',
          ...(mine.length > 0 ? [`this machine's copy holds: ${mine.join(', ')}`] : []),
          ...(theirs.length > 0 ? [`the bucket's copy holds: ${theirs.join(', ')}`] : []),
        ].join('\n'),
      );
    }
    // A journal both copies hold survives either choice.
    const lost = (dropped, kept) => {
      const only = dropped.filter((journal) => !kept.includes(journal));
      return only.length > 0 ? `, including ${only.join(', ')}` : '';
    };
    const keep = await prompt({
      message:
        "this project's state changed in two places since they last matched. which copy do you keep?",
      options: [
        {
          value: 'bucket',
          label: `the bucket's copy, revision ${remote.rev}`,
          hint: `drops this machine's changes${lost(mine, theirs)}`,
        },
        {
          value: 'machine',
          label: `this machine's copy, revision ${local.rev}`,
          hint: `replaces the bucket's${lost(theirs, mine)}`,
        },
      ],
    });
    outcome = keep === 'bucket' ? 'adopt' : 'push';
    chosen = true;
  }

  if (outcome === 'none') {
    // `start` only: `end` and `guard` have a local file. A pointer says a
    // deploy made servers, and no copy anywhere says which. Going on would let
    // a deploy treat them as absent and make a new deploy key.
    throw new Error(
      [
        `the state bucket ${bucket} holds no copy of this project's environments, and this ` +
          'machine has none either, so vibecarbon cannot tell whether servers already exist. ' +
          'Nothing was changed. If another machine deployed this project, run this there to ' +
          'send its copy, then run this again here:',
        '  vibecarbon status',
        'If this project has no environments left, remove "stateStore" from .vibecarbon.json, ' +
          'then run this again.',
      ].join('\n'),
    );
  }
  if (outcome === 'in-sync') return markSynced(cwd, bucket, local);
  if (outcome === 'adopt') {
    // False when a command wrote the file since it was read: the next sync decides again.
    if (!adoptStateFile(remote.bytes, local?.bytes ?? null, cwd)) return;
    markSynced(cwd, bucket, remote);
    return log.info(
      `took this project's newer state from the bucket ${bucket}, revision ${remote.rev}.`,
    );
  }
  // push. A hand edit changes the bytes and not `rev`, and a copy chosen over
  // the bucket's has to outrank it on every other machine.
  const floor = Math.max(
    synced && synced.sha !== local.sha ? synced.rev + 1 : 0,
    chosen ? remote.rev + 1 : 0,
  );
  if (local.rev < floor) {
    bumpStateRev(floor, cwd);
    local = docOf(readStateFileBytes(cwd), LOCAL);
  }
  try {
    await bounded('stateCopy.put', (opts) => store.putObjectBytes(bucket, key, local.bytes, opts));
  } catch (err) {
    return failed(describe(err));
  }
  markSynced(cwd, bucket, local);
}
