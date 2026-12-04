/**
 * Census: `.github/workflows/e2e-us-perf.yml`'s two hand-kept provider lists
 * match the registry (`tests/config.ts` `e2e.providers`), so adding a provider
 * stays one config entry (Task 8 review M-1):
 *   - the `provider:` workflow_dispatch input's `options:` (parsed with
 *     js-yaml);
 *   - the `fromJSON('[...]')` array in the matrix `strategy` expression, one
 *     YAML scalar, so a regex anchored on the single-quoted argument reads it
 *     and skips the sibling `fromJSON(format(...))`.
 * No other workflow hardcodes provider tokens (checked 2026-08-08).
 */
import { readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { testConfig } from '../../config.js';

const WORKFLOW_PATH = '.github/workflows/e2e-us-perf.yml';

function readWorkflow(): string {
  return readFileSync(WORKFLOW_PATH, 'utf8');
}

const REGISTRY_PROVIDERS = Object.keys(testConfig.e2e.providers).sort();

describe('e2e-us-perf.yml provider lists match the registry (tests/config.ts e2e.providers)', () => {
  it("the `provider` workflow_dispatch input's options list is exactly the registry's providers, plus 'all'", () => {
    const doc = loadYaml(readWorkflow()) as {
      on?: { workflow_dispatch?: { inputs?: { provider?: { options?: string[] } } } };
    };
    const options = doc.on?.workflow_dispatch?.inputs?.provider?.options;
    expect(
      options,
      'e2e-us-perf.yml: `provider` input or its `options:` list is missing',
    ).toBeDefined();
    expect([...(options ?? [])].sort()).toEqual([...REGISTRY_PROVIDERS, 'all'].sort());
  });

  it("the matrix strategy's fromJSON('[...]') literal (the `provider: all` expansion) names exactly the registry's providers", () => {
    const yaml = readWorkflow();
    // Deliberately excludes the sibling `fromJSON(format('["{0}"]', ...))`
    // call in the same expression — that one is dynamic (echoes whichever
    // single provider was dispatched) and names nothing to census.
    const match = /fromJSON\('(\[[^\]]*\])'\)/.exec(yaml);
    expect(
      match,
      "e2e-us-perf.yml: no fromJSON('[...]') literal found — did the matrix strategy expression change shape?",
    ).not.toBeNull();
    const literal = JSON.parse(match?.[1] ?? '[]') as string[];
    expect([...literal].sort()).toEqual(REGISTRY_PROVIDERS);
  });
});

/**
 * Every credential a provider DECLARES as required must actually reach the
 * runner. The registry's `requiredEnv` is what preflight demands and what the
 * operator is told to set; if the workflow forgets to map one, the leg runs
 * with a silently incomplete credential set and fails somewhere downstream
 * wearing a misleading error.
 *
 * Run 31663154544 lost the whole Linode leg this way. `LINODE_STORAGE_REGION`
 * was mapped nowhere in the workflow (Vultr's equivalent was), so bucket
 * creation went to the account's default cluster instead of its assigned one
 * and failed as `exists but is owned by another account` — a message that
 * reads like a name collision and is really a wrong endpoint. It was even
 * classified `[infra: S3 transient]` and retried, because nothing upstream
 * knew the value was missing rather than wrong.
 *
 * Asserting against `requiredEnv` rather than a hand-listed set is what makes
 * this hold for provider #6: declare a credential, and this fails until the
 * workflow carries it.
 */
describe('e2e-us-perf.yml carries every credential the registry marks required', () => {
  /** Every env key bound anywhere in the matrix job — job level or any step. */
  function matrixJobEnvKeys(): Set<string> {
    const doc = loadYaml(readWorkflow()) as {
      jobs: Record<
        string,
        { env?: Record<string, unknown>; steps: { env?: Record<string, unknown> }[] }
      >;
    };
    const job = doc.jobs.matrix;
    const keys = new Set(Object.keys(job.env ?? {}));
    for (const step of job.steps ?? []) {
      for (const k of Object.keys(step.env ?? {})) keys.add(k);
    }
    return keys;
  }

  it('maps every provider.requiredEnv var into the matrix job', () => {
    // The Linode escape: the key/secret pair was mapped but the cluster slug
    // that decides WHICH endpoint they authenticate against was not, so the
    // credentials were valid and pointed nowhere useful.
    const bound = matrixJobEnvKeys();
    const providers = testConfig.e2e.providers as unknown as Record<
      string,
      { requiredEnv: string[] }
    >;
    const missing: string[] = [];
    for (const [id, entry] of Object.entries(providers)) {
      for (const key of entry.requiredEnv ?? []) {
        if (!bound.has(key)) missing.push(`${id}: ${key}`);
      }
    }
    expect(
      missing,
      `requiredEnv vars the workflow never binds:\n  ${missing.join('\n  ')}`,
    ).toEqual([]);
  });
});
