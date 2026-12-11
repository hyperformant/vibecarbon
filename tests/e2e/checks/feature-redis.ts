/**
 * Redis feature verification checks.
 *
 * Validates Redis connectivity via SSH (redis-cli in the container/pod).
 * All checks are fault-tolerant and never throw.
 *
 * SECURITY: every remote command is built from trusted test fixtures
 * (scenario configs with server IPs and SSH key paths), never from external
 * user input, and runs through the harness's one ssh call (utils/ssh.ts
 * sshOutput): no local shell.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isK8sTier } from '../../../src/lib/deploy/tier-registry.js';
import { parseDotenv } from '../../../src/lib/dotenv.js';
import type { DeployMode, VerificationResult } from '../scenarios/types.js';
import { ONE_ATTEMPT, sshOutput } from '../utils/ssh.js';

const SSH_TIMEOUT_MS = 10_000;

/** The features a deploy runs: Redis is built in on k8s and k8s-ha, and `add redis` on compose. */
export function withBuiltInRedis(mode: DeployMode, features: readonly string[]): string[] {
  return isK8sTier(mode) && !features.includes('redis') ? [...features, 'redis'] : [...features];
}

/**
 * Run Redis feature checks.
 */
export async function runRedisChecks(
  _domain: string,
  serverIp?: string,
  sshKeyPath?: string,
  projectDir?: string,
  isCompose = true,
): Promise<VerificationResult[]> {
  const results: VerificationResult[] = [];
  const hasSSH = Boolean(serverIp && sshKeyPath);

  // Read Redis password from the local project's .env file. `.env` is
  // checked before `.env.local` (unlike readEnvFiles' "local wins" layering)
  // so the first file that actually defines the key wins; break as soon as
  // one does.
  let redisPassword = '';
  if (projectDir) {
    for (const envFile of ['.env', '.env.local']) {
      try {
        const content = readFileSync(join(projectDir, envFile), 'utf-8');
        const value = parseDotenv(content).REDIS_PASSWORD;
        if (value) {
          redisPassword = value;
          break;
        }
      } catch {
        // Try next file — redis-cli will fail with NOAUTH if no password is found
      }
    }
  }
  const authFlag = redisPassword ? `-a '${redisPassword}' --no-auth-warning` : '';

  // Build the redis-cli command based on deploy mode.
  // Compose: docker exec into the Redis container
  // K8s: kubectl exec into the Redis pod
  let redisCliPrefix: string;
  if (isCompose) {
    const containerCmd = 'docker ps -qf "name=redis"';
    redisCliPrefix = `docker exec \\$(${containerCmd}) redis-cli`;
  } else {
    const podCmd =
      'kubectl get pod -n carbon8 -l app=redis -o jsonpath="{.items[0].metadata.name}" 2>/dev/null';
    redisCliPrefix = `kubectl exec -n carbon8 \\$(${podCmd}) -- redis-cli`;
  }

  results.push(
    await checkRedisPing(
      hasSSH ? serverIp : undefined,
      hasSSH ? sshKeyPath : undefined,
      authFlag,
      redisCliPrefix,
    ),
  );
  results.push(
    await checkRedisSetGet(
      hasSSH ? serverIp : undefined,
      hasSSH ? sshKeyPath : undefined,
      authFlag,
      redisCliPrefix,
    ),
  );

  return results;
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

/**
 * Verify Redis is responding to PING.
 *
 * Primary (SSH): docker exec into the Redis container and run `redis-cli PING`.
 * Without SSH it fails: there is no HTTP route that reports Redis.
 */
export async function checkRedisPing(
  serverIp?: string,
  sshKeyPath?: string,
  authFlag = '',
  redisCliPrefix = 'redis-cli',
): Promise<VerificationResult> {
  const start = performance.now();

  // Primary: SSH-based PING (with retries — Redis may still be starting)
  if (serverIp && sshKeyPath) {
    const MAX_ATTEMPTS = 4;
    const RETRY_DELAY_MS = 5_000;
    let lastError = '';

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const pingCmd = `${redisCliPrefix} ${authFlag} PING`;
        // One attempt per PING: this loop is the wait for Redis to answer.
        const stdout = await runSSH(serverIp, sshKeyPath, pingCmd, ONE_ATTEMPT);

        if (stdout.trim() === 'PONG') {
          return {
            checkName: 'redis_ping',
            status: 'pass',
            responseTimeMs: Math.round(performance.now() - start),
            details: { method: 'ssh', response: 'PONG', attempts: attempt },
          };
        }
        lastError = `Expected PONG, got: ${stdout.trim()}`;
      } catch (err) {
        lastError = `SSH PING failed: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }

    return {
      checkName: 'redis_ping',
      status: 'fail',
      responseTimeMs: Math.round(performance.now() - start),
      errorMessage: lastError,
      details: { method: 'ssh', attempts: MAX_ATTEMPTS },
    };
  }

  // No HTTP fallback: no app route reports Redis. The old fallback probed
  // `https://{domain}/health` (not a route; the liveness route is /api/health
  // and carries no redis field) and passed on any truthy `body.redis`, so it
  // could only ever fail or pass on content that does not prove a PONG.
  return {
    checkName: 'redis_ping',
    status: 'fail',
    responseTimeMs: Math.round(performance.now() - start),
    errorMessage:
      'No SSH access to the Redis host: PING cannot be verified (no app route reports Redis)',
    details: { method: 'none' },
  };
}

/**
 * Verify Redis SET/GET/DEL cycle works correctly.
 *
 * Only runs when SSH access is available. Writes a test key, reads it back,
 * and cleans up. Self-skips (status 'skip', NOT fail) without SSH — a missing
 * SSH handle is a precondition gap, not a Redis defect, so it must not redden
 * the run (and must not read as a green pass either).
 */
async function checkRedisSetGet(
  serverIp?: string,
  sshKeyPath?: string,
  authFlag = '',
  redisCliPrefix = 'redis-cli',
): Promise<VerificationResult> {
  const start = performance.now();

  if (!serverIp || !sshKeyPath) {
    return {
      checkName: 'redis_set_get',
      status: 'skip',
      responseTimeMs: Math.round(performance.now() - start),
      details: { skipped: true, reason: 'no SSH access available for SET/GET test' },
    };
  }

  try {
    // SET
    const setResult = await runSSH(
      serverIp,
      sshKeyPath,
      `${redisCliPrefix} ${authFlag} SET e2e_test "hello"`,
    );

    if (setResult.trim() !== 'OK') {
      return {
        checkName: 'redis_set_get',
        status: 'fail',
        responseTimeMs: Math.round(performance.now() - start),
        errorMessage: `SET returned unexpected result: ${setResult.trim()}`,
        details: { step: 'set', response: setResult.trim() },
      };
    }

    // GET
    const getResult = await runSSH(
      serverIp,
      sshKeyPath,
      `${redisCliPrefix} ${authFlag} GET e2e_test`,
    );

    if (getResult.trim() !== 'hello') {
      // Clean up even on failure
      await trySSH(serverIp, sshKeyPath, `${redisCliPrefix} ${authFlag} DEL e2e_test`);

      return {
        checkName: 'redis_set_get',
        status: 'fail',
        responseTimeMs: Math.round(performance.now() - start),
        errorMessage: `GET returned unexpected result: ${getResult.trim()}`,
        details: { step: 'get', expected: 'hello', actual: getResult.trim() },
      };
    }

    // DEL (cleanup)
    await runSSH(serverIp, sshKeyPath, `${redisCliPrefix} ${authFlag} DEL e2e_test`);

    return {
      checkName: 'redis_set_get',
      status: 'pass',
      responseTimeMs: Math.round(performance.now() - start),
      details: { method: 'ssh', set: 'OK', get: 'hello', deleted: true },
    };
  } catch (err) {
    return {
      checkName: 'redis_set_get',
      status: 'fail',
      responseTimeMs: Math.round(performance.now() - start),
      errorMessage: `SET/GET cycle failed: ${err instanceof Error ? err.message : String(err)}`,
      details: { method: 'ssh' },
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** One command on the server over ssh, on a 10 s limit. Throws on failure. */
function runSSH(
  serverIp: string,
  sshKeyPath: string,
  remoteCmd: string,
  options?: { transportRetry?: boolean },
): Promise<string> {
  return sshOutput(serverIp, sshKeyPath, remoteCmd, SSH_TIMEOUT_MS, options);
}

/** runSSH for best-effort cleanup: a failure is swallowed. */
async function trySSH(serverIp: string, sshKeyPath: string, remoteCmd: string): Promise<void> {
  try {
    await runSSH(serverIp, sshKeyPath, remoteCmd);
  } catch {
    // Intentionally swallowed -- used for cleanup
  }
}
