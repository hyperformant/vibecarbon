/**
 * `vibecarbon diagnose [env] [section]`
 *
 * One-command full cluster state dump. Writes a timestamped report to
 * ~/.vibecarbon/diag-<env>-<ts>.txt and tees a summary to stdout. Companion
 * to `vibecarbon shell` — when something is wrong, this is the single
 * command that gathers every signal that's
 * helped diagnose past failures (node IPs, CoreDNS config, Flux state,
 * pod-level DNS probes, hcloud resource state).
 *
 * Sections:
 *   nodes    — kubectl get nodes -o wide + ssh systemctl status k3s
 *              + journalctl -u k3s + ip addr + dmesg via SSH
 *   pods     — kubectl get pods -A, describe non-Running pods, logs for
 *              crashlooping pods
 *   tls      - cert-manager Certificates, CertificateRequests, Orders and
 *              Challenges (with their reasons) in every namespace, and the
 *              tail of the cert-manager controller log
 *   network  — CoreDNS configmap + logs, Flannel + kube-proxy logs,
 *              hcloud-ccm + hcloud-csi logs, in-cluster busybox DNS probe
 *   flux     — kubectl -n flux-system get gitrepository,kustomization,
 *              helmrelease + describe + controller logs
 *   hcloud   — server/network/firewall/floating-ip/PG/SSH-key list
 *   all      — every section (default)
 *
 * Each probe is wrapped so a failure in one section doesn't prevent the
 * others from running — partial output is far more useful than nothing.
 *
 * Deploy-mode dispatch: the sections above describe the KUBERNETES path.
 * A compose / compose-ha env has no nodes/pods/Flux to inspect, so it routes
 * to a separate SSH-based collector (diagnoseCompose) that dumps the
 * compose-relevant state instead — container states + health, recent
 * per-service logs, Traefik/ACME cert state, and host disk pressure. The
 * `section` positional is k8s-only; compose dumps its full fixed set.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlagsOrExit } from './lib/cli/parse-flags.js';
import {
  AmbiguousPrimaryError,
  resolvePair,
  resolvePrimary,
  serverRole,
} from './lib/cli/resolve-primary.js';
import { c } from './lib/colors.js';
import { loadProjectConfig } from './lib/config.js';
import { VC_COMPOSE } from './lib/deploy/compose/command.js';
import { certManagerLogArgv } from './lib/deploy/k8s/acme-challenges.js';
import { isComposeTier, resolveTier } from './lib/deploy/tier-registry.js';
import { buildHostKeyOpts } from './lib/host-keys.js';
import { DIAG_BUSYBOX_IMAGE, DIAG_NETSHOOT_IMAGE } from './lib/images.js';
import { clusterKubeconfigs } from './lib/kubeconfig.js';
import { ensureOperatorIpAccessWarn } from './lib/operator-ip.js';
import { assertInProjectDir } from './lib/project-guard.js';
import { providerFor, providerIdFor, resolveProviderToken } from './lib/providers/index.js';
import { shEscape } from './lib/shell.js';
import { sshKeyPathFor, sshRun } from './lib/ssh.js';
import { vibecarbonHome } from './lib/vibecarbon-home.js';

/**
 * One-line note printed (and saved to the report) when `hcloud` is
 * requested but the environment's provider isn't Hetzner (R9 gate).
 * Takes the provider id, not the resolved Provider class — this note only
 * needs the id to read out, so reading it directly is simpler and more
 * robust than resolving a provider class it never uses.
 * @param {string} providerId
 * @returns {string}
 */
export function hcloudGateSkipNote(providerId) {
  return `Skipping hcloud section, provider is ${providerId}, not Hetzner.`;
}

// Sections that run as part of `diagnose all`. Egress is intentionally
// excluded — its netshoot image pull + multi-probe battery can take 30-60s,
// which is fine for an explicit `diagnose <env> egress` invocation but
// disproportionate for the default sweep.
const SECTIONS = ['nodes', 'pods', 'tls', 'network', 'flux', 'hcloud'];
const OPTIONAL_SECTIONS = ['egress'];
const ALL_VALID_SECTIONS = [...SECTIONS, ...OPTIONAL_SECTIONS];

/** @type {import('./lib/cli/parse-flags.js').CommandSpec & { summary?: string, description?: string, examples?: Array<{ command: string, description?: string }> }} */
export const SPEC = {
  name: 'diagnose',
  summary: 'Dump cluster state (nodes, pods, Flux, network) to ~/.vibecarbon/diag-*',
  description: [
    'Streams sections to stdout AND writes the full report to:',
    '  ~/.vibecarbon/diag-<env>-<timestamp>.txt',
    '',
    'On a k8s-ha pair it reads both clusters, the same sections on each, and',
    'labels every section with the cluster, its side and its role.',
  ].join('\n'),
  positional: [
    {
      name: 'env',
      optional: true,
      description: 'Environment to inspect (default: prod)',
    },
    {
      name: 'section',
      optional: true,
      description: `One of: ${ALL_VALID_SECTIONS.join(', ')}, all (default: all, excludes egress)`,
    },
  ],
  flags: [
    { name: 'h', boolean: true, description: 'Show this help' },
    { name: 'v', boolean: true, description: 'Show version' },
  ],
  examples: [
    { command: 'vibecarbon diagnose e3', description: 'full dump (excludes heavy egress probe)' },
    { command: 'vibecarbon diagnose e3 network', description: 'CoreDNS + CCM + DNS probe' },
    {
      command: 'vibecarbon diagnose e3 tls',
      description: 'why a certificate is pending: cert-manager objects + controller log',
    },
    {
      command: 'vibecarbon diagnose e3 egress',
      description: 'netshoot DNS + MTU + route battery',
    },
    { command: 'vibecarbon diagnose e3 flux', description: 'just Flux state' },
  ],
};

