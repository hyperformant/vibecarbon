/**
 * Destroy's DNS-cleanup token line names where the token came from, the same
 * way the provider API token lines do: "environment variable" was printed
 * for a token loaded from the project's .env.local too.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dnsTokenSourceLine } from '../../../src/destroy.js';
import { DNS_PROVIDERS } from '../../../src/lib/dns-provider.js';
import { formatDotenvLine } from '../../../src/lib/dotenv.js';
import { bootstrapOperatorEnv } from '../../../src/lib/project.js';
import { createTempDir } from '../../_shared/temp-dir.js';

let dir: string;
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
  bootstrapOperatorEnv(tmpdir());
});

describe('dnsTokenSourceLine', () => {
  it("says .env.local when the project's file supplied the token", () => {
    dir = createTempDir('vc-dnssrc-');
    writeFileSync(
      join(dir, '.env.local'),
      `${formatDotenvLine('CLOUDFLARE_API_TOKEN', 'cf-token-sample-123')}\n`,
    );
    // The file fills only a key the shell has not exported. Deleted, not
    // vi.stubEnv(key, undefined): once global-setup has replaced process.env,
    // stubEnv's delete lands on the old object. global-setup restores it.
    delete process.env.CLOUDFLARE_API_TOKEN;
    bootstrapOperatorEnv(dir);
    expect(dnsTokenSourceLine(DNS_PROVIDERS.cloudflare)).toBe(
      "✓ Using Cloudflare API token (CLOUDFLARE_API_TOKEN) from your project's .env.local",
    );
  });

  it('says shell environment when an export supplied it', () => {
    dir = createTempDir('vc-dnssrc-');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf-token-sample-123');
    bootstrapOperatorEnv(dir);
    const line = dnsTokenSourceLine(DNS_PROVIDERS.cloudflare);
    expect(line).toBe(
      '✓ Using Cloudflare API token (CLOUDFLARE_API_TOKEN) from your shell environment',
    );
    expect(line).not.toContain('environment variable');
  });
});
