/**
 * S3-compatible object storage — generic base provider.
 *
 * Manages S3 bucket operations using AWS SDK v3 against any S3-compatible
 * endpoint. Subclasses (HetznerS3Provider, and future providers) supply the
 * region/endpoint map and any provider-specific quirks; everything else —
 * client construction, retry, bucket lifecycle, CORS, state-bucket helpers —
 * lives here so a new provider's S3 class stays thin.
 *
 * Subclass contract: statics `ENDPOINTS {region: url}`, `REGIONS`,
 * `resolveS3Region(deployRegion)`; ctor `(accessKeyId, secretAccessKey, region)`
 * throws on missing creds/unknown region, validated here against
 * `new.target.ENDPOINTS` so each subclass validates against its own map.
 *
 * Retry posture: every SDK call routes through `_send()`, which retries
 * transient errors (TimeoutError, ECONNRESET, EAI_AGAIN, 5xx, AWS SDK
 * "UnknownError" wrappers) with capped backoff. Operation-specific
 * conditions (NotFound, BucketAlreadyExists, BucketNotEmpty) are handled
 * by the caller via a `terminal` classifier so they don't waste retries.
 * Hetzner Ceph has a higher transient-error floor than AWS S3, so this
 * uniform posture is what keeps e2e off the whack-a-mole treadmill; the
 * same posture is a reasonable default for any S3-compatible backend.
 */

import { createHash } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteBucketPolicyCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketCorsCommand,
  GetBucketPolicyCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutBucketCorsCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { CONFIG_FILE } from '../config.js';
import { S3_HTTP_TIMEOUTS } from '../s3-timeouts.js';

// Transient S3 error classifier. Matches AWS SDK error names ("TimeoutError",
// "UnknownError"), socket-level Node errors ("ECONNRESET", "EAI_AGAIN"), and
// 5xx HTTP statuses from $metadata.httpStatusCode. The regex covers cases
// where the status code is embedded in the error name/message (some SDK
// versions do this); the explicit $metadata check covers the common case
// where the provider returns a clean 502/503/504 with a typed name like
// "ServiceUnavailable" that wouldn't match the regex.
const TRANSIENT_S3_ERROR_RE =
  /TimeoutError|ETIMEDOUT|ECONNRESET|EAI_AGAIN|NetworkingError|Network failure|UnknownError|InternalError|503|504|502/i;
// 500 (2026-08-07 family sweep): AWS/Ceph serve `InternalError` as HTTP 500 —
// classify-failure and fetch-retry both already treat it as transient;
// this layer was the lone holdout treating it as fatal.
// 429/408: Ceph and Spaces rate-limit (SlowDown) under e2e load; fetch-retry
// already retries both. 425 deliberately absent — S3 never sends Too Early.
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