/**
 * Run a command, returning { ok, stdout, stderr }. Never throws —
 * failures get captured into stderr/exitCode so a single broken command
 * doesn't break the whole report.
 *
 * Except a Ctrl-C. It reaches the child too (one process group) and stops
 * it, but this process's own SIGINT handler runs only when the event loop
 * turns, which a run of synchronous reads never lets it do: diagnose went on
 * to the next read as if nothing happened. A child stopped by SIGINT ends
 * the run here with 130, as runCommandAsync does, once what the run made
 * in the cluster is gone (onInterrupt), and the report file already holds
 * what was collected (Report writes as it goes).
 *
 * `timedOut`: the child was stopped at `timeoutMs`, so it never answered.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ timeoutMs?: number }} [options]
 * @returns {{ ok: boolean, stdout: string, stderr: string, timedOut: boolean }}
 */
function safeRun(cmd, args, env, { timeoutMs = 60_000 } = {}) {
  try {
    const out = execFileSync(cmd, args, {
      env,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    return { ok: true, stdout: out, stderr: '', timedOut: false };
  } catch (err) {
    if (err?.signal === 'SIGINT' || err?.status === 130) interrupted();
    return {
      ok: false,
      stdout: err?.stdout?.toString() ?? '',
      stderr: err?.stderr?.toString() ?? err?.message ?? String(err),
      timedOut: err?.code === 'ETIMEDOUT',
    };
  }
}

/**
 * What a Ctrl-C undoes before the run ends: each entry removes something
 * this run made in a cluster (the egress section's pod). Synchronous, and
 * bounded: the operator asked to stop.
 *
 * @type {Array<() => void>}
 */
const onInterrupt = [];

/** A Ctrl-C stopped a read: undo what the run made, then end with 130. */
function interrupted() {
  for (const undo of onInterrupt.splice(0).reverse()) {
    try {
      undo();
    } catch {
      // Each undo says for itself what it could not do.
    }
  }
  process.exit(130);
}

/** A command line to paste: each word quoted only where the shell needs it. */
function commandLine(argv) {
  return argv.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : shEscape(word))).join(' ');
}

/**
 * The report, printed as it is collected and, given a file, written to it
 * line by line: a run stopped part way (a Ctrl-C, a crash) keeps what it had
 * collected, where a write at the end kept nothing (review of #642).
 */
class Report {
  /** @param {string|null} [file] */
  constructor(file = null) {
    this.lines = [];
    this.file = file;
  }
  add(text) {
    if (this.file) appendFileSync(this.file, this.lines.length > 0 ? `\n${text}` : text);
    this.lines.push(text);
  }
  section(title) {
    const banner = `\n${'='.repeat(72)}\n  ${title}\n${'='.repeat(72)}\n`;
    this.add(banner);
    console.log(banner);
  }
  subsection(title) {
    const banner = `\n--- ${title} ---`;
    this.add(banner);
    console.log(banner);
  }
  command(label, cmd, args) {
    this.add(`\n# $ ${cmd} ${args.join(' ')}  (${label})`);
    console.log(c.dim(`# $ ${cmd} ${args.join(' ')}`));
  }
  output(text) {
    if (!text) return;
    this.add(text.trimEnd());
    process.stdout.write(text);
    if (!text.endsWith('\n')) process.stdout.write('\n');
  }
  warn(text) {
    const line = `${c.warning('!')} ${text}`;
    this.add(`! ${text}`);
    console.log(line);
  }
}

/**
 * Run a command, push it to the report with a label, and dump output.
 */
function probe(report, label, cmd, args, env) {
  report.command(label, cmd, args);
  const r = safeRun(cmd, args, env);
  if (r.ok) {
    report.output(r.stdout);
  } else {
    report.output(r.stdout);
    report.warn(`${cmd} ${args.join(' ')} failed: ${r.stderr.split('\n')[0]}`);
  }
}

/** probe() for one kubectl read through the operator's kubeconfig. */
function kube(report, label, kubeconfig, args, env) {
  probe(report, label, 'kubectl', ['--kubeconfig', kubeconfig, ...args], env);
}

/**
 * Raw ssh argv for one shell command on a k8s host, pinned to the
 * environment's own known_hosts (buildHostKeyOpts) as the compose branch's
 * sshRun pins, never the operator's ~/.ssh/known_hosts.
 */
function k8sHostSshArgs(sshKey, ip, cmd) {
  return ['-i', sshKey, ...buildHostKeyOpts(sshKey), `root@${ip}`, cmd];
}

/**
 * Remote analogue of probe(): run an argv over SSH via sshRun and capture its
 * output into the report. sshRun throws on a non-zero remote exit (attaching
 * .stdout/.stderr), so a failed probe still records whatever the command
 * printed plus a one-line warning — the same "partial output beats nothing"
 * contract as probe(). Never throws.
 *
 * @param {Report} report
 * @param {string} label
 * @param {string} ip
 * @param {string} sshKeyPath
 * @param {string[]} argv - remote command argv (sshRun argv-escapes each token)
 * @param {object} [options] - sshRun options (env for host-key pinning, timeout)
 */
async function probeRemote(report, label, ip, sshKeyPath, argv, options = {}) {
  report.command(label, 'ssh', [ip, ...argv]);
  try {
    const out = await sshRun(ip, sshKeyPath, argv, options);
    report.output(typeof out === 'string' ? out : '');
  } catch (err) {
    if (err?.stdout) report.output(String(err.stdout));
    const detail = String(err?.stderr || err?.message || err)
      .split('\n')
      .find((l) => l.trim());
    report.warn(`${argv.join(' ')} failed: ${detail ?? 'unknown error'}`);
  }
}

function diagnoseHcloud(report, env) {
  report.section('HCLOUD RESOURCES');
  for (const kind of [
    'server',
    'network',
    'firewall',
    'floating-ip',
    'placement-group',
    'ssh-key',
  ]) {
    probe(report, kind, 'hcloud', [kind, 'list'], env);
  }
}

