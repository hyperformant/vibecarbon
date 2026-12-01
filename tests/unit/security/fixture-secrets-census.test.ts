/**
 * Census: no test fixture passes for an issued credential.
 *
 * A fixture that has to look like a credential (a scanner must flag it, a
 * redactor must strip it) is built when the test runs, with
 * tests/_shared/fake-secrets.ts, or it is plainly made up: a marker word
 * (fake, example, test, ...), a run (BBBB, 0000), a sequence (qRsT, 1234) or a
 * repeated unit ('f00d'.repeat(16)). A literal that looks issued cannot be
 * told from a real credential: not by a reviewer, not by a secret scanner, and
 * a real one pasted in as a fixture reads exactly the same.
 *
 * Scope: every file git tracks under tests/ and carbon/tests/. It never opens
 * a .env* file. Two kinds of value are refused:
 *  - a provider-prefixed token anywhere in a file (AKIA..., ghp_...,
 *    sk_live_..., xoxb-..., dckr_pat_..., dop_v1_..., SCW..., K10...::);
 *  - an unprefixed provider shape written as the value of a name that ends in
 *    TOKEN, KEY, SECRET or PASSWORD: Cloudflare's 40 characters, an AWS or S3
 *    secret key's 40, Hetzner's and Linode's 64, Vultr's 36 upper-case, an S3
 *    access key id's 20, a UUID for a secret, or any other value of 24 or more
 *    letters and digits that mixes upper case, lower case and digits.
 * A public key is not a secret, so a name like `peerPubKey` is passed over.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { skipsPath } from '../../../src/lib/secret-scan-rules.js';
import { fakeCloudflareToken, randomString, UPPER_ALNUM } from '../../_shared/fake-secrets.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const PREFIXED: Array<[rule: string, pattern: RegExp]> = [
  ['aws-access-key-id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ['github-fine-grained-pat', /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g],
  ['stripe-key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b/g],
  ['slack-token', /\bxox[abeprs]-[A-Za-z0-9-]{10,}\b/g],
  ['docker-hub-pat', /\bdckr_pat_[A-Za-z0-9_-]{27}(?![A-Za-z0-9_-])/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['digitalocean-token', /\bdo[por]_v1_[a-f0-9]{64}\b/g],
  ['scaleway-access-key', /\bSCW[A-Z0-9]{17}\b/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{40,}/g],
  ['openai-key', /\bsk-(?:proj-)?[A-Za-z0-9]{20,}\b/g],
  ['pulumi-token', /\bpul-[a-f0-9]{40}\b/g],
  ['k3s-token', /\bK10[a-f0-9]{64}::/g],
];

const mixed = (v: string) => /[A-Z]/.test(v) && /[a-z]/.test(v) && /\d/.test(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** First match wins, so a value is reported under its most specific shape. */
const ASSIGNED: Array<[rule: string, matches: (value: string, name: string) => boolean]> = [
  ['cloudflare-api-token', (v) => /^[A-Za-z0-9_-]{40}$/.test(v) && mixed(v)],
  ['aws-or-s3-secret-key', (v) => /^[A-Za-z0-9/+]{40}$/.test(v) && mixed(v)],
  ['hetzner-or-linode-token', (v) => /^[A-Za-z0-9]{64}$/.test(v)],
  ['vultr-api-key', (v) => /^[A-Z0-9]{36}$/.test(v) && /[A-Z]/.test(v) && /\d/.test(v)],
  ['s3-access-key-id', (v) => /^[A-Z0-9]{20}$/.test(v) && /[A-Z]/.test(v) && /\d/.test(v)],
  ['uuid-secret', (v, name) => /secret/i.test(name) && UUID.test(v)],
  ['high-entropy-secret', (v) => v.length >= 24 && /^[A-Za-z0-9_\-+/=]+$/.test(v) && mixed(v)],
];

