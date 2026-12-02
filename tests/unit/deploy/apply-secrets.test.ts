/**
 * applySecrets (src/lib/deploy/k8s/k3s.js): how the deploy writes the app,
 * infra, Grafana and cluster autoscaler Secrets.
 *
 *   - one server-side apply under the CLI's field manager, every Secret on
 *     stdin, nothing on argv;
 *   - then one removal of the last-applied annotation per namespace, naming
 *     every Secret there (an earlier CLI applied them client-side, and the
 *     annotation holds the values it applied);
 *   - a failed removal warns with the command to run and goes on, and the
 *     warning never carries a value; a stopped deploy stops.
 *
 * The census over every Secret write is secret-writer-census.test.ts; that a
 * real apiserver drops the annotation and keeps the values is
 * tests/integration/docker/k8s-secret-last-applied.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { argv: string[]; input?: string; env?: NodeJS.ProcessEnv };
const calls: Call[] = [];
let failWhen: RegExp | null = null;

vi.mock('../../../src/lib/command.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../src/lib/command.js');
  return {
    ...actual,
    runCommandAsync: vi.fn(async (argv: string[], opts: { input?: string; env?: never }) => {
      calls.push({ argv, input: opts?.input, env: opts?.env });
      if (failWhen?.test(argv.slice(1).join(' '))) {
        throw Object.assign(new Error('Command failed: kubectl annotate'), {
          status: 1,
          stderr: 'error: secrets "vibecarbon-app-secrets" is forbidden\n',
        });
      }
      return '';
    }),
  };
});

const { applySecrets, secretManifest } = await import('../../../src/lib/deploy/k8s/k3s.js');
const { SECRET_APPLY_ARGV } = await import('../../../src/lib/deploy/k8s/secret-apply.js');

const KUBECONFIG = '/tmp/vctest-kubeconfig';
const VALUE = 'vctest-value-that-must-never-print-0123456789';

const SECRETS = [
  {
    namespace: 'vibecarbon',
    name: 'vibecarbon-app-secrets',
    manifest: secretManifest('vibecarbon-app-secrets', { BETTER_AUTH_SECRET: VALUE }),
  },
  {
    namespace: 'vibecarbon',
    name: 'vibecarbon-infra-secrets',
    manifest: secretManifest('vibecarbon-infra-secrets', { POSTGRES_PASSWORD: VALUE }),
  },
  {
    namespace: 'vibecarbon-observability',
    name: 'grafana-secrets',
    manifest: secretManifest(
      'grafana-secrets',
      { ADMIN_PASSWORD: VALUE },
      'vibecarbon-observability',
    ),
  },
];

const run = (signal?: AbortSignal) =>
  applySecrets({
    env: { ...process.env, KUBECONFIG },
    kubeconfig: KUBECONFIG,
    secrets: SECRETS,
    description: 'test',
    ...(signal && { signal }),
  });

describe('applySecrets', () => {
  let logged: string[];

  beforeEach(() => {
    calls.length = 0;
    failWhen = null;
    logged = [];
    const record = (chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    };
    vi.spyOn(console, 'error').mockImplementation(record);
    vi.spyOn(console, 'log').mockImplementation(record);
    vi.spyOn(process.stdout, 'write').mockImplementation(record);
    vi.spyOn(process.stderr, 'write').mockImplementation(record);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies every Secret server-side in one call, values on stdin only', async () => {
    await run();
    const [apply] = calls;
    expect(apply.argv).toEqual(['kubectl', ...SECRET_APPLY_ARGV]);
    expect(apply.argv).toContain('--server-side');
    expect(apply.input).toBe(SECRETS.map((s) => s.manifest).join('\n---\n'));
    expect(apply.env?.KUBECONFIG).toBe(KUBECONFIG);
    for (const { argv } of calls) expect(argv.join(' ')).not.toContain(VALUE);
  });

  it('then removes the last-applied annotation, one call per namespace', async () => {
    await run();
    expect(calls.slice(1).map((c) => c.argv)).toEqual([
      [
        'kubectl',
        '-n',
        'vibecarbon',
        'annotate',
        'secret',
        'vibecarbon-app-secrets',
        'vibecarbon-infra-secrets',
        'kubectl.kubernetes.io/last-applied-configuration-',
      ],
      [
        'kubectl',
        '-n',
        'vibecarbon-observability',
        'annotate',
        'secret',
        'grafana-secrets',
        'kubectl.kubernetes.io/last-applied-configuration-',
      ],
    ]);
    expect(calls).toHaveLength(3);
  });

  it('a failed removal warns with the command to run, goes on, and never prints a value', async () => {
    failWhen = /^-n vibecarbon annotate /;
    await run();
    const text = logged.join('');
    expect(text).toContain(
      "Couldn't remove kubectl's last-applied record from vibecarbon/vibecarbon-app-secrets, " +
        'vibecarbon/vibecarbon-infra-secrets, which an earlier vibecarbon left and which may ' +
        'hold earlier copies of their values; the next deploy tries again. To remove it now, ' +
        `run \`KUBECONFIG='${KUBECONFIG}' kubectl -n vibecarbon annotate secret ` +
        'vibecarbon-app-secrets vibecarbon-infra-secrets ' +
        'kubectl.kubernetes.io/last-applied-configuration-`.',
    );
    expect(text).not.toContain(VALUE);
    // The other namespace is still cleaned.
    expect(calls.at(-1)?.argv).toContain('vibecarbon-observability');
  });

  it('a stopped deploy stops at a failed removal instead of warning', async () => {
    failWhen = /annotate/;
    const stop = new AbortController();
    stop.abort();
    await expect(run(stop.signal)).rejects.toThrow(/drop the last-applied record/);
    expect(logged.join('')).not.toContain("Couldn't remove");
  });
});