function diagnoseNodes(report, env, kubeconfig, sshKey, controlplaneIp) {
  report.section('NODES');
  kube(report, 'nodes wide', kubeconfig, ['get', 'nodes', '-o', 'wide'], env);
  kube(report, 'node describe', kubeconfig, ['describe', 'nodes'], env);
  if (existsSync(sshKey) && controlplaneIp) {
    const sshArgs = (cmd) => k8sHostSshArgs(sshKey, controlplaneIp, cmd);
    probe(report, 'k3s service status', 'ssh', sshArgs('systemctl status k3s --no-pager'), env);
    probe(
      report,
      'k3s journal (last 50)',
      'ssh',
      sshArgs('journalctl -u k3s --no-pager -n 50'),
      env,
    );
    probe(
      report,
      'containerd containers',
      'ssh',
      sshArgs('k3s ctr containers ls 2>&1 | head -20'),
      env,
    );
    probe(report, 'host addresses', 'ssh', sshArgs('ip addr show'), env);
    probe(report, 'host dmesg (tail)', 'ssh', sshArgs('dmesg | tail -30'), env);
  } else {
    report.warn(
      `ssh skipped: sshKey=${sshKey} (${existsSync(sshKey) ? 'found' : 'MISSING'}) controlplaneIp=${controlplaneIp ?? '(none)'}`,
    );
  }
}

function diagnosePods(report, env, kubeconfig) {
  report.section('PODS');
  kube(report, 'pods all-ns wide', kubeconfig, ['get', 'pods', '-A', '-o', 'wide'], env);
  kube(
    report,
    'non-running pods',
    kubeconfig,
    ['get', 'pods', '-A', '--field-selector=status.phase!=Running,status.phase!=Succeeded'],
    env,
  );
  // Describe pods in non-running state
  const listResult = safeRun(
    'kubectl',
    [
      '--kubeconfig',
      kubeconfig,
      'get',
      'pods',
      '-A',
      '--field-selector=status.phase!=Running,status.phase!=Succeeded',
      '-o',
      'jsonpath={range .items[*]}{.metadata.namespace} {.metadata.name}{"\\n"}{end}',
    ],
    env,
  );
  if (listResult.ok) {
    const pairs = listResult.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(' '));
    for (const [ns, name] of pairs) {
      if (!ns || !name) continue;
      report.subsection(`${ns}/${name}`);
      kube(report, 'describe', kubeconfig, ['-n', ns, 'describe', `pod/${name}`], env);
      kube(report, 'logs (current)', kubeconfig, ['-n', ns, 'logs', name, '--tail=40'], env);
      kube(
        report,
        'logs (previous)',
        kubeconfig,
        ['-n', ns, 'logs', name, '--previous', '--tail=40'],
        env,
      );
    }
  }
}

/**
 * The bounds of the tls section's reads: a deploy's worth of controller log
 * (the window and a line cap), and kubectl's request timeout on each read so
 * a slow API costs seconds, not the probe's whole minute.
 */
export const DIAGNOSE_LOG_BOUNDS = Object.freeze({
  sinceMinutes: 120,
  tailLines: 300,
  requestTimeoutSec: 20,
});

/**
 * cert-manager state: why a certificate is pending. When an Order fails,
 * Let's Encrypt's reason is on its Challenge (the Reason column of `-o wide`)
 * and in the controller log, never on the Order itself
 * (src/lib/deploy/k8s/acme-challenges.js). Every namespace, so a Certificate
 * elsewhere racing ours for the same name shows too. Both reads are bounded.
 */
export function diagnoseTls(report, env, kubeconfig) {
  report.section('TLS (cert-manager)');
  kube(
    report,
    'certificates, requests, orders, challenges (all namespaces)',
    kubeconfig,
    [
      'get',
      'certificate,certificaterequest,order,challenge',
      '--all-namespaces',
      '-o',
      'wide',
      `--request-timeout=${DIAGNOSE_LOG_BOUNDS.requestTimeoutSec}s`,
    ],
    env,
  );
  kube(
    report,
    `cert-manager controller log (last ${DIAGNOSE_LOG_BOUNDS.sinceMinutes} min, at most ${DIAGNOSE_LOG_BOUNDS.tailLines} lines)`,
    kubeconfig,
    certManagerLogArgv(DIAGNOSE_LOG_BOUNDS),
    env,
  );
}

function diagnoseNetwork(report, env, kubeconfig, Provider) {
  report.section('NETWORK');
  kube(
    report,
    'CoreDNS configmap',
    kubeconfig,
    ['-n', 'kube-system', 'get', 'cm', 'coredns', '-o', 'yaml'],
    env,
  );
  kube(
    report,
    'kube-system pods',
    kubeconfig,
    ['-n', 'kube-system', 'get', 'pods', '-o', 'wide'],
    env,
  );
  // Hetzner keeps its historical "hcloud-" labels byte-identical; any other
  // provider gets a `${Provider.NAME} ...` label instead of the Hetzner-only
  // literal (previously hardcoded here regardless of provider — mislabeled
  // these CCM/CSI log sections as "hcloud-*" even on DO).
  const ccmLabel = Provider.NAME === 'Hetzner Cloud' ? 'hcloud-CCM' : `${Provider.NAME} CCM`;
  const csiControllerLabel =
    Provider.NAME === 'Hetzner Cloud' ? 'hcloud-CSI controller' : `${Provider.NAME} CSI controller`;
  // An empty selector names no workload (Linode runs no CCM), and
  // `kubectl get pods -l ''` would list every kube-system pod under its
  // heading, so that section is left out.
  for (const labelSel of [
    { name: 'CoreDNS', sel: 'k8s-app=kube-dns' },
    { name: 'Flannel', sel: 'app=flannel' },
    { name: 'kube-proxy', sel: 'k8s-app=kube-proxy' },
    { name: ccmLabel, sel: Provider.K8S_ASSETS.ccmSelector },
    { name: csiControllerLabel, sel: Provider.K8S_ASSETS.csiControllerSelector },
  ].filter((entry) => entry.sel)) {
    report.subsection(`${labelSel.name} logs`);
    const list = safeRun(
      'kubectl',
      [
        '--kubeconfig',
        kubeconfig,
        '-n',
        'kube-system',
        'get',
        'pods',
        '-l',
        labelSel.sel,
        '-o',
        'jsonpath={.items[*].metadata.name}',
      ],
      env,
    );
    if (list.ok && list.stdout.trim()) {
      for (const pod of list.stdout.trim().split(/\s+/)) {
        kube(report, pod, kubeconfig, ['-n', 'kube-system', 'logs', pod, '--tail=30'], env);
      }
    } else {
      report.warn(`No pods found matching ${labelSel.sel}`);
    }
  }
  // In-cluster DNS + egress probe
  report.subsection('busybox in-cluster probe (nslookup + wget)');
  const probeName = `vc-diag-${Math.random().toString(36).slice(2, 8)}`;
  kube(
    report,
    'pod probe',
    kubeconfig,
    [
      '-n',
      'kube-system',
      'run',
      probeName,
      `--image=${DIAG_BUSYBOX_IMAGE}`,
      '--restart=Never',
      '--rm',
      '--attach',
      // 45s: safeRun hard-kills every probe at 60s; keep kubectl's own budget
      // inside it so a slow pod start reports as a kubectl timeout, not a kill.
      '--timeout=45s',
      '--command',
      '--',
      'sh',
      '-c',
      'echo "--- /etc/resolv.conf ---"; cat /etc/resolv.conf; echo; echo "--- nslookup github.com (cluster DNS) ---"; nslookup github.com 2>&1 | head -10; echo; echo "--- nslookup github.com @1.1.1.1 ---"; nslookup github.com 1.1.1.1 2>&1 | head -10; echo; echo "--- wget https://github.com (5s) ---"; wget -qO- --timeout=5 https://github.com 2>&1 | head -3 || echo wget-failed',
    ],
    env,
  );
}