/** A name ending in token, key, secret or password, then `=`, `:` or `=>`, then the value. */
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*?(?:token|key|secret|password))s?\b\\?["'`]?\s*(?:[:=]|=>)\s*\\?["'`]?([A-Za-z0-9_\-+/=]+)/gi;
const PUBLIC_KEY_NAME = /pub(?:lic)?_?key$/i;

const MARKER =
  /fake|dummy|example|sample|placeholder|test|mock|stub|canary|sentinel|redact|notreal|changeme|bogus|invalid|xxx/i;

/** The longest run of characters that step by one, either way, ignoring case: 4 for qRsT, 1234, dcba. */
function longestStep(value: string): number {
  const s = value.toLowerCase();
  let best = 1;
  let up = 1;
  let down = 1;
  for (let i = 1; i < s.length; i++) {
    const alnum = /[a-z0-9]/.test(s[i]) && /[a-z0-9]/.test(s[i - 1]);
    const step = s.charCodeAt(i) - s.charCodeAt(i - 1);
    up = alnum && step === 1 ? up + 1 : 1;
    down = alnum && step === -1 ? down + 1 : 1;
    best = Math.max(best, up, down);
  }
  return best;
}

/**
 * Plainly made up: no reader could take it for an issued credential. The
 * thresholds are four, not three: a random 40-character token holds a
 * three-step run like `k1m` about one time in sixteen, and one of four about
 * one time in six hundred.
 */
function madeUp(value: string): boolean {
  return (
    MARKER.test(value) ||
    /(.)\1{3}/.test(value) ||
    longestStep(value) >= 4 ||
    /(.{2,8})\1{2}/.test(value)
  );
}

interface Finding {
  line: number;
  rule: string;
  value: string;
}

/** Every issued-looking literal in `text`, with its 1-based line. */
function issuedLooking(text: string): Finding[] {
  const lineAt = (index: number) => text.slice(0, index).split('\n').length;
  const found: Finding[] = [];
  for (const [rule, pattern] of PREFIXED) {
    for (const m of text.matchAll(pattern)) {
      if (!madeUp(m[0])) found.push({ line: lineAt(m.index), rule, value: m[0] });
    }
  }
  for (const m of text.matchAll(ASSIGNMENT)) {
    const [, name, value] = m;
    if (PUBLIC_KEY_NAME.test(name) || madeUp(value)) continue;
    const shape = ASSIGNED.find(([, matches]) => matches(value, name));
    if (shape) found.push({ line: lineAt(m.index), rule: shape[0], value });
  }
  return found;
}

/** A finding as a reviewer may see it: where, which shape, and never the value whole. */
const masked = (file: string, f: Finding) =>
  `${file}:${f.line}  ${f.rule}  ${f.value.slice(0, 4)}... (${f.value.length} characters)`;

/** A value of the shape `make` builds that no reader would take for made up. */
function issued(make: () => string): string {
  for (;;) {
    const value = make();
    if (!madeUp(value)) return value;
  }
}

const SCOPE = ['tests', 'carbon/tests'];

const files = execFileSync('git', ['ls-files', ...SCOPE], { cwd: REPO_ROOT, encoding: 'utf-8' })
  .split('\n')
  .filter(Boolean)
  .filter((f) => !basename(f).startsWith('.env') && !skipsPath(f));

describe('the fixture-secret check itself', () => {
  it('refuses a generated Cloudflare-shaped token written into a fixture, as one once was', () => {
    // The line exactly as tests/integration/cli/_global/not-in-project.test.ts
    // once carried it, with a value of the same shape made here.
    const line = `      'CLOUDFLARE_API_TOKEN="${issued(fakeCloudflareToken)}"\\n',`;
    expect(issuedLooking(line).map((f) => f.rule)).toContain('cloudflare-api-token');
  });

  it('passes the same fixture when the test builds the value, or when it is plainly made up', () => {
    const built = '`CLOUDFLARE_API_TOKEN="$' + '{fakeCloudflareToken()}"\\n`';
    expect(issuedLooking(built)).toEqual([]);
    for (const fake of [
      `${issued(fakeCloudflareToken).slice(0, 36)}qRsT`,
      `${issued(fakeCloudflareToken).slice(0, 36)}0000`,
      `aB3${'x9Z'.repeat(12)}c`,
      `FAKE${issued(fakeCloudflareToken).slice(4)}`,
    ]) {
      expect(issuedLooking(`CLOUDFLARE_API_TOKEN="${fake}"`)).toEqual([]);
    }
  });

  it('refuses a provider-prefixed token wherever it is written', () => {
    const hex = '0123456789abcdef';
    for (const [rule, make] of [
      ['github-token', () => `ghp_${randomString(36)}`],
      ['aws-access-key-id', () => `AKIA${randomString(16, UPPER_ALNUM)}`],
      ['scaleway-access-key', () => `SCW${randomString(17, UPPER_ALNUM)}`],
      ['digitalocean-token', () => `dop_v1_${randomString(64, hex)}`],
    ] as const) {
      expect(issuedLooking(`see ${issued(make)} in prose`).map((f) => f.rule)).toContain(rule);
    }
  });

  it('refuses an unprefixed shape only as the value of a secret-named key', () => {
    const token = issued(() => randomString(64));
    expect(issuedLooking(`const HCLOUD_TOKEN = '${token}';`).map((f) => f.rule)).toEqual([
      'hetzner-or-linode-token',
    ]);
    expect(issuedLooking(`const IMAGE_DIGEST = '${token}';`)).toEqual([]);
    expect(issuedLooking(`peerPubKey: '${token}',`)).toEqual([]);
  });
});

describe('test fixtures', () => {
  it('the scope holds both test trees', () => {
    expect(files).toContain('tests/integration/cli/_global/not-in-project.test.ts');
    expect(files.some((f) => f.startsWith('carbon/tests/'))).toBe(true);
  });

  it('no file git tracks under tests/ or carbon/tests/ holds an issued-looking credential', () => {
    const offenders = files.flatMap((file) =>
      issuedLooking(readFileSync(join(REPO_ROOT, file), 'utf-8')).map((f) => masked(file, f)),
    );
    expect(
      offenders,
      'Build the value at test time (tests/_shared/fake-secrets.ts) or make it plainly fake',
    ).toEqual([]);
  });
});
