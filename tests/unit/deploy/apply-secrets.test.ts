/**
 * applySecrets (src/lib/deploy/k8s/k3s.js): how the deploy writes the app,
 * infra, Grafana and cluster autoscaler Secrets.
 *
 *   - one server-side apply under the CLI's field manager, every Secret on
 *     stdin, nothing on argv, and no other kubectl call.
 *
 * The census over every Secret write is secret-writer-census.test.ts; that a
 * real apiserver stores no last-applied annotation for it is
 * tests/integration/docker/k8s-secret-last-applied.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { argv: string[]; input?: string; env?: NodeJS.ProcessEnv };
const calls: Call[] = [];

vi.mock('../../../src/lib/command.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../src/lib/command.js');
  return {
    ...actual,
    runCommandAsync: vi.fn(async (argv: string[], opts: { input?: string; env?: never }) => {
      calls.push({ argv, input: opts?.input, env: opts?.env });
      return '';
    }),
  };
});

const { applySecrets } = await import('../../../src/lib/deploy/k8s/k3s.js');
const { SECRET_APPLY_ARGV, secretManifest } = await import(
  '../../../src/lib/deploy/k8s/secret-apply.js'
);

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

const run = () =>
  applySecrets({ env: { ...process.env, KUBECONFIG }, secrets: SECRETS, description: 'test' });

describe('applySecrets', () => {
  let logged: string[];

  beforeEach(() => {
    calls.length = 0;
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
    // No value on argv or in a line this printed, plain or as the manifest
    // carries it; stdin has the encoding alone.
    const encoded = Buffer.from(VALUE).toString('base64');
    for (const text of [...calls.map(({ argv }) => argv.join(' ')), ...logged]) {
      expect(text).not.toContain(VALUE);
      expect(text).not.toContain(encoded);
    }
    expect(apply.input).toContain(encoded);
    expect(apply.input).not.toContain(VALUE);
    expect(apply.input).not.toContain('stringData');
  });

  it('and makes no other kubectl call', async () => {
    await run();
    expect(calls).toHaveLength(1);
  });
});