/**
 * Deep DNS + pod-network egress battery. Runs a netshoot pod with sleep,
 * execs a multi-layered probe script, then deletes the pod. Distinguishes
 * between "DNS broken", "pod-network broken", "MTU mismatch", and "external
 * egress broken" — the four classes of bug that masquerade as the same
 * "i/o timeout to github.com" symptom that bit us 2026-04-24.
 *
 * Heavy enough (~30s netshoot pull, ~60s battery) that it's excluded from
 * `diagnose all`. Run explicitly when network is suspect:
 *   vibecarbon diagnose <env> egress
 */
function diagnoseEgress(report, env, kubeconfig, sshKey, controlplaneIp, Provider) {
  report.section('EGRESS (DNS + pod-network battery)');

  // CCM env vars. For a provider whose CCM can discover network identity from
  // an injected env var (Hetzner's HCLOUD_NETWORK: if empty the
  // route-controller is silently disabled, see hcloud-cloud-controller-manager
  // #115/#630), the subsection label names that var so its presence is easy
  // to eyeball in the dump. vibecarbon's Hetzner CCM runs without it (the
  // manifest without networks support, and kube-system/hcloud holds the token
  // alone; carbon/k8s/base/traefik/network-policy.yaml says why), so absent is
  // the expected answer there. A provider with
  // no such var (networkEnvVar === '' — e.g. DO, which discovers VPC
  // membership from droplet metadata instead) gets a generic label; the probe
  // runs either way, since dumping ALL of the CCM container's env vars is
  // useful regardless of provider. A provider with no CCM (Linode:
  // ccmDeployment === '') has nothing to dump, so the section is left out.
  if (Provider.K8S_ASSETS.ccmDeployment) {
    report.subsection(
      Provider.K8S_ASSETS.networkEnvVar
        ? `CCM env vars (${Provider.K8S_ASSETS.networkEnvVar} present?)`
        : 'CCM env vars',
    );
    kube(
      report,
      'CCM deploy env',
      kubeconfig,
      [
        '-n',
        'kube-system',
        'get',
        'deploy',
        Provider.K8S_ASSETS.ccmDeployment,
        '-o',
        'jsonpath={range .spec.template.spec.containers[*].env[*]}{.name}\t{.value}\t{.valueFrom.secretKeyRef.name}/{.valueFrom.secretKeyRef.key}{"\\n"}{end}',
      ],
      env,
    );
  }

  // CoreDNS Corefile — forwarders are the upstream resolver pod-DNS depends on.
  report.subsection('CoreDNS Corefile');
  kube(
    report,
    'coredns Corefile',
    kubeconfig,
    ['-n', 'kube-system', 'get', 'cm', 'coredns', '-o', 'jsonpath={.data.Corefile}'],
    env,
  );

  // Node-level state: routes, addresses, links, resolv.conf. If the host
  // can't egress, no pod can either.
  if (existsSync(sshKey) && controlplaneIp) {
    report.subsection('node-level routes / addresses / links / resolv.conf');
    const sshArgs = (cmd) => k8sHostSshArgs(sshKey, controlplaneIp, cmd);
    probe(report, 'host routes', 'ssh', sshArgs('ip route'), env);
    probe(report, 'host addresses', 'ssh', sshArgs('ip addr'), env);
    probe(report, 'host links', 'ssh', sshArgs('ip link'), env);
    probe(report, 'host /etc/resolv.conf', 'ssh', sshArgs('cat /etc/resolv.conf'), env);
  } else {
    report.warn(
      `host node probes skipped: sshKey=${existsSync(sshKey) ? 'found' : 'MISSING'} controlplaneIp=${controlplaneIp ?? '(none)'}`,
    );
  }

  // Pod-level battery — the part that actually distinguishes failure modes.
  // Each line is labeled so a failed step localizes the layer:
  //   A fails  → cluster DNS (CoreDNS) broken
  //   B fails  → external DNS reachability (node→1.1.1.1) broken
  //   C fails  → public-IP egress broken (CNI masquerade / default route)
  //   D fails  → github.com unreachable by IP (egress to that AS broken)
  //   E fails  → DNS-driven egress broken specifically (combo of A or B)
  //   I fails  → MTU clamp not applied (vxlan-on-Hetzner=1450); fragments dropped
  //
  // We can't use `kubectl run --rm --attach` with a one-shot script — it
  // truncates stdout when the container exits quickly (validated against a
  // live cluster). Use the create+wait+exec+delete pattern: create with a
  // long sleep, wait for Ready, exec the battery (stdout is captured cleanly),
  // delete in finally-ish fashion (probe() never throws so cleanup always runs).
  report.subsection('netshoot pod battery (DNS + curl + MTU)');
  const podName = `vc-egress-${Math.random().toString(36).slice(2, 8)}`;
  const battery = [
    'set +e',
    'echo "## /etc/resolv.conf"; cat /etc/resolv.conf; echo',
    'echo "## A. dig @cluster-DNS (10.96.0.10) github.com"; dig +time=3 +tries=1 @10.96.0.10 github.com +short; echo "exit=$?"; echo',
    'echo "## B. dig @1.1.1.1 github.com"; dig +time=3 +tries=1 @1.1.1.1 github.com +short; echo "exit=$?"; echo',
    'echo "## C. curl https://1.1.1.1 (public IP)"; curl -m5 -sI https://1.1.1.1 -o /dev/null -w "http=%{http_code} t=%{time_total}s\\n" || echo FAIL_PUBLIC; echo',
    'echo "## D. curl github.com via direct IP (bypass DNS)"; curl -m5 -skI --resolve github.com:443:140.82.121.4 https://github.com/ -o /dev/null -w "http=%{http_code} t=%{time_total}s\\n" || echo FAIL_GITHUB_IP; echo',
    'echo "## E. curl https://github.com (DNS-driven)"; curl -m5 -sI https://github.com -o /dev/null -w "http=%{http_code} t=%{time_total}s\\n" || echo FAIL_GITHUB_DNS; echo',
    'echo "## F. curl https://raw.githubusercontent.com (Flux source target)"; curl -m5 -sI https://raw.githubusercontent.com -o /dev/null -w "http=%{http_code} t=%{time_total}s\\n" || echo FAIL_RAWGH; echo',
    'echo "## G. ip route"; ip route; echo',
    'echo "## H. ip -br link (MTU on each iface)"; ip -br link; echo',
    'echo "## I. ping -M do -s 1372 1.1.1.1 (vxlan-MTU 1400 OK)"; ping -M do -s 1372 -c1 -W2 1.1.1.1 2>&1 | tail -2; echo',
    'echo "## J. ping -M do -s 1444 1.1.1.1 (full-MTU 1472; expect FAIL on Hetzner private)"; ping -M do -s 1444 -c1 -W2 1.1.1.1 2>&1 | tail -2; echo',
  ].join('; ');
  // A Ctrl-C in the create, the wait or the battery removes the pod before
  // the run ends (review of #642): `sleep 300` with --restart=Never would
  // otherwise stay in the default namespace as a Completed pod.
  const removeOnInterrupt = () => removeEgressPod(report, env, kubeconfig, podName);
  onInterrupt.push(removeOnInterrupt);
  kube(
    report,
    'create pod',
    kubeconfig,
    [
      '-n',
      'default',
      'run',
      podName,
      `--image=${DIAG_NETSHOOT_IMAGE}`,
      '--restart=Never',
      '--command',
      '--',
      'sleep',
      '300',
    ],
    env,
  );
  kube(
    report,
    'wait pod ready',
    kubeconfig,
    [
      '-n',
      'default',
      'wait',
      `pod/${podName}`,
      '--for=condition=Ready',
      // 50s: safeRun hard-kills at 60s, so the declared 180s never functioned;
      // keep kubectl's budget inside the kill so the wait error is legible.
      '--timeout=50s',
    ],
    env,
  );
  kube(
    report,
    'exec battery',
    kubeconfig,
    ['-n', 'default', 'exec', podName, '--', 'sh', '-c', battery],
    env,
  );
  onInterrupt.splice(onInterrupt.indexOf(removeOnInterrupt), 1);
  kube(
    report,
    'cleanup pod',
    kubeconfig,
    ['-n', 'default', 'delete', 'pod', podName, '--wait=false', '--grace-period=1'],
    env,
  );
}

