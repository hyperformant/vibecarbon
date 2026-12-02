/**
 * Preflight API health: the check that sends each provider's token before a
 * run provisions anything, and what it says for each kind of answer.
 *
 * One table of responses, read the same way for every provider. Until
 * 2026-12-02 the Hetzner check (and Cloudflare's) read a 401 as "the endpoint
 * is up" while the other four failed on it, so a run with a bad Hetzner token
 * passed this line and nothing here said why the next step could not list a
 * server.
 *
 * The checks are private to preflight.ts and each is written out, so they
 * are driven through runPreflight with the global fetch stubbed, as
 * preflight-project-clean.test.ts does. Every request of the run gets the
 * row's answer; only the API checks are read.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { testConfig } from '../../config.js';
import { runPreflight } from '../../e2e/utils/preflight.js';

/** Every provider's checks on, each with a token. */
const ARGS: Parameters<typeof runPreflight>[0] = {
  hetznerToken: 'fake-token',
  cloudflareToken: 'fake-token',
  needsDigitalOcean: true,
  digitaloceanToken: 'fake-token',
  needsLinode: true,
  linodeToken: 'fake-token',
  needsVultr: true,
  vultrToken: 'fake-token',
  needsScaleway: true,
  scalewayToken: 'fake-token',
};

/**
 * The API check of every compute provider in the registry (its service name
 * is the provider id), and Cloudflare's token check. A provider added to the
 * registry without a check fails every row here by name.
 */
const SERVICES = [...Object.keys(testConfig.e2e.providers), 'cloudflare'];

const RESPONSES: Array<{
  name: string;
  answer: number | 'throw';
  status: 'ok' | 'failed';
  detail?: string;
}> = [
  { name: 'a 200', answer: 200, status: 'ok' },
  {
    name: 'a 401',
    answer: 401,
    status: 'failed',
    detail: 'unauthorized (401) — check the API token',
  },
  // Any other 4xx: the API is up and answered the request. Not a verdict on
  // the token's scopes; the project-clean and DNS checks read real listings.
  { name: 'a 403', answer: 403, status: 'ok' },
  { name: 'a 503', answer: 503, status: 'failed', detail: 'HTTP 503' },
  {
    name: 'a network error',
    answer: 'throw',
    status: 'failed',
    detail: 'connect ETIMEDOUT 203.0.113.1:443',
  },
];

beforeEach(() => {
  // A failed fetch is tried once more after 1 s; only that wait is faked.
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(RESPONSES)('$name reads the same on every provider: $status', async (row) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (row.answer === 'throw') throw new Error('connect ETIMEDOUT 203.0.113.1:443\n    at x');
      return new Response('{}', { status: row.answer });
    }),
  );
  const pending = runPreflight(ARGS);
  await vi.advanceTimersByTimeAsync(1_000);
  const { checks } = await pending;

  const verdicts = Object.fromEntries(
    SERVICES.map((service) => {
      const check = checks.find((c) => c.service === service);
      return [service, check ? { status: check.status, detail: check.detail } : 'no such check'];
    }),
  );
  expect(verdicts).toEqual(
    Object.fromEntries(
      SERVICES.map((service) => [service, { status: row.status, detail: row.detail }]),
    ),
  );
});
