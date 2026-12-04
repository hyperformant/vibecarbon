/**
 * SSH-based server resource utilization collection for e2e tests.
 *
 * Connects to deployed servers, collects CPU/memory/disk metrics, and returns
 * typed results. All functions are designed to fail gracefully — metric
 * collection should never crash a test.
 */

import { existsSync } from 'node:fs';
import { HA_ROLES, resolvePair } from '../../../src/lib/cli/resolve-primary.js';
import { sshKeyPathFor, sshRun } from '../../../src/lib/ssh.js';
import type { ResourceMetrics } from '../scenarios/types.js';
import { redactHostDiagnostics } from './host-diagnostics.js';
import { readProjectConfig } from './project-config.js';
import { sshUnreachableSince } from './ssh-reachability.js';

/**
 * Why an ssh call failed, for a failure message. The runner's message starts
 * `Command failed: ssh ...` and carries the remote command, so with a multi-line
 * command its first line never gives the reason: that is in stderr. Redacted
 * because remote stderr lands in CI logs.
 */
export function sshFailureReason(err: unknown): string {
  if (!(err instanceof Error)) return redactHostDiagnostics(String(err));
  const { stderr, status, timedOut } = err as Error & {
    stderr?: unknown;
    status?: number | null;
    timedOut?: boolean;
  };
  const lastLine = String(stderr ?? '')
    .trim()
    .split('\n')
    .pop();
  if (lastLine) return redactHostDiagnostics(`exit ${status ?? '?'}: ${lastLine}`);
  if (timedOut) return 'the ssh call was killed at its time limit';
  return redactHostDiagnostics(err.message.split('\n')[0]);
}

/** For a caller that polls on its own bound, or only collects diagnostics. */
export const ONE_ATTEMPT = Object.freeze({ transportRetry: false });

/**
 * Run one command as root on a server, the caller's time limit on each
 * attempt. Returns what it printed, trimmed. Throws what the CLI's runner
 * throws (a non-zero exit, the time limit), with `status`, `stdout`, `stderr`
 * and `timedOut` on the error: sshFailureReason reads them.
 *
 * The one way the e2e harness reaches a server, and it is the CLI's own
 * (src/lib/ssh.js sshRun): the host keys the deploy pinned beside the key, one
 * multiplexed connection per host, and the runner's own answer to an sshd that
 * has not started answering (isNeverStartedSshTransportFailure). The harness
 * used to spawn ssh itself, a new connection per call with one attempt, so a
 * server the CLI would have reached failed the scenario instead (vultr/k8s
 * verify-scale, run 47266814350: one banner-exchange timeout a minute after
 * the resized master booted). tests/unit/e2e/harness-ssh-census.test.ts keeps
 * every call on it.
 *
 * `transportRetry: false` (ONE_ATTEMPT) is the runner's opt-out for a caller
 * that polls on its own bound or only collects diagnostics.
 */
export function sshOutput(
  ip: string,
  sshKeyPath: string,
  remote: string,
  timeoutMs: number,
  { transportRetry = true }: { transportRetry?: boolean } = {},
): Promise<string> {
  // bash -c: `remote` is one shell command line, as root's login shell got it
  // before. An empty stdin ends at once, so nothing remote waits on it.
  return sshRun(ip, sshKeyPath, ['bash', '-c', remote], {
    timeout: timeoutMs,
    input: '',
    transportRetry,
  });
}

/** One ssh call, as data. `status` is null when ssh was killed (the time limit). */
export interface SshExecOnceResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  message: string;
}

/** sshOutput for a caller that classifies the failure itself. Never throws. */
export async function sshExecOnce(
  ip: string,
  sshKeyPath: string,
  remote: string,
  timeoutMs = 30_000,
  options?: { transportRetry?: boolean },
): Promise<SshExecOnceResult> {
  try {
    const stdout = await sshOutput(ip, sshKeyPath, remote, timeoutMs, options);
    return { ok: true, status: 0, stdout, stderr: '', message: '' };
  } catch (err) {
    // The runner rejects on a non-zero exit or the time limit; stdout and
    // stderr still carry the remote command's own error text, the useful part.
    const e = err as {
      status?: number | null;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      message?: string;
    };
    return {
      ok: false,
      status: typeof e.status === 'number' ? e.status : null,
      stdout: e.stdout ? e.stdout.toString().trim() : '',
      stderr: e.stderr ? e.stderr.toString().trim() : '',
      message: e.message ?? 'ssh exec failed',
    };
  }
}

/**
 * One command for the resource metrics: trimmed stdout, or null on any
 * failure. One attempt on a 10 s limit, and it never condemns the host: the
 * config canary runs earlier in the same phase with a 90 s budget and an
 * explicit abort predicate, so a black-holed host is already condemned by the
 * time metrics are collected. The metrics path reads that verdict (see
 * collectResourceMetrics) and never writes one.
 */