/** How long a Ctrl-C waits for the egress pod's delete before it says how to finish it. */
const EGRESS_CLEANUP_SEC = 5;

/**
 * Delete the egress section's pod on the way out of a Ctrl-C, within
 * EGRESS_CLEANUP_SEC. When that fails or runs out of time, say the command
 * that removes it, last on its own line.
 */
function removeEgressPod(report, env, kubeconfig, podName) {
  const remove = ['kubectl', '--kubeconfig', kubeconfig, '-n', 'default', 'delete', 'pod', podName];
  try {
    execFileSync(
      remove[0],
      [
        ...remove.slice(1),
        '--ignore-not-found',
        '--wait=false',
        '--grace-period=1',
        `--request-timeout=${EGRESS_CLEANUP_SEC}s`,
      ],
      {
        env,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: (EGRESS_CLEANUP_SEC + 2) * 1000,
      },
    );
    report.warn(`stopped: removed the egress pod ${podName} first`);
  } catch (err) {
    const why =
      err?.code === 'ETIMEDOUT'
        ? `no answer within ${EGRESS_CLEANUP_SEC}s`
        : String(err?.stderr ?? err?.message ?? err)
            .trim()
            .split('\n')
            .pop()
            ?.trim();
    report.warn(
      `stopped, but the egress pod ${podName} may still be in the cluster (${why}). ` +
        `remove it with:\n${commandLine(remove)}`,
    );
  }
}

function diagnoseFlux(report, env, kubeconfig) {
  report.section('FLUX');
  kube(
    report,
    'flux resources',
    kubeconfig,
    ['-n', 'flux-system', 'get', 'gitrepository,kustomization,helmrelease'],
    env,
  );
  kube(
    report,
    'flux events',
    kubeconfig,
    ['-n', 'flux-system', 'get', 'events', '--sort-by=.lastTimestamp'],
    env,
  );
  for (const controller of [
    'source-controller',
    'kustomize-controller',
    'helm-controller',
    'notification-controller',
  ]) {
    report.subsection(`${controller} logs`);
    kube(
      report,
      controller,
      kubeconfig,
      ['-n', 'flux-system', 'logs', `deployment/${controller}`, '--tail=40'],
      env,
    );
  }
  // Describe the GitRepository — this is where stale-URL / auth errors appear
  kube(
    report,
    'GitRepository describe',
    kubeconfig,
    ['-n', 'flux-system', 'describe', 'gitrepository'],
    env,
  );
}

