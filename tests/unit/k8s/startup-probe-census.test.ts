/**
 * Census over every probe the template and the add-ons ship.
 *
 * Kubernetes (carbon/k8s/base, services/<name>/k8s): a container with a
 * readiness or liveness probe boots behind a startup probe, so
 *  - a rollout waits for the container, not for the next slow probe tick
 *    (the kubelet runs readiness the moment startup succeeds, so startup is
 *    polled at least every 2s and nothing carries an initial delay), and
 *  - a slow boot on a busy node is waited for, not killed (BOOT_FLOOR_S).
 *
 * Compose: a failed check counts only after BOOT_FLOOR_S (start_period). The
 * add-on job fails an add-on on its first unhealthy verdict.
 *
 * Both: no probe starts an interpreter. A probe that boots Node or a shell on
 * a period spends the CPU the workload needs to answer it.
 *
 * Why: scaleway/k8s-ha, 2026-12-04. On a promoted 3 vCPU master at load 5
 * the app needed 9s and more to listen against a 5s startup budget (7 kills
 * in 8 minutes, each one another cold boot), and the autoscaler's
 * `exec node healthcheck.js` probe timed out 25 times against a server that
 * was answering.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { load as loadYaml, loadAll as loadYamlAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

/**
 * 120s: about five times the slowest app boot seen on that master (25s by
 * the kubelet's events), with room for the 2 vCPU masters the other four
 * providers default to. A startup probe stops at its first success, and a
 * process that crashes restarts at once whatever the budget, so a large one
 * only delays the restart of a boot that hangs.
 */
const BOOT_FLOOR_S = 120;

const INTERPRETERS = new Set([
  'node',
  'nodejs',
  'deno',
  'bun',
  'python',
  'python3',
  'ruby',
  'perl',
  'php',
  'sh',
  'bash',
  'ash',
  'dash',
  'zsh',
  'env',
]);
const isInterpreter = (command: unknown) => INTERPRETERS.has(basename(String(command)));

const rel = (file: string) => relative(REPO_ROOT, file);
const yamlUnder = (root: string, dir: string) =>
  sourceFiles(join(REPO_ROOT, root), { exts: ['.yaml', '.yml'] }).filter((f) =>
    f.includes(`${sep}${dir}${sep}`),
  );

// ── Kubernetes ──────────────────────────────────────────────────────────

interface Probe {
  exec?: { command?: string[] };
  initialDelaySeconds?: number;
  periodSeconds?: number;
  failureThreshold?: number;
}
interface Container {
  name: string;
  startupProbe?: Probe;
  readinessProbe?: Probe;
  livenessProbe?: Probe;
}
interface Found {
  where: string;
  kind: string;
  container: Container;
}

const PROBES = ['startupProbe', 'readinessProbe', 'livenessProbe'] as const;

/** Every object in a manifest that carries a probe, whatever kind holds it. */
function probed(node: unknown, out: Container[] = []): Container[] {
  if (Array.isArray(node)) {
    for (const item of node) probed(item, out);
  } else if (node && typeof node === 'object') {
    if (PROBES.some((p) => p in node)) out.push(node as Container);
    for (const value of Object.values(node)) probed(value, out);
  }
  return out;
}

function collect(files: string[]): Found[] {
  const found: Found[] = [];
  for (const file of files) {
    // {{TOKEN}} placeholders break a plain YAML parse; swap in a plain string.
    const text = readFileSync(file, 'utf8').replace(/\{\{[A-Z0-9_]+\}\}/g, 'x');
    for (const doc of loadYamlAll(text) as { kind?: string; metadata?: { name?: string } }[]) {
      for (const container of probed(doc)) {
        found.push({
          where: `${rel(file)} ${doc.kind}/${doc.metadata?.name} container ${container.name}`,
          kind: String(doc.kind),
          container,
        });
      }
    }
  }
  return found;
}

const ours = collect([
  ...sourceFiles(join(REPO_ROOT, 'carbon', 'k8s', 'base'), { exts: ['.yaml', '.yml'] }),
  ...yamlUnder('services', 'k8s'),
]);
// The provider manifests we ship unchanged (the Scaleway CSI driver). Their
// boot budgets are upstream's; the interpreter rule still holds for them.
const vendored = collect(
  sourceFiles(join(REPO_ROOT, 'carbon', 'cloud-init'), { exts: ['.yaml', '.yml'] }),
);