async function sshExec(
  serverIp: string,
  sshKeyPath: string,
  command: string,
): Promise<string | null> {
  try {
    return await sshOutput(serverIp, sshKeyPath, command, 10_000, ONE_ATTEMPT);
  } catch {
    return null;
  }
}

/**
 * Parse /proc/stat CPU values.
 * Returns { idle, total } or null if the line cannot be parsed.
 *
 * /proc/stat first line format:
 *   cpu  user nice system idle iowait irq softirq steal guest guest_nice
 */
function parseCpuLine(line: string): { idle: number; total: number } | null {
  // Remove the "cpu" prefix and split on whitespace
  const parts = line
    .replace(/^cpu\s+/, '')
    .trim()
    .split(/\s+/)
    .map(Number);
  if (parts.length < 4 || parts.some(Number.isNaN)) return null;

  const idle = parts[3]; // 4th field is idle
  const total = parts.reduce((sum, v) => sum + v, 0);
  return { idle, total };
}

/**
 * Collect CPU usage by taking two /proc/stat snapshots 1 second apart.
 * Returns CPU usage percentage or null on failure.
 */
async function collectCpu(serverIp: string, sshKeyPath: string): Promise<number | null> {
  // Single SSH call: read /proc/stat, sleep 1s, read again.
  // This avoids two separate SSH connections.
  const output = await sshExec(
    serverIp,
    sshKeyPath,
    'head -1 /proc/stat && sleep 1 && head -1 /proc/stat',
  );
  if (!output) return null;

  const lines = output.split('\n').filter((l) => l.startsWith('cpu '));
  if (lines.length < 2) return null;

  const sample1 = parseCpuLine(lines[0]);
  const sample2 = parseCpuLine(lines[1]);
  if (!sample1 || !sample2) return null;

  const idleDelta = sample2.idle - sample1.idle;
  const totalDelta = sample2.total - sample1.total;
  if (totalDelta === 0) return 0;

  return ((totalDelta - idleDelta) / totalDelta) * 100;
}

/**
 * Collect memory metrics from `free -m`.
 * Returns { usedMb, totalMb } or null on failure.
 *
 * Expected output:
 *               total        used        free      shared  buff/cache   available
 * Mem:           7951        1234        4567         123        2150        6234
 */
async function collectMemory(
  serverIp: string,
  sshKeyPath: string,
): Promise<{ usedMb: number; totalMb: number } | null> {
  const output = await sshExec(serverIp, sshKeyPath, 'free -m');
  if (!output) return null;

  const memLine = output.split('\n').find((l) => l.startsWith('Mem:'));
  if (!memLine) return null;

  const parts = memLine.split(/\s+/);
  // parts[0] = "Mem:", parts[1] = total, parts[2] = used
  const totalMb = Number(parts[1]);
  const usedMb = Number(parts[2]);
  if (Number.isNaN(totalMb) || Number.isNaN(usedMb)) return null;

  return { usedMb, totalMb };
}

/**
 * Collect disk metrics from `df -BG /`.
 * Returns { usedGb, totalGb } or null on failure.
 *
 * Expected output:
 * Filesystem     1G-blocks  Used Available Use% Mounted on
 * /dev/sda1            78G   12G       62G  16% /
 */
async function collectDisk(
  serverIp: string,
  sshKeyPath: string,
): Promise<{ usedGb: number; totalGb: number } | null> {
  const output = await sshExec(serverIp, sshKeyPath, 'df -BG /');
  if (!output) return null;

  const lines = output.split('\n');
  // The data is on the second line (first is header)
  if (lines.length < 2) return null;

  const parts = lines[1].split(/\s+/);
  // parts[0] = filesystem, parts[1] = size, parts[2] = used
  // Values end in 'G', e.g. "78G", "12G"
  const totalGb = Number.parseInt(parts[1], 10);
  const usedGb = Number.parseInt(parts[2], 10);
  if (Number.isNaN(totalGb) || Number.isNaN(usedGb)) return null;

  return { usedGb, totalGb };
}

/**
 * Collect resource utilization metrics from a server via SSH.
 * Returns null if the SSH connection fails or metrics cannot be parsed.
 */
export async function collectResourceMetrics(
  serverIp: string,
  sshKeyPath: string,
): Promise<ResourceMetrics | null> {
  // Already-condemned host: three SSH round-trips (one of them with a built-in
  // 1s sleep) against a black-holed :22 buy nothing but wall-clock.
  if (sshUnreachableSince(serverIp)) return null;
  try {
    // CPU requires a 1-second sleep between samples, so we run it first.
    // Memory and disk are instant but depend on the same SSH connection being reachable.
    const cpuPercent = await collectCpu(serverIp, sshKeyPath);
    if (cpuPercent === null) return null;

    const memory = await collectMemory(serverIp, sshKeyPath);
    if (!memory) return null;

    const disk = await collectDisk(serverIp, sshKeyPath);
    if (!disk) return null;

    return {
      cpuPercent: Math.round(cpuPercent * 100) / 100,
      memoryUsedMb: memory.usedMb,
      memoryTotalMb: memory.totalMb,
      diskUsedGb: disk.usedGb,
      diskTotalGb: disk.totalGb,
    };
  } catch {
    return null;
  }
}