/**
 * Compose / compose-ha state dump over SSH. A single-VPS Docker Compose box has
 * no nodes/pods/Flux/CoreDNS to inspect, so this gathers the compose-relevant
 * signals instead: container states + health, recent per-service logs,
 * Traefik/ACME cert state, and host disk pressure (the single most common
 * single-VPS outage — an unbounded log or volume filling the root disk).
 *
 * All remote work goes through sshRun (argv form, per-env host-key pinning) —
 * never a local shell. compose-ha records two servers; we dump every server in
 * the env so a degraded standby is visible too. Exported so run() and the
 * dispatch test can reach it.
 *
 * @param {{report: Report, envName: string, envConfig: object, projectName: string, sshKeyPath?: string}} ctx
 */
export async function diagnoseCompose(ctx) {
  const { report, envName, envConfig, projectName } = ctx;
  report.section('COMPOSE STATE');

  const sshKeyPath = ctx.sshKeyPath ?? sshKeyPathFor(envName);
  if (!existsSync(sshKeyPath)) {
    report.warn(
      `Skipping compose sections: SSH key not found at ${sshKeyPath}. Run a deploy first.`,
    );
    return;
  }
  const servers = Array.isArray(envConfig?.servers) ? envConfig.servers : [];
  if (servers.length === 0) {
    report.warn(`No servers recorded for environment '${envName}'. Run a deploy first.`);
    return;
  }

  // The compose project lives at /opt/<projectName> (setupServerFiles). Every
  // compose subcommand needs to cd there; `bash -lc` matches the login-shell
  // transport status/backup use for compose so docker is on PATH. sshRun
  // argv-escapes each token, so the whole script is one argv element the remote
  // shell parses exactly once.
  const remoteDir = `/opt/${projectName}`;
  const composeSh = (script) => ['bash', '-lc', `cd ${remoteDir} && ${script}`];
  // No `env` → sshRun derives the per-env known_hosts from the key path with
  // StrictHostKeyChecking=accept-new (buildHostKeyOpts), matching the
  // status/backup compose paths. accept-new is the forgiving-but-safe choice
  // for a best-effort diagnostic: it TOFUs a fresh/recycled IP yet still
  // rejects a changed key on an established host. Shorter than sshRun's 120s
  // default so a probe against a wedged box fails fast instead of hanging the
  // whole report.
  const sshOpts = { timeout: 45_000 };

  for (const server of servers) {
    const ip = server?.ip;
    if (!ip) continue;
    const role = serverRole(envConfig, server);
    report.subsection(`server ${ip}${role ? ` (${role})` : ''}`);

    // Container states + health. `ps -a` catches exited/crashed containers a
    // plain `ps` hides — and modern compose folds the health-check result into
    // the STATUS column (e.g. "Up 2 hours (healthy)"), so this is the health
    // dump too.
    await probeRemote(
      report,
      'compose ps -a',
      ip,
      sshKeyPath,
      composeSh(`${VC_COMPOSE} ps -a`),
      sshOpts,
    );

    // Recent per-service logs. --tail bounds output; --no-color keeps the report
    // legible; --timestamps localizes when things broke.
    await probeRemote(
      report,
      'compose logs (tail 60)',
      ip,
      sshKeyPath,
      composeSh(`${VC_COMPOSE} logs --no-color --timestamps --tail=60`),
      sshOpts,
    );

    // Traefik / ACME cert state. SECURITY: never cat acme.json — it holds the
    // ACME account + certificate PRIVATE KEYS. Its presence/size/mtime tell us
    // whether certs were ever issued; the actual issue/renewal errors surface
    // in traefik's own logs (tailed longer here). The `|| echo` keeps a
    // stopped-traefik case from failing the probe outright.
    await probeRemote(
      report,
      'acme.json stat (no contents: key material)',
      ip,
      sshKeyPath,
      composeSh(
        `${VC_COMPOSE} exec -T traefik stat /letsencrypt/acme.json 2>&1 || echo "traefik/acme.json unavailable"`,
      ),
      sshOpts,
    );
    await probeRemote(
      report,
      'traefik logs (tail 80)',
      ip,
      sshKeyPath,
      composeSh(`${VC_COMPOSE} logs --no-color --timestamps --tail=80 traefik`),
      sshOpts,
    );

    // Host disk pressure — the outage this whole audit item targets. df -h for
    // the filesystem, docker system df for reclaimable image/container/volume/
    // build-cache space.
    await probeRemote(report, 'disk usage (df -h)', ip, sshKeyPath, ['df', '-h'], sshOpts);
    await probeRemote(
      report,
      'docker disk usage',
      ip,
      sshKeyPath,
      ['docker', 'system', 'df'],
      sshOpts,
    );
  }
}

/**
 * A cluster's label in the report: its stack, the side it was born as and the
 * role it holds now. Null for an environment with one cluster, whose report
 * reads as it always has.
 *
 * @param {{ stack: string, side: string|null, role: string }} cluster
 * @returns {string|null}
 */
export function clusterLabel({ stack, side, role }) {
  return side ? `${stack}: ${side} side, role ${role}` : null;
}

/**
 * The report as one cluster's sections write it: every section title and
 * warning carries the cluster's label, so the two clusters of a pair can never
 * be told apart by position alone. Everything else is the report's own.
 *
 * @param {Report} report
 * @param {string|null} label
 * @returns {Report}
 */
function labelledReport(report, label) {
  if (!label) return report;
  return Object.assign(Object.create(report), {
    section: (title) => report.section(`${title} [${label}]`),
    warn: (text) => report.warn(`${label}: ${text}`),
  });
}

/** How long diagnose gives a cluster's api server to answer before skipping its kubectl sections. */
const API_PROBE_SEC = 15;

/**
 * kubectl's words for a request that never reached an api server: no
 * connection, no TLS, no answer in time. An answer of any HTTP status (a
 * not-ready /readyz, a 401) reached it.
 */
