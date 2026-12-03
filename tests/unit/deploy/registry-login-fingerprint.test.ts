import { describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

// The logins themselves never run: the gate is what is under test.
vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  dockerLoginOnServer: vi.fn(async () => {}),
}));
vi.mock('../../../src/lib/deploy/compose/ghcr-login.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  ensureGhcrLoginOn: vi.fn(async () => {}),
}));

const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');

// The registry-login skip gates fingerprinted their token with
// `token.slice(0, 8)`. For the formats we actually see that is a CONSTANT:
// every Docker Hub PAT starts `dckr_pat_`, so the fingerprint was the literal
// string `dckr_pat` for every token ever issued, and GitHub fine-grained PATs
// reduce to `github_p` the same way.
//
// Consequences, both silent:
//   - Rotating a leaked credential produced an IDENTICAL gate input, so the
//     login step skipped. The server kept the REVOKED token in
//     ~/.docker/config.json and `docker compose pull` degraded to anonymous
//     pulls, hitting exactly the per-IP rate limit the login exists to avoid.
//   - The prefix is plaintext token material written into
//     .vibecarbon/deploy-state-*.json — which the GHCR call site's own comment
//     said it was trying to avoid ("hash the token's fingerprint, not the
//     token itself").
const effectsSrc = readRepoFile('src/lib/deploy/effects/index.js');

/** The gate inputs a login effect records in the deploy state for one server. */
async function recordedInputs(
  effect: 'dockerhubLogin' | 'ghcrLogin',
  creds: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const started: Array<Record<string, unknown>> = [];
  const state = {
    shouldSkip: () => false,
    startStep: (_step: string, inputs: Record<string, unknown>) => started.push(inputs),
    completeStep: () => {},
  };
  await EFFECTS[effect]({ state, sshKeyPath: '/k', serverIp: '192.0.2.1', ...creds } as never);
  expect(started).toHaveLength(1);
  return started[0];
}

describe('registry-login gate fingerprints tokens with a digest, not a prefix', () => {
  it('no login gate slices a raw token', () => {
    const code = effectsSrc
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    expect(
      code,
      'token.slice(0, N) is a constant for dckr_pat_* / github_pat_* tokens, so a ' +
        'rotated credential never busts the gate — and it writes plaintext token ' +
        'material into the deploy-state file.',
    ).not.toMatch(/token\.slice\(0,\s*\d+\)/);
  });

  it('both gates route through tokenFingerprint', () => {
    expect(effectsSrc).toMatch(/tokenFp:\s*tokenFingerprint\(dockerHubCreds\.token\)/);
    expect(effectsSrc).toMatch(
      /tokenFp:\s*ghcrPull\?\.mode === 'token' \? tokenFingerprint\(ghcrPull\.token\)/,
    );
  });

  it('two Docker Hub PATs sharing the 8-char prefix produce DIFFERENT fingerprints', async () => {
    // The exact case the old gate could not distinguish: revoke and reissue.
    const before = 'dckr_pat_AAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const after = 'dckr_pat_BBBBBBBBBBBBBBBBBBBBBBBBBBB';
    expect(before.slice(0, 8)).toBe(after.slice(0, 8)); // the old bug, pinned
    const fp = async (token: string) =>
      (await recordedInputs('dockerhubLogin', { dockerHubCreds: { username: 'u', token } }))
        .tokenFp;
    expect(await fp(before)).not.toBe(await fp(after));
  });

  it('the fingerprint leaks no token substring', async () => {
    const token = 'dckr_pat_SUPERSECRETVALUE';
    const recorded = [
      await recordedInputs('dockerhubLogin', { dockerHubCreds: { username: 'u', token } }),
      await recordedInputs('ghcrLogin', { ghcrPull: { mode: 'token', token } }),
    ];
    for (const inputs of recorded) {
      const fp = String(inputs.tokenFp);
      expect(fp).toMatch(/^[0-9a-f]{16}$/);
      // No 4-character run of the token survives into what the state records.
      for (let i = 0; i + 4 <= token.length; i++) {
        expect(JSON.stringify(inputs)).not.toContain(token.slice(i, i + 4));
      }
    }
  });
});
