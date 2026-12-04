/**
 * The project's state file has an equal copy in its state bucket.
 *
 * Once a deploy has created the state bucket, every command that works on a
 * deployed environment ends by sending `.vibecarbon/state.json` to
 * `vibecarbon/<project>/state.json` there, and `.vibecarbon.json` records
 * where under `stateStore` (src/lib/state-copy.js, docs/decisions/2026-12-02-the-project-s-state-is-copied-to-its-state-bucket.md). A second machine finds the environments, and the failover and
 * scale journals, through that copy alone. This reads the object the way the
 * CLI does and compares it byte for byte with the file on this machine,
 * after the command the step verifies has ended. The same in every mode and
 * provider.
 *
 * Never a hollow pass: no `stateStore`, no storage keys, an object that is
 * not there and an unread object all fail (tests/unit/e2e/
 * hollow-pass-census.test.ts). One read, no retry. Never throws.
 */
import { getObjectStorageProvider } from '../../../src/lib/providers/index.js';
import { isS3NotFound } from '../../../src/lib/providers/s3-base.js';
import { STATE_COPY_TIMEOUT_MS } from '../../../src/lib/s3-timeouts.js';
import { stateCopyKey } from '../../../src/lib/state-copy.js';
import type { VerificationResult } from '../scenarios/types.js';
import { readProjectConfig, readStateFile } from '../utils/project-config.js';
import { resolveObjectStorageCreds } from './backup-evidence.js';

export const STATE_COPY_CHECK_NAME = 'state_copy_in_bucket';

interface StateStorePointer {
  provider: string;
  bucket: string;
  region: string;
}

/** The slice of an object storage client the check reads through. */
export interface StateCopyReader {
  getObjectBytes(
    bucket: string,
    key: string,
    sendOptions?: { maxAttempts: number; abortSignal: AbortSignal },
  ): Promise<Buffer>;
}

/**
 * The provider's own storage class with the keys the harness holds (read the
 * way the backup check reads them), or null without them.
 */
async function readerFor(pointer: StateStorePointer): Promise<StateCopyReader | null> {
  const creds = resolveObjectStorageCreds(pointer.provider);
  if ('missing' in creds) return null;
  return (await getObjectStorageProvider(
    pointer.provider,
    creds.accessKey,
    creds.secretKey,
    pointer.region,
  )) as StateCopyReader;
}

const revOf = (bytes: Buffer): string => {
  try {
    return String(JSON.parse(bytes.toString('utf-8')).rev ?? 'none');
  } catch {
    return 'unreadable';
  }
};

export async function checkStateCopy(
  { projectDir }: { projectDir: string },
  deps: {
    reader?: (pointer: StateStorePointer) => Promise<StateCopyReader | null>;
  } = {},
): Promise<VerificationResult> {
  const checkName = STATE_COPY_CHECK_NAME;
  const start = Date.now();
  const fail = (errorMessage: string, details: Record<string, unknown> = {}) => ({
    checkName,
    status: 'fail' as const,
    responseTimeMs: Date.now() - start,
    errorMessage,
    details,
  });

  const config = readProjectConfig<{ projectName?: string; stateStore?: StateStorePointer }>(
    projectDir,
  );
  const pointer = config?.stateStore;
  if (!config?.projectName || !pointer) {
    return fail('the project config has no stateStore: no deploy recorded where the copy lives');
  }
  const key = stateCopyKey(config.projectName);
  const details = { bucket: pointer.bucket, region: pointer.region, key };
  const local = readStateFile(projectDir);
  if (!local) return fail('this machine has no state file to compare', details);

  let remote: Buffer;
  try {
    const reader = await (deps.reader ?? readerFor)(pointer);
    if (!reader) return fail(`no storage keys for ${pointer.provider} in the environment`, details);
    // As the CLI reads it: one attempt under the same bound.
    remote = await reader.getObjectBytes(pointer.bucket, key, {
      maxAttempts: 1,
      abortSignal: AbortSignal.timeout(STATE_COPY_TIMEOUT_MS),
    });
  } catch (err) {
    return fail(
      isS3NotFound(err)
        ? `the bucket ${pointer.bucket} holds no ${key}`
        : `could not read ${key} from ${pointer.bucket}: ${err instanceof Error ? err.message : String(err)}`,
      details,
    );
  }
  if (!remote.equals(local)) {
    return fail(
      `the bucket's copy (revision ${revOf(remote)}) is not this machine's state file ` +
        `(revision ${revOf(local)}): the last command did not send its changes. Its log says ` +
        `why if the send failed ("could not save this run's changes")`,
      details,
    );
  }
  return {
    checkName,
    status: 'pass',
    responseTimeMs: Date.now() - start,
    details: { ...details, rev: revOf(local) },
  };
}