describe('k8s probe census', () => {
  it('finds the containers it is meant to police', () => {
    const names = ours.map((f) => f.container.name);
    for (const name of ['app', 'db', 'traefik', 'registry', 'carbon-autoscaler', 'n8n', 'redis']) {
      expect(names, name).toContain(name);
    }
    expect(vendored.length).toBeGreaterThan(0);
  });

  it('no probe starts an interpreter', () => {
    const offenders = [...ours, ...vendored].flatMap(({ where, container }) =>
      PROBES.filter((p) => isInterpreter(container[p]?.exec?.command?.[0] ?? '')).map(
        (p) => `${where} ${p}: ${container[p]?.exec?.command?.join(' ')}`,
      ),
    );
    expect(offenders).toEqual([]);
  });

  // A bare Pod (registry-relay) has no rollout and no liveness to hold back.
  const workloads = ours.filter(
    (f) => f.kind !== 'Pod' && (f.container.readinessProbe || f.container.livenessProbe),
  );

  for (const { where, container } of workloads) {
    describe(where, () => {
      const startup = container.startupProbe;
      const budget = (startup?.failureThreshold ?? 0) * (startup?.periodSeconds ?? 0);

      it(`has a startupProbe polled at least every 2s that waits ${BOOT_FLOOR_S}s`, () => {
        expect(startup, 'startupProbe missing').toBeDefined();
        expect(startup?.periodSeconds ?? Infinity).toBeLessThanOrEqual(2);
        expect(budget, 'failureThreshold x periodSeconds').toBeGreaterThanOrEqual(BOOT_FLOOR_S);
      });

      it('readiness and liveness have no initial delay', () => {
        expect(container.readinessProbe?.initialDelaySeconds ?? 0).toBe(0);
        expect(container.livenessProbe?.initialDelaySeconds ?? 0).toBe(0);
      });

      if (container.name === 'db') {
        it('db startup budget is 30 days and there is no liveness probe', () => {
          expect(budget).toBeGreaterThanOrEqual(2592000);
          expect(container.livenessProbe).toBeUndefined();
        });
      }
    });
  }
});

// ── Compose and Dockerfiles ─────────────────────────────────────────────

interface Healthcheck {
  test?: unknown;
  start_period?: string;
}

const composeFiles = [
  ...readdirSync(join(REPO_ROOT, 'carbon'))
    .filter((name) => /^docker-compose.*\.yml$/.test(name))
    .map((name) => join(REPO_ROOT, 'carbon', name)),
  ...yamlUnder('services', 'compose'),
];

const healthchecks = composeFiles.flatMap((file) => {
  // Compose's `!reset` and `!override` tags are not plain YAML; drop them to parse.
  const text = readFileSync(file, 'utf8').replace(/!(reset|override)\b/g, '');
  const doc = loadYaml(text) as { services?: Record<string, { healthcheck?: Healthcheck }> };
  return Object.entries(doc?.services ?? {})
    .filter(([, service]) => service?.healthcheck?.test)
    .map(([name, service]) => ({
      where: `${rel(file)} service ${name}`,
      healthcheck: service.healthcheck as Healthcheck,
    }));
});

describe('compose healthcheck census', () => {
  it('finds the healthchecks it is meant to police', () => {
    expect(healthchecks.length).toBeGreaterThanOrEqual(7);
  });

  for (const { where, healthcheck } of healthchecks) {
    describe(where, () => {
      it('runs one program directly, never a shell or an interpreter', () => {
        const test = healthcheck.test as string[];
        expect(Array.isArray(test), 'exec form (a string test runs a shell)').toBe(true);
        expect(test[0], 'CMD-SHELL starts a shell for every check').toBe('CMD');
        expect(isInterpreter(test[1]), test[1]).toBe(false);
      });

      it(`counts no failed check in the first ${BOOT_FLOOR_S}s`, () => {
        expect(healthcheck.start_period, 'start_period in whole seconds').toMatch(/^\d+s$/);
        expect(Number.parseInt(healthcheck.start_period ?? '0', 10)).toBeGreaterThanOrEqual(
          BOOT_FLOOR_S,
        );
      });
    });
  }

  it('no image we build declares a HEALTHCHECK that starts an interpreter', () => {
    const dockerfiles = [
      join(REPO_ROOT, 'carbon', 'Dockerfile'),
      ...sourceFiles([join(REPO_ROOT, 'docker'), join(REPO_ROOT, 'services')]).filter((f) =>
        basename(f).startsWith('Dockerfile'),
      ),
    ];
    expect(dockerfiles.length).toBeGreaterThanOrEqual(2);
    const offenders = dockerfiles.flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/^HEALTHCHECK\b.*$/gm)]
        .map(([line]) => line)
        .filter((line) => {
          if (/^HEALTHCHECK\s+NONE\s*$/.test(line)) return false;
          // Exec form only: `CMD ["program", ...]`. Shell form runs a shell.
          const exec = line.match(/\bCMD\s+(\[.*\])\s*$/);
          return !exec || isInterpreter(JSON.parse(exec[1])[0]);
        })
        .map((line) => `${rel(file)}: ${line}`),
    );
    expect(offenders).toEqual([]);
  });
});
