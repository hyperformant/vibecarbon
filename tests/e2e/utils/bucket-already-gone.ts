/**
 * Is this bucket-delete error really "the bucket is already gone"? Listings
 * lag deletes, so a sweep can find a bucket final-destroy just removed and get
 * "no such bucket": the sweep's goal state, not a destroy regression.
 *
 * A missing-bucket answer is read on the error or its `cause` chain by S3 code,
 * a bodiless 404's status, or words (AWS SDK v3 words an empty 404
 * "UnknownError"). It is never trusted alone: `locate` (HeadBucket in every
 * region the keys reach) must find it nowhere, then `relist` must read a
 * listing that no longer shows it. Still listed or unreadable is "cannot
 * tell" and fails the sweep, with no wait for the lag. A 403, a network error
 * or an object-level 404 keeps failing loudly.
 * Why: docs/decisions/2026-11-17-a-bucket-the-provider-still-lists-is-never-reported-as-gone.md
 */

/** The store's locateBucket: the region holding the bucket, or null when none does. */
export type LocateBucket = () => Promise<string | null>;

/**
 * A fresh read of the listing the sweep enumerated from, taken when called:
 * the bucket names it shows now, or null when it cannot be read.
 */
export type RelistBuckets = () => Promise<string[] | null>;

export type BucketDeleteVerdict = { gone: true; why: string } | { gone: false; why: string };

interface S3ErrorShape {
  name?: string;
  Code?: string;
  message?: string;
  $metadata?: { httpStatusCode?: number };
  cause?: unknown;
}

const MISSING_BUCKET_WORDS =
  /NoSuchBucket|specified bucket does not exist|bucket .{0,60}(does not exist|not found)/i;

/** The error and every error in its `cause` chain (bounded, cycle-safe). */
function chain(err: unknown): unknown[] {
  const out: unknown[] = [];
  let at: unknown = err;
  while (at != null && out.length < 5 && !out.includes(at)) {
    out.push(at);
    at = typeof at === 'object' ? (at as S3ErrorShape).cause : undefined;
  }
  return out;
}

function saysMissing(e: unknown): boolean {
  if (typeof e === 'string') return MISSING_BUCKET_WORDS.test(e);
  if (typeof e !== 'object' || e === null) return false;
  const { name, Code, message, $metadata } = e as S3ErrorShape;
  if (name === 'NoSuchBucket' || Code === 'NoSuchBucket') return true;
  // A 404 with no body: the SDK has no code to read and names it NotFound.
  if ($metadata?.httpStatusCode === 404 && name === 'NotFound') return true;
  return MISSING_BUCKET_WORDS.test(String(message ?? ''));
}

/**
 * Does this error say "no such bucket" (by code, status or words)? A claim
 * from one endpoint, not proof: classifyBucketDeleteError confirms it.
 */
export function saysBucketMissing(err: unknown): boolean {
  return chain(err).some(saysMissing);
}

/**
 * One line for a failed delete: the S3 code and HTTP status first, so
 * "UnknownError" alone never reaches the log again.
 */
function describeBucketError(err: unknown): string {
  if (typeof err !== 'object' || err === null) return String(err);
  const { name, Code, message, $metadata } = err as S3ErrorShape;
  const code = name && name !== 'Error' ? name : Code;
  const status = $metadata?.httpStatusCode;
  const head = [code, status ? `(HTTP ${status})` : ''].filter(Boolean).join(' ');
  const first = String(message ?? '').split('\n')[0];
  const cause = (err as S3ErrorShape).cause;
  const tail = cause ? `; cause: ${describeBucketError(cause)}` : '';
  if (!head) return `${first}${tail}`;
  return first && first !== code ? `${head}: ${first}${tail}` : `${head}${tail}`;
}

/**
 * The sweep's verdict on a failed bucket delete: gone only when the store
 * says the bucket does not exist, no region these keys reach holds it, AND a
 * listing read after that search no longer shows it. The order is the point:
 * `relist` runs last, so it is the latest word on the bucket.
 */
export async function classifyBucketDeleteError(
  err: unknown,
  bucket: string,
  locate: LocateBucket,
  relist: RelistBuckets,
): Promise<BucketDeleteVerdict> {
  const said = describeBucketError(err);
  if (!saysBucketMissing(err)) return { gone: false, why: said };
  let found: string | null;
  try {
    found = await locate();
  } catch (searchErr) {
    return {
      gone: false,
      why: `${said}, and the search of every region could not tell: ${describeBucketError(searchErr)}`,
    };
  }
  if (found !== null) {
    return { gone: false, why: `${said}, but a HeadBucket finds it in ${found}` };
  }
  let listed: string[] | null;
  let listProblem = '';
  try {
    listed = await relist();
  } catch (listErr) {
    listed = null;
    listProblem = `: ${describeBucketError(listErr)}`;
  }
  if (listed === null) {
    return {
      gone: false,
      why: `${said}, and no HeadBucket finds it, but the bucket listing could not be read again${listProblem}, so whether it is gone cannot be told`,
    };
  }
  if (listed.includes(bucket)) {
    return {
      gone: false,
      why: `${said}, and no HeadBucket finds it, but the bucket listing still shows it: it may be a live bucket that is not answering yet (on Hetzner, up to about 15 minutes), so it is not counted as gone. Sweep again in about 15 minutes, or delete it in the provider console`,
    };
  }
  return { gone: true, why: `${said}, no region holds it, and the listing no longer shows it` };
}
