/**
 * Census: every provider token validator treats a 5xx as the PROVIDER's
 * outage, never as an invalid credential.
 *
 * Live RCA 2026-09-01 (run 33557406486, vultr compose final-destroy): the
 * Vultr API answered 502 on the preflight `GET /v2/account`, the validator
 * fell through to `valid: false`, and the non-TTY destroy died in 0.4s
 * trying to PROMPT for a key that was fine. Every validator already gave a
 * NETWORK error the benefit of the doubt (`unreachable: true` in the
 * catch); a 5xx deserves exactly the same treatment — the operator's
 * credential cannot be judged by a server that is down.
 *
 * The validators are file-local, not exported. They all read the answer
 * through one function, `checkApiToken` in guided-setup-shared.js, so the
 * 5xx branch is tested there against a stubbed fetch, and each guided setup
 * is pinned to that function: a validator that reads `res.status` itself is a
 * second copy that can miss the branch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkApiToken } from '../../../src/lib/guided-setup-shared.js';
import { readRepoFile } from '../../_shared/source-files.js';

const SHARED = 'src/lib/guided-setup-shared.js';

const VALIDATORS = [
  'src/lib/hetzner-guided-setup.js',
  'src/lib/digitalocean-guided-setup.js',
  'src/lib/linode-guided-setup.js',
  'src/lib/vultr-guided-setup.js',
  'src/lib/scaleway-guided-setup.js',
];

describe(`${SHARED} checkApiToken`, () => {
  const check = () =>
    checkApiToken(
      'https://api.example.test/v2/account',
      {},
      {
        api: 'Example',
        unauthorized: 'bad token',
      },
    );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([500, 502, 503])('treats a %i as provider outage (unreachable)', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status })));
    expect(await check()).toEqual({ valid: true, unreachable: true });
  });

  it.each([
    [401, 'bad token'],
    [403, 'Example API returned status 403'],
    [418, 'Example API returned status 418'],
  ])('reads a %i as an invalid credential', async (status, error) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status })));
    expect(await check()).toEqual({ valid: false, error });
  });

  it.each([
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    new TypeError('fetch failed'),
  ])('still gives a network error the benefit of the doubt (%s)', async (err) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));
    expect(await check()).toEqual({ valid: true, unreachable: true });
  });
});

describe.each(VALIDATORS)('%s token validator', (rel) => {
  const src = readRepoFile(rel);

  it('reads the provider answer through checkApiToken, never on its own', () => {
    expect(src).toMatch(/return checkApiToken\(/);
    expect(src).not.toMatch(/res\.status/);
    expect(src).not.toMatch(/\bfetch\(/);
  });
});