const API_UNREACHED =
  /Unable to connect to the server|The connection to the server .* was refused|\bdial tcp\b|connection refused|i\/o timeout|no route to host|network is unreachable|no such host|TLS handshake timeout|Client\.Timeout exceeded|context deadline exceeded/;

/**
 * Could the probe not reach the api server at all? Only then are a
 * cluster's kubectl sections skipped (review of #642): a server that answers,
 * even "not ready", is a broken cluster, which is what diagnose is for.
 *
 * @param {{ ok: boolean, stderr: string, timedOut: boolean }} probe - safeRun's
 * @returns {boolean}
 */
function apiUnreached(probe) {
  if (probe.ok) return false;
  if (probe.timedOut) return true;
  if (/Error from server/.test(probe.stderr)) return false;
  return API_UNREACHED.test(probe.stderr);
}

/**
 * Kubernetes state dump. Pulled into its own function so run() can dispatch
 * between this and diagnoseCompose on the env's deploy mode. Exported for
 * symmetry with diagnoseCompose (the dispatch test injects a stub in its
 * place).
 *
 * `clusters` is every cluster of the environment (a k8s-ha pair has two),
 * each with its kubeconfig, master and label: the kubectl sections run once
 * per cluster, the same ones on each, every one labelled. The provider
 * sections (hcloud) are the account's and run once. Without `clusters`, the
 * one cluster `kubeconfig` and `controlplaneIp` name.
 *
 * @param {{report: Report, cmdEnv: object, kubeconfig?: string, sshKey: string, controlplaneIp?: string|null, clusters?: Array<{label: string|null, kubeconfig: string, controlplaneIp: string|null}>, Provider: object, providerId: string, sectionsToRun: string[]}} ctx
 */
export async function diagnoseK8s(ctx) {
  const { report, cmdEnv, sshKey, Provider, providerId, sectionsToRun } = ctx;
  const clusters = ctx.clusters ?? [
    { label: null, kubeconfig: ctx.kubeconfig, controlplaneIp: ctx.controlplaneIp },
  ];

  // hcloud section is Hetzner-only (R9 gate). requestedHcloud tracks the
  // user's ask so an explicit `diagnose <env> hcloud` on another provider
  // gets a one-line skip note instead of silently doing nothing.
  const requestedHcloud = sectionsToRun.includes('hcloud');
  const includesHcloud = requestedHcloud && providerId === 'hetzner';
  const needsKubectl = sectionsToRun.some((s) =>
    ['nodes', 'pods', 'tls', 'network', 'flux', 'egress'].includes(s),
  );

  if (requestedHcloud && !includesHcloud) report.warn(hcloudGateSkipNote(providerId));
  if (includesHcloud) diagnoseHcloud(report, cmdEnv);
  if (!needsKubectl) return;
  for (const { label, kubeconfig, controlplaneIp } of clusters) {
    const out = labelledReport(report, label);
    if (!existsSync(kubeconfig)) {
      out.warn(
        `Skipping kubectl-based sections: kubeconfig not found at ${kubeconfig}. Run a deploy first.`,
      );
      continue;
    }
    // One bounded read first: a cluster no request reaches would make each
    // of its reads wait out its own timeout, a minute apiece (review of #642).
    const probe = safeRun(
      'kubectl',
      [
        '--kubeconfig',
        kubeconfig,
        'get',
        '--raw',
        '/readyz',
        `--request-timeout=${API_PROBE_SEC}s`,
      ],
      cmdEnv,
      { timeoutMs: (API_PROBE_SEC + 5) * 1000 },
    );
    if (apiUnreached(probe)) {
      const why = probe.timedOut
        ? `no answer within ${API_PROBE_SEC}s`
        : probe.stderr.trim().split('\n').pop()?.trim();
      out.warn(
        `Skipping kubectl-based sections: its api server could not be reached (${why}). ` +
          `to reach it by hand once it answers:\n${commandLine(['kubectl', '--kubeconfig', kubeconfig, 'get', 'nodes'])}`,
      );
      continue;
    }
    if (sectionsToRun.includes('nodes'))
      diagnoseNodes(out, cmdEnv, kubeconfig, sshKey, controlplaneIp);
    if (sectionsToRun.includes('pods')) diagnosePods(out, cmdEnv, kubeconfig);
    if (sectionsToRun.includes('tls')) diagnoseTls(out, cmdEnv, kubeconfig);
    if (sectionsToRun.includes('network')) diagnoseNetwork(out, cmdEnv, kubeconfig, Provider);
    if (sectionsToRun.includes('egress'))
      diagnoseEgress(out, cmdEnv, kubeconfig, sshKey, controlplaneIp, Provider);
    if (sectionsToRun.includes('flux')) diagnoseFlux(out, cmdEnv, kubeconfig);
  }
}

/**
 * Resolve the env's tier, defaulting to the historical k8s path for a legacy
 * env that never persisted a deployMode (resolveTier throws on unknown). Never
 * throws — an un-resolvable env falls back to 'k8s' so behavior only ever
 * gets MORE capable, never breaks an existing k8s diagnose.
 */
function tierOf(envConfig) {
  try {
    return resolveTier(envConfig ?? {});
  } catch {
    return 'k8s';
  }
}

/**
 * Route to the compose or k8s collector based on the env's deploy mode.
 * Collectors are injected (defaulting to the real ones) so a unit test can
 * assert the dispatch without any real SSH or kubectl. Returns the branch
 * taken ('compose' | 'k8s').
 *
 * @param {{envConfig: object}} ctx
 * @param {{collectCompose?: (ctx: any) => Promise<void>, collectK8s?: (ctx: any) => Promise<void>}} [deps]
 * @returns {Promise<'compose'|'k8s'>}
 */
export async function dispatchDiagnose(ctx, deps = {}) {
  const { collectCompose = diagnoseCompose, collectK8s = diagnoseK8s } = deps;
  if (isComposeTier(tierOf(ctx.envConfig))) {
    await collectCompose(ctx);
    return 'compose';
  }
  await collectK8s(ctx);
  return 'k8s';
}