/**
 * Extract the k3s registry-mirror address from the contents of a node's
 * `/etc/rancher/k3s/registries.yaml`. That file is the one place both
 * providers' cloud-init actually write the mirror address, and it's the
 * SAME shape on both: `carbon/cloud-init/k3s/master-init.sh` (Hetzner)
 * hardcodes the mirror to the static private IP it pins at Pulumi
 * declare-time (`10.0.1.1`); `carbon/cloud-init/k3s/do-master-init.sh`
 * (DigitalOcean) has no static IP to pin — DO VPCs assign private IPs only
 * after the droplet exists — so it resolves its own address from DO's
 * metadata service at boot and writes that instead. Reading the address
 * back off the node's own registries.yaml is the one derivation that's
 * correct for both, without hardcoding either provider's shape or a second
 * copy of the address logic in test code.
 *
 * Expected shape (both providers, byte-identical apart from the address):
 *   mirrors:
 *     "<address>:5000":
 *       endpoint:
 *         - "http://<address>:5000"
 *
 * Returns null if the content doesn't contain that line (missing file,
 * ssh failure text piped in instead, or an unexpected k3s registries.yaml
 * shape).
 */
export function extractRegistryMirrorAddress(registriesYaml: string): string | null {
  const match = registriesYaml.match(/^ {2}"([^"]+)":$/m);
  return match ? match[1] : null;
}

/**
 * Configuration structure for a single environment within .vibecarbon.json.
 * Only the fields relevant to server IP extraction are typed here.
 *
 * For k8s deployments the orchestrator now persists ONE entry per role
 * (master + database + worker-N), so iterating `servers[].ip` already
 * fans out to every node. The `dbIp` field on the master entry is
 * kept for back-compat with failover.js's existing lookup; we read it
 * here too so older `.vibecarbon.json` files that pre-date the multi-
 * entry persistence still get the db node covered.
 */
interface EnvConfig {
  deployMode?: string;
  servers?: Array<{
    ip: string;
    name?: string;
    role?: string;
    dbIp?: string;
  }>;
  ha?: {
    enabled?: boolean;
    primary?: { masterIp: string; dbIp?: string; region?: string };
    standby?: { masterIp: string; dbIp?: string; region?: string };
  };
}

interface ProjectConfig {
  environments?: Record<string, EnvConfig>;
}

/**
 * Get the server IP(s) for an environment from the .vibecarbon.json config.
 *
 * Returns every node's public IP that the test could meaningfully resize
 * or probe — for k8s/k8s-HA that means master + database + each worker
 * (and on HA, the same triplet for the standby cluster). For
 * compose/compose-HA it's the one VPS (or two for HA primary/standby).
 *
 * Returns an empty array if the config cannot be read or the environment
 * is not found.
 */
export function getServerIps(projectDir: string, env: string): string[] {
  try {
    const config = readProjectConfig<ProjectConfig>(projectDir);
    const envConfig = config?.environments?.[env];
    if (!envConfig) return [];

    const out: string[] = [];
    const seen = new Set<string>();
    const push = (ip?: string | null) => {
      if (!ip || seen.has(ip)) return;
      seen.add(ip);
      out.push(ip);
    };

    // HA pairs (resolvePair), role primary first: callers treat
    // serverIps[0] as "the master" (the node to SSH for exec-based checks),
    // and a failover exchanges ha.primary and ha.standby without reordering
    // servers[], so array order names the OLD primary once a failover has
    // happened. Each side's master + database: verify-scale needs every
    // provider-managed node, and the standby cluster's db node is otherwise
    // invisible to the test.
    const pair = resolvePair(envConfig, { env });
    for (const role of HA_ROLES) {
      push(pair?.[role]?.ip);
      push(pair?.[role]?.dbIp);
    }

    // Every other node: one entry per node role on k8s (master + database +
    // worker-N), one VPS on compose. We also surface any `dbIp` carried on the
    // master entry.
    for (const srv of envConfig.servers ?? []) {
      push(srv.ip);
      push(srv.dbIp);
    }

    return out;
  } catch {
    return [];
  }
}

/**
 * Get the SSH key path for a deployed environment, or null when no key file
 * exists. The path itself comes from the CLI's own helper (src/lib/ssh.js
 * sshKeyPathFor): every deploy mode writes `.vibecarbon/deploy_key_<env>`.
 */
export function getSshKeyPath(projectDir: string, env: string): string | null {
  const path = sshKeyPathFor(env, projectDir);
  return existsSync(path) ? path : null;
}