// A definite 4xx answer: the store understood the request and said no. 408
// (request timeout) and 429 (rate limit) are the two 4xx that mean "try
// again"; every other 4xx is final.
function isDefiniteClientError(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Whether an S3 error is worth retrying. The HTTP status is read first: a
 * definite 4xx is never transient, whatever its message says. S3-compatible
 * stores send some 4xx with no message at all, which the AWS SDK words
 * `UnknownError`, and the wording regex below reads that as a network
 * failure: a plain 404 ("no policy") cost 15 s of retries.
 * @param {Error & {$metadata?: {httpStatusCode?: number}}} error
 * @returns {boolean}
 */
export function isTransientS3Error(error) {
  if (!error) return false;
  if (isDefiniteClientError(error.$metadata?.httpStatusCode)) return false;
  if (TRANSIENT_S3_ERROR_RE.test(error.name ?? '')) return true;
  if (TRANSIENT_S3_ERROR_RE.test(error.message ?? '')) return true;
  const status = error.$metadata?.httpStatusCode;
  if (status && TRANSIENT_HTTP_STATUSES.has(status)) return true;
  return false;
}

// S3 error codes that mean "these keys are wrong or not allowed", translated
// to plain words. Keyed by the code S3 puts in the error name. The code
// itself stays in the line so an operator can search for it.
const S3_KEY_PROBLEMS = {
  InvalidAccessKeyId:
    "the access key isn't recognized, so it was mistyped, deleted, or belongs to another project",
  SignatureDoesNotMatch:
    "the secret key doesn't match the access key, so it was mistyped or belongs to another key pair",
  AccessDenied:
    "these keys aren't allowed to do this, so check that they have full Object Storage access",
};

/** True when a GetBucketCors error says the bucket has no CORS rule. */
function isNoCorsRule(error) {
  const name = error?.name ?? error?.Code ?? '';
  if (name === 'NoSuchCORSConfiguration') return true;
  return error?.$metadata?.httpStatusCode === 404 && name !== 'NoSuchBucket';
}

/**
 * True when the store answered 404: NoSuchKey, NoSuchBucket, or the 404 with
 * no message that the SDK names UnknownError. The status is the one field all
 * three share.
 * @param {{$metadata?: {httpStatusCode?: number}}} [error]
 * @returns {boolean}
 */
export function isS3NotFound(error) {
  return error?.$metadata?.httpStatusCode === 404;
}

/** True when an S3 error says the credentials themselves are the problem. */
function isS3KeyProblem(error) {
  return Boolean(error && Object.hasOwn(S3_KEY_PROBLEMS, error.name));
}

/**
 * One readable line for an S3 error: plain words first, the S3 code in
 * parentheses. Never a multi-line SDK dump.
 * @param {Error & {name?: string, Code?: string, $metadata?: {httpStatusCode?: number}}} error
 * @param {{endpoint?: string}} [opts]
 * @returns {string}
 */
export function describeS3Error(error, { endpoint } = {}) {
  if (!error) return 'unknown S3 error';
  const name = error.name || error.Code || 'Error';
  if (Object.hasOwn(S3_KEY_PROBLEMS, name)) return `${S3_KEY_PROBLEMS[name]} (${name})`;
  if (
    /TimeoutError|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET/.test(
      `${name} ${error.message ?? ''}`,
    )
  ) {
    return `no answer from ${endpoint ?? 'the storage endpoint'}, so check your network and that the region is right (${name})`;
  }
  const first = String(error.message ?? '')
    .split('\n')[0]
    .trim();
  const status = error.$metadata?.httpStatusCode;
  if (first && name === 'Error') return first;
  if (first && first !== name) return `${name}: ${first}`;
  return status ? `${name} (HTTP ${status})` : name;
}

/**
 * The one line a failed S3 setup step prints before the deploy exits: the
 * cause in plain words, the endpoint, and where the keys came from, so a
 * stale or other-project key is obvious without opening the log.
 * @param {Error} error
 * @param {{endpoint?: string, source?: string}} ctx
 * @returns {string}
 */
export function formatS3SetupFailure(error, { endpoint, source } = {}) {
  const cause = describeS3Error(error, { endpoint });
  const where = [endpoint && `endpoint ${endpoint}`, source && `keys from ${source}`]
    .filter(Boolean)
    .join(', ');
  const next = isS3KeyProblem(error)
    ? ' Fix the keys and deploy again; nothing was provisioned yet.'
    : '';
  return `S3 setup failed: ${cause}${where ? ` (${where})` : ''}.${next}`;
}

/**
 * Sends ListBuckets as the bare `GET /` AWS documents. The SDK adds
 * `?x-id=ListBuckets`, which every Linode E0 and E1 cluster refuses with
 * SignatureDoesNotMatch while E3 ignores it (11 clusters probed with a separate
 * signer, 2026-11-05). A good key then read as a wrong one and stopped the
 * deploy. This runs at the build step, ahead of signing, so the signature
 * covers what is sent. Other calls keep their query: E1 takes it on object paths.
 */
const bareListBuckets = (next, context) => (args) => {
  if (context.commandName === 'ListBucketsCommand') delete args.request.query['x-id'];
  return next(args);
};

/**
 * Subclasses also declare `static appKeyScoping` ('mint' | 'paste-fence' |
 * 'none'): how the env's app gets an object-storage key of its own (security
 * plan R2). The base declares none on purpose, so a provider that forgets it
 * fails tests/unit/providers/app-key-scoping-census.test.ts instead of
 * inheriting a silent default, the same pattern as `bucketQuietMs`.
 *
 * And `static keyRegions` ('all' | 'own'): which of the class's ENDPOINTS
 * the operator's storage keys can address. 'all' when one key pair reaches
 * the account's or project's buckets in every region; 'own' when a key
 * works only on the one cluster it was made for, so any other cluster
 * answers an access error whatever the bucket. locateBucket asks only these
 * regions (addressableRegions). The base declares none, and
 * tests/unit/providers/key-regions-census.test.ts fails a class that forgets.
 */
export class S3CompatibleProvider {
  /**
   * Create a new S3-compatible provider instance.
   * @param {string} accessKeyId - S3 access key
   * @param {string} secretAccessKey - S3 secret key
   * @param {string} region - Region, validated against the constructing
   *   subclass's own `ENDPOINTS` map (via `new.target`)
   */
  constructor(accessKeyId, secretAccessKey, region) {
    if (!accessKeyId || !secretAccessKey) {
      throw new Error('S3 credentials are required');
    }

    if (!new.target.ENDPOINTS[region]) {
      throw new Error(
        `Invalid region: ${region}. Valid regions: ${Object.keys(new.target.ENDPOINTS).join(', ')}`,
      );
    }

    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.region = region;
    this.endpoint = new.target.ENDPOINTS[region];
    this._client = null;
  }

  /**
   * Get or create the S3 client (lazy initialization)
   * @returns {S3Client}
   */
  getClient() {
    if (!this._client) {
      // Explicit timeouts on the underlying http handler. The AWS SDK's
      // NodeHttpHandler defaults to no socket timeout, so an S3-compatible
      // endpoint that accepts the TCP connection but stops responding mid-
      // request will hang the call indefinitely. Observed in iter-initbackend
      // 2026-05-01 (Hetzner Ceph): compose destroy hung for 600s (test runner
      // SIGKILL) on emptyAndDeleteBucket → ListObjectsV2; the per-iteration
      // `client.send` never returned. With socketTimeout set, a stuck call
      // surfaces as a TimeoutError after 60s and `_send` retries. maxAttempts
      // here is the SDK's own internal retry; `_send` adds an outer layer with
      // backoff tuned for the provider's recovery cadence.
      this._client = new S3Client({
        // Signing region only — the endpoint below picks the actual
        // cluster. Subclasses whose backend rejects the AWS SDK's
        // auto-injected CreateBucket LocationConstraint (derived from this
        // value whenever it isn't us-east-1) pin S3_SIGNING_REGION — see
        // LinodeObjectStorageProvider and s3-signing-region.test.ts.
        region: this.constructor.S3_SIGNING_REGION ?? this.region,
        endpoint: this.endpoint,
        forcePathStyle: true, // path-style URLs are the common denominator across S3-compatible providers
        credentials: {
          accessKeyId: this.accessKeyId,
          secretAccessKey: this.secretAccessKey,
        },
        maxAttempts: 3,
        requestHandler: { ...S3_HTTP_TIMEOUTS },
      });
      this._client.middlewareStack.add(bareListBuckets, {
        step: 'build',
        name: 'bareListBuckets',
      });
    }
    return this._client;
  }

  /**
   * Send a command through the S3 client with uniform transient-error retry.
   *
   * All SDK calls in this module route through here. The default 3-attempt
   * loop with [5s, 10s] backoff absorbs a typical blip envelope (one or two
   * failed dispatches followed by recovery). Callers that need different
   * retry economics — credential-validation prompts want fast failure,
   * createBucket wants 5×exponential to ride out the post-delete bucket-name
   * reservation window — pass `maxAttempts` and `backoffSeconds` explicitly.
   *
   * `terminal(error) → boolean` lets the caller short-circuit retry for
   * conditions that are deterministic outcomes rather than transient
   * faults (e.g., HeadBucket NotFound is "the bucket doesn't exist", not
   * "the provider blipped"). Without this, NotFound would cost 15s+ of retry
   * before bucketExists could return false.
   *
   * @param {object} command - AWS SDK command instance
   * @param {object} [opts]
   * @param {number} [opts.maxAttempts=3]
   * @param {number[]} [opts.backoffSeconds=[5,10]] - delays BETWEEN attempts; length should be maxAttempts-1 (last entry repeats if shorter)
   * @param {(error: Error) => boolean} [opts.terminal] - if returns true, throw immediately without retry
   * @param {AbortSignal} [opts.abortSignal] - ends the call, the SDK's own inner attempts included, when it fires
   * @returns {Promise<*>} SDK response
   */
  async _send(
    command,
    { maxAttempts = 3, backoffSeconds = [5, 10], terminal = null, abortSignal } = {},
  ) {
    const client = this.getClient();
    let lastError;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await client.send(command, abortSignal ? { abortSignal } : undefined);
      } catch (error) {
        lastError = error;
        if (terminal?.(error)) throw error;
        if (isTransientS3Error(error) && attempt < maxAttempts - 1) {
          const delay = backoffSeconds[Math.min(attempt, backoffSeconds.length - 1)];
          await new Promise((r) => setTimeout(r, delay * 1000));
          continue;
        }
        throw error;
      }
    }
    // Loop above always returns or throws on the final attempt.
    throw lastError;
  }

  /**
   * Validate credentials by listing buckets
   * @returns {Promise<{valid: boolean, error?: string}>}
   */
  async validateCredentials() {
    // Tight retry budget tuned for the credential-prompt UX: terminal auth
    // errors fail fast; transient errors get up to 3 quick re-tries before
    // we surface "credentials invalid" to the user. We bypass _send's own
    // retry (`maxAttempts: 1`) so the outer loop here is the single source
    // of retry, keeping the worst-case wait under ~5s.
    const terminalNames = new Set(['InvalidAccessKeyId', 'SignatureDoesNotMatch', 'AccessDenied']);
    const maxAttempts = 3;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this._send(new ListBucketsCommand({}), { maxAttempts: 1 });
        return { valid: true };
      } catch (error) {
        lastError = error;
        if (terminalNames.has(error.name)) break;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
      }
    }
    const rejected = isS3KeyProblem(lastError);
    return {
      valid: false,
      rejected,
      code: lastError.name || lastError.Code || null,
      error: describeS3Error(lastError, { endpoint: this.endpoint }),
    };
  }

  /**
   * List all buckets.
   *
   * `sendOptions` is `_send`'s retry economics, forwarded verbatim. Callers
   * that PROBE — walking every endpoint of a provider whose keys are
   * cluster-scoped, as the stale-bucket reaper does on Linode and Vultr — need
   * a rejection to come back fast: on Vultr, a wrong-cluster
   * `InvalidAccessKeyId` cost 15s per region under the default 3-attempt
   * ladder (live measurement 2026-08-11), turning an 8-region walk into two
   * minutes of waiting for an answer already known after the first response.
   * Omitting it keeps the default posture for every existing caller.
   *
   * @param {{maxAttempts?: number, backoffSeconds?: number[], terminal?: (e: Error) => boolean}} [sendOptions]
   * @returns {Promise<Array<{name: string, creationDate: Date}>>}
   */
  async listBuckets(sendOptions = undefined) {
    const response = await this._send(new ListBucketsCommand({}), sendOptions);
    return (response.Buckets || []).map((bucket) => ({
      name: bucket.Name,
      creationDate: bucket.CreationDate,
    }));
  }

  /**
   * When a bucket was created, from ListBuckets' CreationDate. Null on any
   * error, an unlisted bucket or a missing date: the app key fence reads that
   * a deploy recorded this, not the value, so this never needs to throw.
   *
   * @param {string} bucketName
   * @returns {Promise<Date|null>}
   */
  async bucketCreatedAt(bucketName) {
    try {
      const found = (await this.listBuckets()).find((b) => b.name === bucketName);
      if (!found?.creationDate) return null;
      const date = new Date(found.creationDate);
      return Number.isNaN(date.getTime()) ? null : date;
    } catch {
      return null;
    }
  }

  /**
   * Check if a bucket exists. NotFound and 403 short-circuit `_send`'s
   * retry via the terminal classifier — they're deterministic outcomes
   * (bucket missing / cross-account collision), not a provider blip. Only
   * actual transient errors (TimeoutError, 5xx) get retried by `_send`.
   * @param {string} bucketName - Bucket name
   * @returns {Promise<boolean>}
   */
  async bucketExists(bucketName) {
    const command = new HeadBucketCommand({ Bucket: bucketName });
    try {
      await this._send(command, {
        terminal: (err) => {
          const status = err.$metadata?.httpStatusCode;
          return err.name === 'NotFound' || status === 404 || status === 403;
        },
      });
      return true;
    } catch (error) {
      const status = error.$metadata?.httpStatusCode;
      if (error.name === 'NotFound' || status === 404) return false;
      if (status === 403) {
        // A HEAD response has no body, so a 403 here carries no error code:
        // it is either a name another account owns OR keys S3 rejects
        // outright. Ask a question whose answer does carry a code. Wrong keys
        // were reported as "owned by another account. Try a different project
        // name" (excitingai, 2026-10-16), which sent the operator after the
        // wrong fix.
        try {
          await this._send(new ListBucketsCommand({}), { maxAttempts: 1 });
        } catch (listError) {
          if (isS3KeyProblem(listError)) {
            const keyError = new Error(
              `S3 rejected these keys: ${describeS3Error(listError, { endpoint: this.endpoint })}`,
            );
            keyError.name = listError.name;
            keyError.keyProblem = true;
            throw keyError;
          }
        }
        throw new Error(
          `Bucket "${bucketName}" exists but is owned by another account. Try a different project name.`,
        );
      }
      throw error;
    }
  }

  /**
   * Return true if the bucket contains at least one object under `prefix`.
   * Tolerant of NoSuchBucket (returns false) so callers can probe a bucket
   * that may not exist yet. Used by the deploy-time Pulumi-state migration to
   * decide whether the dedicated state bucket has already been seeded and
   * whether the legacy app bucket still holds state to copy over.
   * @param {string} bucketName
   * @param {string} prefix
   * @returns {Promise<boolean>}
   */
  async hasObjectsWithPrefix(bucketName, prefix) {
    try {
      const res = await this._send(
        new ListObjectsV2Command({ Bucket: bucketName, Prefix: prefix, MaxKeys: 1 }),
        {
          terminal: (err) => {
            const status = err.$metadata?.httpStatusCode;
            return err.name === 'NoSuchBucket' || status === 404;
          },
        },
      );
      return (res.KeyCount ?? res.Contents?.length ?? 0) > 0;
    } catch (err) {
      const status = err.$metadata?.httpStatusCode;
      if (err.name === 'NoSuchBucket' || status === 404) return false;
      throw err;
    }
  }

  /**
   * Every key under `prefix`, across as many list pages as it takes.
   * @param {string} bucketName
   * @param {string} prefix
   * @returns {Promise<string[]>}
   */
  async listObjectKeys(bucketName, prefix) {
    const keys = [];
    let continuationToken;
    do {
      const page = await this._send(
        new ListObjectsV2Command({
          Bucket: bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const obj of page.Contents ?? []) if (obj.Key) keys.push(obj.Key);
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
    return keys;
  }

  /**
   * One object's bytes.
   * @param {string} bucketName
   * @param {string} key
   * @param {Parameters<S3CompatibleProvider['_send']>[1]} [sendOptions] - `_send`'s
   *   options. An `abortSignal` bounds the body too: a store that answers and
   *   then stalls mid-object would otherwise hold the read, and its socket, open.
   * @returns {Promise<Buffer>}
   */
  async getObjectBytes(bucketName, key, sendOptions = undefined) {
    const res = await this._send(
      new GetObjectCommand({ Bucket: bucketName, Key: key }),
      sendOptions,
    );
    const signal = sendOptions?.abortSignal;
    const stop = () => res.Body.destroy?.(signal.reason);
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      return Buffer.from(await res.Body.transformToByteArray());
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  /**
   * Write one small JSON object.
   * @param {string} bucketName
   * @param {string} key
   * @param {Buffer} body
   * @param {Parameters<S3CompatibleProvider['_send']>[1]} [sendOptions]
   * @returns {Promise<void>}
   */
  async putObjectBytes(bucketName, key, body, sendOptions = undefined) {
    await this._send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: body,
        ContentType: 'application/json',
      }),
      sendOptions,
    );
  }

  /**
   * Delete exactly these keys. DeleteObjects answers 200 even when some keys
   * failed, so a key in its Errors throws rather than counting as removed.
   * @param {string} bucketName
   * @param {readonly string[]} keys
   * @param {Parameters<S3CompatibleProvider['_send']>[1]} [sendOptions]
   * @returns {Promise<void>}
   */
  async deleteObjectKeys(bucketName, keys, sendOptions = undefined) {
    const BATCH = 1000;
    for (let i = 0; i < keys.length; i += BATCH) {
      const batch = keys.slice(i, i + BATCH).map((Key) => ({ Key }));
      const res = await this._send(
        new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects: batch } }),
        sendOptions,
      );
      const failed = res?.Errors ?? [];
      if (failed.length > 0) {
        throw new Error(
          `${failed.length} object(s) in ${bucketName} were not deleted (first: ${failed[0].Key}: ${failed[0].Code || failed[0].Message})`,
        );
      }
    }
  }

  /**
   * Copy every object under `prefix` from `srcBucket` to `destBucket`,
   * preserving keys. Server-side copy (CopyObjectCommand) — no bytes transit
   * the operator. Used to migrate legacy Pulumi state (the `.pulumi/` prefix)
   * out of the app storage bucket into the dedicated state bucket. Both
   * buckets must be in this provider's region.
   * @param {string} srcBucket
   * @param {string} destBucket
   * @param {string} prefix
   * @returns {Promise<{copied: number}>}
   */
  async copyPrefix(srcBucket, destBucket, prefix) {
    let continuationToken;
    let copied = 0;
    do {
      const listResult = await this._send(
        new ListObjectsV2Command({
          Bucket: srcBucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const obj of listResult.Contents || []) {
        await this._send(
          new CopyObjectCommand({
            Bucket: destBucket,
            Key: obj.Key,
            // CopySource must be URL-encoded; keys contain `/` path separators
            // (`.pulumi/stacks/...`) which encodeURI preserves.
            CopySource: encodeURI(`${srcBucket}/${obj.Key}`),
          }),
        );
        copied += 1;
      }
      continuationToken = listResult.IsTruncated ? listResult.NextContinuationToken : undefined;
    } while (continuationToken);
    return { copied };
  }

  /**
   * Search all S3 regions (of this instance's own subclass) for a bucket we
   * own. Each region's HeadBucket failure is intentionally swallowed —
   * finding the bucket means we got a success on at least one region;
   * finding it nowhere means it doesn't exist anywhere we own. We
   * deliberately don't retry transients here because findBucketRegion is
   * itself a fallback called from createBucket's BucketAlreadyExists branch
   * — a per-region blip just means "try the next region", not "give up".
   * The answer only names where the bucket is: this instance stays at its
   * own region, createBucket reports the found one in its result, and a
   * caller reaches that bucket through `forRegion(found)`.
   * @param {string} bucketName
   * @returns {Promise<string|null>} The region where the bucket was found, or null
   */
  async findBucketRegion(bucketName) {
    for (const [region, endpoint] of Object.entries(this.constructor.ENDPOINTS)) {
      try {
        const client = new S3Client({
          // Same signing-region seam as getClient — the walked `region`
          // still selects the endpoint (the actual cluster probed).
          region: this.constructor.S3_SIGNING_REGION ?? region,
          endpoint,
          forcePathStyle: true,
          credentials: {
            accessKeyId: this.accessKeyId,
            secretAccessKey: this.secretAccessKey,
          },
          // Same socket bounds as getClient: without them a region endpoint
          // that accepts the connection and never answers stalls this walk
          // (and the createBucket that called it) with no end.
          requestHandler: { ...S3_HTTP_TIMEOUTS },
        });
        await client.send(new HeadBucketCommand({ Bucket: bucketName }));
        return region;
      } catch {
        // Not in this region or not accessible — try next
      }
    }
    return null;
  }

  /**
   * The regions these keys can address (static keyRegions): every region of
   * ENDPOINTS for keys that reach the whole account or project, only this
   * store's own region for keys bound to one cluster. A class that declares
   * neither throws, so a new provider never searches by accident.
   * @returns {string[]}
   */
  addressableRegions() {
    const scope = this.constructor.keyRegions;
    if (scope === 'all') return Object.keys(this.constructor.ENDPOINTS);
    if (scope === 'own') return [this.region];
    throw new Error(
      `${this.constructor.name} declares no keyRegions, so the regions its keys can address are unknown`,
    );
  }

  /**
   * Strict twin of findBucketRegion for decisions that treat "missing" as
   * proof: asks every region these keys can address (addressableRegions)
   * whether it holds the bucket, and returns null ONLY when each answered
   * not-found. A region the keys cannot address is never asked: it answers
   * an access error for any bucket, which would read as "cannot tell" and
   * stop a purge of a bucket that does not exist. So a store whose keys work
   * on one cluster (Vultr, Linode) asks only that cluster, and its not-found
   * means gone: a bucket there is the only one these keys could reach.
   * findBucketRegion swallows every per-region failure, so an unreachable
   * store reads as "nowhere"; this throws instead, so a caller never
   * mistakes silence for absence. That error names the bucket and the region
   * that answered, with the answer in plain words (describeS3Error), never
   * the SDK error alone; `region`, `bucket` and `cause` are on it for a
   * caller's own message.
   * @param {string} bucketName
   * @returns {Promise<string|null>} the region holding the bucket, or null
   */
  async locateBucket(bucketName) {
    for (const region of this.addressableRegions()) {
      const endpoint = this.constructor.ENDPOINTS[region];
      const client = new S3Client({
        region: this.constructor.S3_SIGNING_REGION ?? region,
        endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey },
        requestHandler: { ...S3_HTTP_TIMEOUTS },
      });
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucketName }));
        return region;
      } catch (error) {
        const status = error?.$metadata?.httpStatusCode;
        if (error?.name === 'NotFound' || error?.name === 'NoSuchBucket' || status === 404)
          continue;
        throw Object.assign(
          new Error(
            `${region} answered "${describeS3Error(error, { endpoint })}" when asked whether it holds bucket ${bucketName}, so where the bucket is cannot be told`,
            { cause: error },
          ),
          { name: 'BucketLocateError', bucket: bucketName, region },
        );
      }
    }
    return null;
  }

  /**
   * Which region's own ListBuckets shows this bucket, of the regions these
   * keys can address (addressableRegions), or null when every one of those
   * listings was read and none shows it. Each endpoint lists only its own
   * region's buckets (Hetzner and DigitalOcean, probed 2026-11-15 and again
   * on Hetzner 2026-11-17), so every region is asked.
   *
   * The second witness for "this bucket is gone", after locateBucket. A new
   * Hetzner bucket that was read in its first second can answer NoSuchBucket
   * and 404 to every HeadBucket for up to 15 minutes (bucketQuietMs in
   * hetzner-s3.js) while it exists and bills, and the listing is the one
   * answer that kept telling the truth about it (2026-11-16). So a caller
   * about to say gone asks this last, and a bucket still listed is never
   * gone. A listing that cannot be read throws, naming the bucket and the
   * region, for the same reason locateBucket does: silence is not absence.
   * @param {string} bucketName
   * @returns {Promise<string|null>} the region whose listing shows it, or null
   */
  async bucketListedIn(bucketName) {
    for (const region of this.addressableRegions()) {
      let buckets;
      try {
        buckets = await this.forRegion(region).listBuckets();
      } catch (error) {
        const endpoint = this.constructor.ENDPOINTS[region];
        throw Object.assign(
          new Error(
            `${region} answered "${describeS3Error(error, { endpoint })}" when asked to list its buckets, so whether it still lists ${bucketName} cannot be told`,
            { cause: error },
          ),
          { name: 'BucketListError', bucket: bucketName, region },
        );
      }
      if (buckets.some((b) => b.name === bucketName)) return region;
    }
    return null;
  }

  /**
   * Create a new bucket.
   *
   * Outer loop handles two operation-specific conditions that aren't
   * just "the provider blipped":
   *   - BucketAlreadyExists: object storage providers commonly reserve
   *     bucket names for a window after deletion; on a destroy→restore
   *     cycle we ride that window out with exponential backoff before
   *     declaring cross-account collision.
   *   - BucketAlreadyOwnedByYou: success-equivalent — return early.
   * Transient errors fall through to the same loop's backoff, courtesy
   * of `_send` (with maxAttempts=1 inside) so we don't double-retry.
   * `ready` reports the post-create visibility probe (waitForBucketVisible):
   * false means the provider acked the create but never made the bucket
   * sustainably readable within the budget. Callers whose next step depends
   * on the bucket (wal-g, Pulumi state, storage uploads) must refuse on
   * `ready: false` rather than provision against a bucket that may not
   * exist — Hetzner e2e 2026-09-21: an unready backup bucket let the deploy
   * build a VPS and fail five minutes later at wal-g's audit with
   * NoSuchBucket, and the bucket never appeared at all.
   * @param {string} bucketName - Bucket name (must be globally unique)
   * @param {object} [opts]
   * @param {() => Promise<void>} [opts.beforeFirstRead] - writes bucket settings
   *   on a bucket this call really created, after the quiet period and before
   *   any probe reads it. Must not throw. Hetzner again, 2026-11-06: a CORS rule
   *   written after the probes got its preflights denied at random for about
   *   9 minutes, 20 to 30% of them, while a read-back of the rule looked right;
   *   written first, none of about 700 were. So a setting a new bucket needs
   *   goes on here, never after.
   * @returns {Promise<{name: string, created: boolean, ready: boolean, region: string,
   *   endpoint: string, message?: string}>} `region` and `endpoint` are where
   *   THIS bucket lives: this instance's own, except when the name already
   *   exists in another region of this store, where they name that region.
   *   The instance itself never moves (see forRegion); a caller takes each
   *   bucket's region from that bucket's own result.
   */
  async createBucket(bucketName, { beforeFirstRead } = {}) {
    const here = { region: this.region, endpoint: this.endpoint };
    if (await this.bucketExists(bucketName)) {
      return {
        name: bucketName,
        created: false,
        ready: true,
        ...here,
        message: 'Bucket already exists',
      };
    }

    const command = new CreateBucketCommand({ Bucket: bucketName });
    const maxAttempts = 5;
    const backoffSeconds = [10, 20, 30, 40, 50];
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await this._send(command, { maxAttempts: 1 });
        // Before anything else touches the bucket, not as part of the wait
        // below: on a provider with a quiet period, that first probe arriving
        // too soon is what makes the bucket unreliable (static bucketQuietMs).
        if (this.constructor.bucketQuietMs > 0) {
          await new Promise((r) => setTimeout(r, this.constructor.bucketQuietMs));
        }
        await beforeFirstRead?.();
        const ready = await this.waitForBucketVisible(bucketName);
        return { name: bucketName, created: true, ready, ...here };
      } catch (error) {
        if (error.name === 'BucketAlreadyOwnedByYou') {
          return {
            name: bucketName,
            created: false,
            ready: true,
            ...here,
            message: 'Bucket already exists',
          };
        }
        if (isTransientS3Error(error) && attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, backoffSeconds[attempt] * 1000));
          continue;
        }
        if (error.name === 'BucketAlreadyExists') {
          // Bucket names are globally unique but region-scoped for access.
          // HeadBucket returns 404 when checking a bucket that lives in a
          // different region. Try all regions to find the bucket before
          // assuming another account owns it.
          const foundRegion = await this.findBucketRegion(bucketName);
          if (foundRegion) {
            // Reported, never adopted: this instance used to move itself to
            // foundRegion, and the deploy shares one instance across its
            // buckets, so the backups bucket's region became the app
            // bucket's recorded region (a second env in fsn1, after one in
            // nbg1, recorded its fsn1 uploads as nbg1).
            return {
              name: bucketName,
              created: false,
              ready: true,
              region: foundRegion,
              endpoint: this.constructor.ENDPOINTS[foundRegion],
              message: 'Bucket already exists',
            };
          }
          if (attempt < maxAttempts - 1) {
            // Eventual consistency window — probably our own prior delete
            // hasn't fully propagated. Wait and retry.
            await new Promise((r) => setTimeout(r, backoffSeconds[attempt] * 1000));
            continue;
          }
          throw new Error(
            `Bucket name "${bucketName}" is already taken by another account. Try a different name.`,
          );
        }
        throw error;
      }
    }
    // Unreachable; loop above either returns or throws.
    throw new Error(`createBucket: unexpected exit after ${maxAttempts} attempts`);
  }

  /**
   * Some S3-compatible providers ack CreateBucket before the bucket is
   * usable on every frontend — an immediate read (e.g. Pulumi's first
   * `stack select`) can 404 with NoSuchBucket, and LIST authorization can
   * lag even after HEAD reports the bucket visible (Hetzner live-hit
   * 2026-08-07, e2 provisioning on a fresh-generation state bucket:
   * CreateBucket OK, HEAD visible, `pulumi up`'s first LIST → AccessDenied
   * 403 and the deploy died first-strike). Poll until the bucket answers
   * BOTH a HEAD and a LIST so callers can rely on create → use with either
   * operation.
   * SUSTAINED visibility, not one lucky sample: K CONSECUTIVE clean HEAD+LIST
   * rounds (a flap resets the streak) followed by one write → read → delete
   * round-trip, proving the WRITE path every consumer (registry uploads, wal-g,
   * Pulumi state) actually depends on. The `s3aws: NoSuchBucket` that made
   * this a streak (registry-500 RCA, runs 31970876667/31984725162/31997668866)
   * was this probe reaching a new Hetzner bucket in its first second, which
   * `bucketQuietMs` now prevents; no provider needs time between clean rounds.
   *
   * On budget exhaustion this returns false and the CALLER decides:
   * createBucket surfaces it as `ready: false`, and the deploy orchestrator
   * refuses before provisioning (assertBucketReady). Residual raciness on a
   * bucket that did pass is still covered by the caller-side NoSuchBucket
   * retry (see lib/iac withStateBackendRetry) and the registry push's
   * round-trip probe.
   *
   * Clean rounds run back to back. A round that fails always pauses, so a
   * provider that lags cannot spin.
   */
  async waitForBucketVisible(bucketName, { budgetMs = 120_000, intervalMs = 2000 } = {}) {
    const REQUIRED_STREAK = 3;
    const deadline = Date.now() + budgetMs;
    const probeKey = `.vibecarbon-visibility-probe-${Date.now()}`;
    let streak = 0;
    // Why the last pass was not clean, for the warning below: without it a
    // timeout says only that two minutes went by.
    let lastProblem = 'the bucket did not answer HEAD';
    for (;;) {
      let clean = false;
      // bucketExists translates HeadBucket 403 into a fatal "owned by another
      // account" — correct for cold lookups, WRONG here: during post-create
      // propagation the provider can 403 the bucket we created seconds ago
      // before its auth data reaches every frontend (Hetzner live-hit
      // 2026-07-07: fresh unique bucket, CreateBucket OK, first HEAD → 403 →
      // deploy died with the cross-account message). Inside this poll, ANY
      // error just means "not ready yet" and resets the streak.
      try {
        if (await this.bucketExists(bucketName)) {
          // HEAD visible — now require LIST too (the operation Pulumi's DIY
          // backend leads with; its auth propagates separately from HEAD).
          await this._send(new ListObjectsV2Command({ Bucket: bucketName, MaxKeys: 1 }), {
            maxAttempts: 1,
          });
          streak += 1;
          clean = true;
          if (streak >= REQUIRED_STREAK) {
            // Streak held — prove the write path with a tiny round-trip.
            await this._send(
              new PutObjectCommand({ Bucket: bucketName, Key: probeKey, Body: 'probe' }),
              { maxAttempts: 1 },
            );
            const got = await this._send(
              new GetObjectCommand({ Bucket: bucketName, Key: probeKey }),
              { maxAttempts: 1 },
            );
            // Read the body: an unread response stream keeps its socket checked
            // out and referenced, so on providers that never close idle
            // connections (Linode) the CLI hangs after finishing. Reading it
            // also proves the read path returns what the write path stored.
            if ((await got?.Body?.transformToString()) !== 'probe') {
              throw new Error('probe read-back mismatch');
            }
            await this._send(new DeleteObjectCommand({ Bucket: bucketName, Key: probeKey }), {
              maxAttempts: 1,
            });
            return true;
          }
        } else {
          streak = 0;
          lastProblem = 'the bucket did not answer HEAD';
        }
      } catch (error) {
        streak = 0;
        clean = false;
        const status = error?.$metadata?.httpStatusCode;
        lastProblem = `${error?.name || 'Error'}${status ? ` (HTTP ${status})` : ''}`;
      }
      if (clean) continue;
      if (Date.now() + intervalMs > deadline) {
        console.warn(
          `[s3] bucket ${bucketName} created but not sustainably HEAD+LIST+write-ready after ${budgetMs}ms (last problem: ${lastProblem})`,
        );
        return false;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  /**
   * Delete a bucket (must be empty).
   * Outer loop handles BucketNotEmpty (eventual-consistency: object
   * deletes from emptyAndDeleteBucket may not have fully propagated yet).
   * Transient errors get retried by `_send` itself; we only wrap
   * BucketNotEmpty in the operation-specific outer loop here.
   * @param {string} bucketName - Bucket name
   */
  async deleteBucket(bucketName) {
    // Some providers (observed on Hetzner's Ceph backend) return
    // BucketNotEmpty for some time after the last object deletion finishes
    // propagating, even when GET/LIST already report the bucket as empty
    // (observed >30s in prod-1 2026-05-26, and minutes in the 2026-07-07 e2e
    // run). We used to ride that lag out with a ~4.5-min ladder, which made
    // destroy the single slowest command in the matrix. But by the time we
    // call DeleteBucket the objects are already gone — the empty-shell
    // removal is cosmetic (an empty bucket holds no data and incurs no
    // storage cost). So we give the shell a short window to drop, then hand
    // a persistent BucketNotEmpty back to the caller to defer (see
    // emptyAndDeleteBucket). Transient faults are still retried by `_send`;
    // this budget is ONLY the BucketNotEmpty eventual-consistency wait.
    const delays = [2000, 3000];
    let lastErr;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        await this._send(new DeleteBucketCommand({ Bucket: bucketName }));
        return;
      } catch (err) {
        lastErr = err;
        // AWS SDK v3 surfaces the S3 error code as err.name; older shapes used
        // err.Code — accept both plus the message text.
        const isNotEmpty =
          err.name === 'BucketNotEmpty' ||
          err.Code === 'BucketNotEmpty' ||
          err.message?.includes('not empty');
        if (!isNotEmpty || attempt === delays.length) throw err;
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
    }
    throw lastErr;
  }

  /**
   * Delete every object under one key prefix, leaving the rest of the bucket
   * alone. This is how destroy removes one environment's folder from a bucket
   * it shares with other environments, such as its backup folder.
   *
   * SECURITY: a prefix that is empty, only slashes, or not `/`-terminated is
   * refused before any request. Each of those would match more than one
   * environment's keys (`prod` also matches `prod-eu/`), and the empty one
   * matches the whole bucket.
   *
   * @param {string} bucketName
   * @param {string} prefix - e.g. `staging/`
   * @returns {Promise<{objectsRemoved: number}>}
   */
  async deletePrefix(bucketName, prefix) {
    if (typeof prefix !== 'string' || !prefix.endsWith('/') || /^\/+$/.test(prefix)) {
      throw new Error(
        `Refusing to delete under key prefix ${JSON.stringify(prefix)} in ${bucketName}: a prefix must be a non-empty path ending in "/"`,
      );
    }
    const BATCH = 1000;
    let objectsRemoved = 0;
    let continuationToken;
    do {
      const listResult = await this._send(
        new ListObjectsV2Command({
          Bucket: bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      const keys = (listResult.Contents || []).map((obj) => ({ Key: obj.Key }));
      for (let i = 0; i < keys.length; i += BATCH) {
        const batch = keys.slice(i, i + BATCH);
        const res = await this._send(
          new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects: batch } }),
        );
        // DeleteObjects answers 200 even when some keys failed; those come
        // back in Errors, and counting them as removed would hide survivors.
        const failed = res?.Errors ?? [];
        if (failed.length > 0) {
          throw new Error(
            `${failed.length} object(s) under ${prefix} in ${bucketName} were not deleted (first: ${failed[0].Key}: ${failed[0].Code || failed[0].Message})`,
          );
        }
        objectsRemoved += batch.length;
      }
      continuationToken = listResult.IsTruncated ? listResult.NextContinuationToken : undefined;
    } while (continuationToken);
    return { objectsRemoved };
  }

  /**
   * Empty all objects from a bucket and then delete it.
   * Handles current objects, versioned objects/delete markers, and incomplete
   * multipart uploads.
   *
   * Step errors that look like "API not supported by provider" (NotImplemented,
   * MethodNotAllowed, 405/501) are tolerated and recorded as warnings — not all
   * S3-compatible providers expose ListObjectVersions / multipart listing.
   * Real errors (timeouts, 5xx, auth) propagate so callers can surface them
   * instead of getting an opaque BucketNotEmpty downstream.
   *
   * If `deleteBucket` finally fails with BucketNotEmpty, the thrown error is
   * enriched with a fresh listing summary so the operator can see exactly
   * what's left blocking deletion.
   *
   * @param {string} bucketName
   * @returns {Promise<{deleted: boolean, objectsRemoved: number, warnings: string[]}>}
   */
  async emptyAndDeleteBucket(bucketName) {
    let objectsRemoved = 0;
    const warnings = [];

    // 1. Delete current objects via ListObjectsV2.
    let continuationToken;
    do {
      const listResult = await this._send(
        new ListObjectsV2Command({ Bucket: bucketName, ContinuationToken: continuationToken }),
      );
      if (listResult.Contents?.length > 0) {
        await this._send(
          new DeleteObjectsCommand({
            Bucket: bucketName,
            Delete: { Objects: listResult.Contents.map((obj) => ({ Key: obj.Key })) },
          }),
        );
        objectsRemoved += listResult.Contents.length;
      }
      continuationToken = listResult.IsTruncated ? listResult.NextContinuationToken : undefined;
    } while (continuationToken);

    // 2. Delete all object versions and delete markers (required for versioned
    // buckets — without this, DeleteBucket fails with BucketNotEmpty even after
    // removing current objects).
    try {
      let keyMarker;
      let versionIdMarker;
      do {
        const versionsResult = await this._send(
          new ListObjectVersionsCommand({
            Bucket: bucketName,
            KeyMarker: keyMarker,
            VersionIdMarker: versionIdMarker,
          }),
        );
        const toDelete = [
          ...(versionsResult.Versions || []).map((v) => ({ Key: v.Key, VersionId: v.VersionId })),
          ...(versionsResult.DeleteMarkers || []).map((d) => ({
            Key: d.Key,
            VersionId: d.VersionId,
          })),
        ];
        if (toDelete.length > 0) {
          await this._send(
            new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects: toDelete } }),
          );
          objectsRemoved += toDelete.length;
        }
        keyMarker = versionsResult.IsTruncated ? versionsResult.NextKeyMarker : undefined;
        versionIdMarker = versionsResult.IsTruncated
          ? versionsResult.NextVersionIdMarker
          : undefined;
      } while (keyMarker);
    } catch (err) {
      if (S3CompatibleProvider._isUnsupportedApiError(err)) {
        warnings.push(`ListObjectVersions not supported by provider: ${err.name || err.message}`);
      } else {
        throw new Error(`Failed to list/delete object versions in ${bucketName}: ${err.message}`, {
          cause: err,
        });
      }
    }

    // 3. Abort incomplete multipart uploads (can also prevent bucket deletion).
    try {
      const uploads = await this._send(new ListMultipartUploadsCommand({ Bucket: bucketName }));
      for (const upload of uploads.Uploads || []) {
        await this._send(
          new AbortMultipartUploadCommand({
            Bucket: bucketName,
            Key: upload.Key,
            UploadId: upload.UploadId,
          }),
        );
      }
    } catch (err) {
      if (S3CompatibleProvider._isUnsupportedApiError(err)) {
        warnings.push(`ListMultipartUploads not supported by provider: ${err.name || err.message}`);
      } else {
        throw new Error(`Failed to abort multipart uploads in ${bucketName}: ${err.message}`, {
          cause: err,
        });
      }
    }

    // Now delete the empty bucket. Steps 1-3 above removed every object, version,
    // delete-marker, and multipart upload — so a BucketNotEmpty here is
    // eventual-consistency lag on the shell removal, not real data. Rather
    // than block the operator for minutes waiting for the provider to catch
    // up, we defer: return success-with-warning and leave the empty shell for
    // the orphan sweep or the next destroy. An empty bucket holds no data and
    // incurs no storage cost, and a re-deploy reuses it via `bucketExists`.
    // Any OTHER error (auth, 5xx, a genuinely non-empty bucket) still
    // propagates so callers surface it.
    try {
      await this.deleteBucket(bucketName);
    } catch (err) {
      const isNotEmpty =
        err.name === 'BucketNotEmpty' ||
        err.Code === 'BucketNotEmpty' ||
        /not empty/i.test(err.message ?? '');
      if (!isNotEmpty) throw err;
      return {
        deleted: false,
        shellDeferred: true,
        objectsRemoved,
        warnings: [
          ...warnings,
          `${bucketName} emptied (${objectsRemoved} objects removed) but the empty shell could not be removed yet (S3 eventual-consistency lag); left for the orphan sweep; no data or storage cost remains`,
        ],
      };
    }
    return { deleted: true, shellDeferred: false, objectsRemoved, warnings };
  }

  /**
   * Heuristic: does this S3 error mean "the provider doesn't expose this API"
   * vs. a transient or auth failure that we should surface? AWS standard
   * error codes plus a few HTTP status fallbacks for non-AWS providers.
   */
  static _isUnsupportedApiError(err) {
    const name = err?.name ?? '';
    const code = err?.Code ?? '';
    const status = err?.$metadata?.httpStatusCode;
    if (name === 'NotImplemented' || code === 'NotImplemented') return true;
    if (name === 'MethodNotAllowed' || code === 'MethodNotAllowed') return true;
    if (status === 405 || status === 501) return true;
    return false;
  }

  /**
   * Set the CORS policy browsers need for presigned uploads (PUT) and reads
   * (GET/HEAD) straight against the bucket. Scoped to explicit origins; a
   * wildcard is refused so a private bucket never answers credentialed
   * requests from arbitrary sites.
   * @param {string} bucketName - Bucket name
   * @param {string[]} allowedOrigins - Exact origins, e.g. ['https://example.com']
   * @param {object} [opts]
   * @param {number} [opts.untilVisibleMs=0] - keep retrying a 404 once a second for
   *   up to this long (a bucket created seconds ago); 0 fails on the first 404
   * @returns {Promise<void>}
   */
  async setBucketCors(bucketName, allowedOrigins, { untilVisibleMs = 0 } = {}) {
    if (!allowedOrigins?.length || allowedOrigins.includes('*')) {
      throw new Error('Bucket CORS needs explicit origins; a wildcard origin is not allowed.');
    }
    const command = new PutBucketCorsCommand({
      Bucket: bucketName,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: allowedOrigins,
            AllowedMethods: ['GET', 'PUT', 'HEAD'],
            AllowedHeaders: ['content-type', 'content-length'],
            ExposeHeaders: ['ETag'],
            MaxAgeSeconds: 3600,
          },
        ],
      },
    });
    // A bucket created seconds ago can answer 404 for a short while on some
    // stores (Hetzner). That is a definite answer to `_send`, so a caller
    // writing to a brand new bucket asks for its own bounded wait here.
    const deadline = Date.now() + untilVisibleMs;
    for (;;) {
      try {
        await this._send(command);
        return;
      } catch (err) {
        if (err?.$metadata?.httpStatusCode !== 404 || Date.now() + 1000 > deadline) throw err;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  /**
   * Every origin the bucket's CORS rules allow today. Deploy reads this to
   * skip the PUT when the rule already equals the environment's origins.
   * A bucket with no rule yet answers NoSuchCORSConfiguration (or a bare 404
   * on some providers); that is an empty list, not an error. Anything else
   * throws, so the caller treats the rule as unknown. That includes
   * NoSuchBucket, which a young Hetzner bucket answers transiently even
   * though it exists.
   * @param {string} bucketName - Bucket name
   * @returns {Promise<string[]>}
   */
  async getBucketCorsOrigins(bucketName) {
    try {
      // No rule is an answer. Some stores send it with no message, which the
      // SDK words `UnknownError`, a word the retry reads as a network failure:
      // it spent 15 s on a real new bucket before returning this empty list.
      const result = await this._send(new GetBucketCorsCommand({ Bucket: bucketName }), {
        terminal: isNoCorsRule,
      });
      return (result?.CORSRules ?? []).flatMap((rule) => rule.AllowedOrigins ?? []);
    } catch (err) {
      if (isNoCorsRule(err)) return [];
      throw err;
    }
  }

  /**
   * One HeadBucket with exactly one attempt: can THESE keys reach the bucket
   * right now? The app-key readiness check polls this inside the storage
   * finalize task (security plan R9); it is a consistency probe, so `_send`'s
   * transient retry would only blur what each probe saw.
   * @param {string} bucketName
   * @returns {Promise<boolean>}
   */
  async canHeadBucket(bucketName) {
    try {
      await this._send(new HeadBucketCommand({ Bucket: bucketName }), { maxAttempts: 1 });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One ListObjectsV2 with exactly one attempt: are THESE keys refused on the
   * bucket? True only on a 403 (AccessDenied). A success, a 404 or a network
   * error is not a denial, so the fence probe counts only clear refusals.
   * @param {string} bucketName
   * @returns {Promise<boolean>}
   */
  async isDeniedOn(bucketName) {
    try {
      await this._send(new ListObjectsV2Command({ Bucket: bucketName, MaxKeys: 1 }), {
        maxAttempts: 1,
      });
      return false;
    } catch (err) {
      return err?.$metadata?.httpStatusCode === 403 || err?.name === 'AccessDenied';
    }
  }

  /**
   * The bucket's policy as an object, or null when it has none
   * (NoSuchBucketPolicy, or a bare 404 that is not NoSuchBucket).
   * @param {string} bucketName
   * @returns {Promise<object|null>}
   */
  async getBucketPolicy(bucketName) {
    try {
      const result = await this._send(new GetBucketPolicyCommand({ Bucket: bucketName }));
      return result?.Policy ? JSON.parse(result.Policy) : null;
    } catch (err) {
      const name = err?.name ?? err?.Code ?? '';
      if (name === 'NoSuchBucketPolicy') return null;
      if (err?.$metadata?.httpStatusCode === 404 && name !== 'NoSuchBucket') return null;
      throw err;
    }
  }

  /**
   * Replace the bucket's policy.
   * @param {string} bucketName
   * @param {object} policy
   * @returns {Promise<void>}
   */
  async putBucketPolicy(bucketName, policy) {
    await this._send(
      new PutBucketPolicyCommand({ Bucket: bucketName, Policy: JSON.stringify(policy) }),
    );
  }

  /**
   * Remove the bucket's policy. Removing one that is already gone is fine.
   * @param {string} bucketName
   * @returns {Promise<void>}
   */
  async deleteBucketPolicy(bucketName) {
    await this._send(new DeleteBucketPolicyCommand({ Bucket: bucketName }));
  }

  /**
   * Get the S3 endpoint URL for this region
   * @returns {string}
   */
  getEndpoint() {
    return this.endpoint;
  }

  /**
   * This store at another region, same keys. An instance never changes
   * region: a bucket that lives elsewhere is addressed through its own
   * instance, so one bucket's answer can never move another's client.
   * @param {string} region
   * @returns {S3CompatibleProvider}
   */
  forRegion(region) {
    if (region === this.region) return this;
    return new this.constructor(this.accessKeyId, this.secretAccessKey, region);
  }

  /**
   * Get endpoint for a specific region
   * @param {string} region - Region ID
   * @returns {string|null}
   */
  static getEndpointForRegion(region) {
    // Deliberately polymorphic: must read the calling subclass's own ENDPOINTS
    // map (S3CompatibleProvider itself declares none), so
    // `HetznerS3Provider.getEndpointForRegion()` answers from Hetzner's map and
    // another provider's subclass from its own.
    // biome-ignore lint/complexity/noThisInStatic: see comment above
    return this.ENDPOINTS[region] || null;
  }
}

/**
 * Sanitize a project name into a valid S3 bucket name
 * S3 bucket naming rules:
 * - 3-63 characters
 * - Lowercase letters, numbers, and hyphens only
 * - Must start and end with letter or number
 * - No consecutive periods or adjacent period/hyphen
 *
 * @param {string} projectName - Project name to sanitize
 * @param {string} [suffix='storage'] - Suffix to append
 * @returns {string} - Valid bucket name
 */
export function sanitizeBucketName(projectName, suffix = 'storage') {
  const baseName = suffix ? `${projectName}-${suffix}` : projectName;

  return baseName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-') // Replace invalid chars with hyphens
    .replace(/-+/g, '-') // Collapse multiple hyphens
    .replace(/^-|-$/g, '') // Remove leading/trailing hyphens
    .slice(0, 63); // Truncate to max length
}

/**
 * A bucket pin is REJECTED rather than rewritten: the operator chose this exact
 * name, and deploying under a different one than they wrote is worse than
 * telling them to fix it. Same rules sanitizeBucketName enforces.
 *
 * @param {unknown} value
 * @param {string} what - e.g. `stateBucket pin`, shown after "Invalid"
 * @param {string} entry - the entry to fix
 * @param {string} file - the project file that holds it (CONFIG_FILE for the
 *   project pin, STATE_FILE for an environment's)
 * @returns {string}
 */
export function assertBucketPin(value, what, entry, file) {
  const pin = String(value);
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(pin)) {
    throw new Error(
      `Invalid ${what} ${JSON.stringify(value)} in ${file}: bucket ` +
        'names must be 3-63 chars of lowercase letters, digits and hyphens, starting and ' +
        `ending alphanumeric. Fix or remove the "${entry}" entry.`,
    );
  }
  return pin;
}

/**
 * Pick the Pulumi state bucket for an environment, in precedence order.
 *
 *   1. `envStateBucket` — the environment's PERSISTED name. An env that has
 *      deployed keeps the exact bucket it has been using; nothing may move it.
 *   2. `projectPin` — a project-level `stateBucket` in `.vibecarbon.json`, for
 *      operators who want one named bucket to hold their Pulumi state instead
 *      of a derived name. Pulumi's DIY layout keys state as
 *      `.pulumi/stacks/<project>/<stack>.json` and our Pulumi project name is
 *      constant, so distinct stack names coexist in one bucket safely. This is
 *      also what lets the e2e harness point every scenario at a single
 *      long-lived bucket rather than creating a brand-new one per run — a fresh
 *      bucket is the worst window for state-backend staleness and throttling,
 *      and a real customer's bucket is warm by the time it matters.
 *   3. Derivation from the project base (projectStateBucketBase). The base
 *      is stable, so this is also the bucket the last `destroy` kept: no
 *      handoff field is needed for the redeploy to resume it.
 *
 * @param {object} args
 * @param {string} [args.envStateBucket]
 * @param {string} [args.projectPin]
 * @param {string} args.projectBase - projectStateBucketBase(projectConfig)
 * @param {string} [args.generation]
 * @returns {string}
 */
export function resolveStateBucketName({ envStateBucket, projectPin, projectBase, generation }) {
  if (envStateBucket) return envStateBucket;
  if (projectPin !== undefined && projectPin !== null) {
    // Validate the pin HERE, before the deploy creates the app and backup
    // buckets: an invalid name surfacing later at createBucket leaves a
    // half-provisioned S3 setup with a raw provider error and no hint the pin
    // caused it — and an empty-string pin would otherwise win the fallback
    // chain and build the malformed backend URL `s3://?endpoint=...`
    // (review finding, 2026-08-15). Same rules sanitizeBucketName enforces,
    // but a pin is REJECTED rather than silently rewritten: the operator chose
    // this exact name, and deploying under a different one than they wrote is
    // worse than telling them to fix it.
    return assertBucketPin(projectPin, 'stateBucket pin', 'stateBucket', CONFIG_FILE);
  }
  return deriveStateBucketName(projectBase, generation);
}

/**
 * Derive the dedicated Pulumi-state bucket name from the project base name
 * (`projectStateBucketBase`, `<project>-<salt>-storage`). Pulumi state used to
 * live in the app storage bucket, which created a destroy-time circular hazard
 * (deleting the storage bucket nuked the state backend mid-destroy). State now
 * lives in a separate, per-project bucket derived once, deterministically, from
 * that base, so the derivation is stable across deploy / scale / destroy and
 * identical for every environment and both HA stacks (they share one state
 * bucket). The base is NOT the per-environment app bucket
 * (deriveEnvAppBucketName). An older CLI may have derived a different name, so
 * a deployed environment keeps its bucket through its persisted
 * `s3.stateBucket` (resolveStateBucketName rule 1), not through this function.
 *
 * GENERATION (2026-08-07): when the project carries a
 * `stateBucketGeneration`, it is embedded in the name and ROTATED when a
 * last-environment `destroy -purge` deletes the derived bucket, or could not
 * and left it for you to delete by hand — so the next
 * deploy derives a FRESH state-bucket name instead of recreating the deleted
 * one. A plain destroy keeps the bucket and leaves the generation alone. Hetzner Object Storage can ack
 * writes against a just-deleted-and-recreated same-name bucket and then lose
 * them (e4 restore→failover, 2026-08-07: the standby's up succeeded, its
 * state was gone from the bucket 45+ minutes later — not staleness, loss).
 * Persisted names always win over derivation, so live environments are
 * untouched by a rotation; only future derivations move.
 *
 * The generation suffix must SURVIVE the 63-char clip (a tail `.slice` would
 * eat it on long project names — observed as `…-storage-pulumi-stat`), so the
 * BASE is clipped and the functional suffix is preserved whole.
 *
 * @param {string} projectBaseName - The project base (e.g. `myapp-cd9ecc-storage`)
 * @param {string} [generation] - 6-hex state-bucket generation; omitted for
 *   legacy projects (pre-generation names remain byte-stable)
 * @returns {string} - Valid state bucket name (e.g.
 *   `myapp-storage-pulumi-state-a1b2c3`)
 */
export function deriveStateBucketName(projectBaseName, generation) {
  const suffix = generation ? `pulumi-state-${generation}` : 'pulumi-state';
  const clipped = projectBaseName.slice(0, Math.max(3, 63 - suffix.length - 1));
  return sanitizeBucketName(clipped, suffix);
}

/**
 * Derive a project bucket name, embedding the project's bucket salt when it
 * has one: `<name>-<salt>-<suffix>`.
 *
 * The salt (6 hex chars, generated once by `vibecarbon create` and persisted
 * top-level in `.vibecarbon.json` as `bucketSalt`) exists because bucket
 * names are GLOBAL per provider namespace — two customers deploying projects
 * both named `myapp` would otherwise race for the same `myapp-storage`
 * bucket and the loser's deploy fails on a bucket it can't own.
 *
 * Projects created before the salt existed have no `bucketSalt` key and keep
 * deriving their legacy unsalted names — their deployed environments' destroy
 * paths find buckets by exactly those literals. The salt sits AFTER the
 * project name so prefix-based e2e sweeps (`testapp-*`) keep matching.
 *
 * @param {{ projectName: string, bucketSalt?: string }} projectConfig
 * @param {string} [suffix]
 * @returns {string}
 */
export function deriveProjectBucketName(projectConfig, suffix = 'storage') {
  const base = projectConfig.bucketSalt
    ? `${projectConfig.projectName}-${projectConfig.bucketSalt}`
    : projectConfig.projectName;
  return sanitizeBucketName(base, suffix);
}

/**
 * The per-project base the Pulumi state bucket name derives from
 * (deriveStateBucketName): `<project>-<salt>-storage`, independent of the
 * per-environment app bucket. It does NOT reproduce every older derivation
 * (main derived from the persisted app bucket, `...-storage-<gen>` for a
 * project with a bucket generation), so a live environment keeps its
 * state bucket through the PERSISTED `s3.stateBucket` that deploy carries
 * (resolveStateBucketName rule 1), never through this base.
 *
 * @param {{ projectName: string, bucketSalt?: string }} projectConfig
 * @returns {string}
 */
export function projectStateBucketBase(projectConfig) {
  return deriveProjectBucketName(projectConfig, 'storage');
}

const APP_BUCKET_SUFFIX = 'storage';
const BACKUPS_BUCKET_SUFFIX = 'backups';
const MAX_BUCKET_NAME = 63;

/**
 * `<project>-<salt>-<segment>-<suffix>`, the shape of every bucket name that
 * carries a segment (an environment, a storage region) besides the project.
 *
 * When that does not fit in 63 characters, the project part is clipped and an
 * 8-hex hash of sha256(`hashKey`) goes before `-<suffix>`. The salt and the
 * segment are never clipped, so two segments never collide; the hash form is
 * also used when the segment itself needed sanitizing, because sanitizing
 * could fold two segments together.
 *
 * @param {{ projectName: string, bucketSalt?: string }} projectConfig
 * @param {string} segment
 * @param {string} suffix
 * @param {string} hashKey - what the hash covers; part of the name's identity
 * @param {(fixed: string) => Error} tooLong - the error when even the
 *   unclippable part does not fit
 * @returns {string}
 */
function segmentBucketName(projectConfig, segment, suffix, hashKey, tooLong) {
  const { projectName, bucketSalt } = projectConfig;
  const clean = sanitizeBucketName(segment, '');
  const salt = bucketSalt ? sanitizeBucketName(bucketSalt, '') : '';
  const tail = [salt, clean].filter(Boolean).join('-');
  const full = sanitizeBucketName(`${projectName}-${tail}`, '');
  if (clean === segment && full.length + 1 + suffix.length <= MAX_BUCKET_NAME) {
    return `${full}-${suffix}`;
  }
  const hash = createHash('sha256').update(hashKey).digest('hex').slice(0, 8);
  const fixed = `${tail}-${hash}-${suffix}`;
  const room = MAX_BUCKET_NAME - fixed.length - 1;
  if (room < 0) throw tooLong(fixed);
  const project = sanitizeBucketName(projectName, '').slice(0, room).replace(/-+$/, '');
  return project ? `${project}-${fixed}` : fixed;
}

/**
 * The app uploads bucket of one environment: `<project>-<salt>-<env>-storage`
 * (`<project>-<env>-storage` for a project created before the salt existed).
 *
 * A pure function of (projectName, bucketSalt, envName), so an environment
 * resolves the same bucket on every deploy, including after a plain destroy.
 *
 * When that does not fit in 63 characters, the project part is clipped and an
 * 8-hex hash of sha256(projectName \0 salt \0 env) goes before `-storage`
 * (segmentBucketName). The env segment is never clipped, so two environments
 * never collide.
 *
 * @param {{ projectName: string, bucketSalt?: string }} projectConfig
 * @param {string} envName
 * @returns {string}
 */
export function deriveEnvAppBucketName(projectConfig, envName) {
  const { projectName, bucketSalt } = projectConfig;
  return segmentBucketName(
    projectConfig,
    envName,
    APP_BUCKET_SUFFIX,
    `${projectName}\0${bucketSalt ?? ''}\0${envName}`,
    (fixed) =>
      new Error(
        `Environment name "${envName}" is too long for an app bucket name: ` +
          `"${fixed}" alone is ${fixed.length} characters and bucket names allow ${MAX_BUCKET_NAME}. ` +
          'Use a shorter environment name.',
      ),
  );
}

/**
 * The backups bucket of a project's further storage region:
 * `<project>-<salt>-<region>-backups` (`<project>-<region>-backups` before the
 * salt existed). The project's first storage region keeps
 * `deriveProjectBucketName(projectConfig, 'backups')`, so a single-region
 * project keeps the one bucket it has always had; which name an environment
 * gets is decided only by chooseBackupsBucket (src/lib/backups-bucket.js).
 *
 * `region` is the STORAGE region slug (an ENDPOINTS key of the store), never
 * the compute region: two compute regions that store in one region share one
 * bucket. The salt separates customers, the region a project's regions, and
 * the `-backups` tail stays last so `*-backups` globs and the e2e sweeps'
 * patterns still match.
 *
 * When that does not fit in 63 characters, the project part is clipped and an
 * 8-hex hash of sha256(projectName \0 salt \0 region \0 backups) goes before
 * `-backups`; the salt and the region are never clipped. The longest slug
 * today, Linode's `us-southeast-1`, leaves 24 characters for the project.
 *
 * @param {{ projectName: string, bucketSalt?: string }} projectConfig
 * @param {string} region
 * @returns {string}
 */
export function deriveRegionBackupsBucketName(projectConfig, region) {
  const { projectName, bucketSalt } = projectConfig;
  return segmentBucketName(
    projectConfig,
    region,
    BACKUPS_BUCKET_SUFFIX,
    `${projectName}\0${bucketSalt ?? ''}\0${region}\0${BACKUPS_BUCKET_SUFFIX}`,
    (fixed) =>
      new Error(
        `Storage region "${region}" is too long for a backups bucket name: ` +
          `"${fixed}" alone is ${fixed.length} characters and bucket names allow ${MAX_BUCKET_NAME}.`,
      ),
  );
}