/**
 * The control plane to probe: the role primary's master. Roles flip at a
 * failover while server names never do, so a name match diagnoses the retired
 * cluster. Ambiguous roles skip the host probes with the reason on stderr
 * (a diagnostic must still run on a broken config).
 *
 * @param {object|undefined} envCfg
 * @param {string} envName
 * @returns {string|null}
 */
export function controlplaneIpOf(envCfg, envName) {
  try {
    return resolvePrimary(envCfg, { env: envName })?.ip || null;
  } catch (err) {
    if (!(err instanceof AmbiguousPrimaryError)) throw err;
    console.error(`host probes skipped: ${err.message}`);
    return null;
  }
}

function readControlplaneIp(envName) {
  return controlplaneIpOf(loadProjectConfig()?.environments?.[envName], envName);
}

export async function run(args) {
  const { positional, handled } = parseFlagsOrExit(args, SPEC);
  if (handled) return;

  // Project guard runs first so an accidental `vibecarbon diagnose` from
  // a parent directory emits the canonical message instead of stumbling
  // through kubectl probes against a missing kubeconfig.
  assertInProjectDir();

  const envName = /** @type {string|undefined} */ (positional.env) ?? 'prod';
  const requested = /** @type {string|undefined} */ (positional.section) ?? 'all';
  if (!ALL_VALID_SECTIONS.includes(requested) && requested !== 'all') {
    console.error(
      c.error(`Unknown section "${requested}". Valid: ${ALL_VALID_SECTIONS.join(', ')}, all.`),
    );
    process.exit(1);
  }
  const sectionsToRun = requested === 'all' ? SECTIONS : [requested];

  const cwd = process.cwd();
  const envConfig = loadProjectConfig()?.environments?.[envName];
  const sshKey = sshKeyPathFor(envName, cwd);
  const controlplaneIp = readControlplaneIp(envName);
  // Every cluster of the env, the serving one first: a k8s-ha pair has two,
  // and no kubeconfig-<env>. The standby's master is the role standby's.
  const clusters = clusterKubeconfigs(cwd, envName, envConfig).map((cluster) => ({
    label: clusterLabel(cluster),
    kubeconfig: cluster.path,
    controlplaneIp:
      cluster.role === 'primary'
        ? controlplaneIp
        : (resolvePair(envConfig, { env: envName })?.standby?.ip ?? null),
  }));

  // Resolved once per flow — see providerFor() in lib/providers/index.js.
  const Provider = providerFor(envConfig);
  const providerToken = resolveProviderToken(providerIdFor(envConfig)) ?? null;
  const env = { ...process.env };
  // Provider-owned env bag — see BaseProvider.buildIacEnv (the census bans
  // hand-writing the CLI_TOKEN_ENV env assignment outside base.js).
  if (providerToken) Object.assign(env, Provider.buildIacEnv(providerToken));

  // Auto-detect operator IP and ensure firewall lets us in. Diagnose runs
  // many kubectl + ssh probes; if the firewall blocks our IP every probe
  // hangs to its timeout. Refresh lastUsedAt and apply on first miss.
  const projectConfig = loadProjectConfig();
  await ensureOperatorIpAccessWarn({
    projectConfig,
    environment: envName,
    apiToken: providerToken,
  });

  // Dispatch by deploy mode. Compose tiers have no kubeconfig/master/Flux, so
  // they route to the SSH-based compose collector; k8s tiers keep the existing
  // kubectl path. A legacy env with no deployMode falls back to k8s (tierOf).
  const tier = tierOf(envConfig);
  const isCompose = isComposeTier(tier);
  const providerId = providerIdFor(envConfig);
  const projectName = projectConfig?.projectName || 'project';
  const serverIps = (Array.isArray(envConfig?.servers) ? envConfig.servers : [])
    .map((s) => s?.ip)
    .filter(Boolean);

  // Written as it is collected, so stopping early keeps what it has.
  const diagDir = vibecarbonHome();
  if (!existsSync(diagDir)) mkdirSync(diagDir, { recursive: true });
  const ts = new Date().toISOString();
  const outFile = join(diagDir, `diag-${envName}-${ts.replace(/[:.]/g, '-')}.txt`);
  const report = new Report(outFile);

  // Header so the saved report is self-describing. Tier-aware: compose reports
  // its server IPs + compose SSH key; k8s reports kubeconfig + control-plane IP.
  const header = [
    '# vibecarbon diagnose',
    `# env:        ${envName}`,
    `# tier:       ${tier}`,
    `# timestamp:  ${ts}`,
    `# cwd:        ${cwd}`,
    ...(isCompose
      ? [
          `# servers:    ${serverIps.length ? serverIps.join(', ') : '(none)'}`,
          `# sshKey:     ${sshKey} ${existsSync(sshKey) ? '(found)' : '(MISSING)'}`,
          `# project:    ${projectName}`,
        ]
      : [
          `# sections:   ${sectionsToRun.join(', ')}`,
          ...clusters.flatMap((cl) => {
            const of = cl.label ? `  [${cl.label}]` : '';
            const found = existsSync(cl.kubeconfig) ? '(found)' : '(MISSING)';
            return [
              `# kubeconfig: ${cl.kubeconfig} ${found}${of}`,
              `# masterIP:   ${cl.controlplaneIp ?? '(unknown)'}${of}`,
            ];
          }),
          `# sshKey:     ${sshKey} ${existsSync(sshKey) ? '(found)' : '(MISSING)'}`,
        ]),
    `# provider:   ${providerId}${providerToken ? ' (authenticated)' : ' (NOT AUTHENTICATED)'}`,
  ].join('\n');
  console.log(header);
  report.add(header);
  console.log(
    c.dim(`saving the report as it goes, so stopping early keeps what it has: ${outFile}`),
  );

  await dispatchDiagnose({
    report,
    // compose collector fields
    envName,
    envConfig,
    projectName,
    sshKeyPath: sshKey,
    // k8s collector fields
    cmdEnv: env,
    clusters,
    sshKey,
    Provider,
    providerId,
    sectionsToRun,
  });

  console.log(`\n${c.success('✓')} Report saved: ${outFile}`);
}
