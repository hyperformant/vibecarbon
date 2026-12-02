/**
 * Census: no file in the repo passes for an issued credential.
 *
 * A fixture that has to look like a credential (a scanner must flag it, a
 * redactor must strip it) is built when the test runs, with
 * tests/_shared/fake-secrets.ts, or it is plainly made up, all through: a
 * marker word (fake, example, test, ...), fewer than eight distinct
 * characters, or runs (BBBB), sequences (qRsT, 1234) and repeated units
 * ('f00d'.repeat(16)) over at least a quarter of it. A literal that looks
 * issued cannot be told from a real credential, not by a reviewer and not by
 * a secret scanner. tests/_shared/issued-looking.ts holds the shapes and the
 * ways of writing one down that count.
 *
 * Scope: every file git tracks, the tracked .env* examples included, less
 * the lockfiles and binaries the secret scanner skips. An untracked file,
 * like the e2e suite's own tests/.env.e2e, is never opened. One value is
 * exempt by name: the template's local S3 key pair, public by design, which
 * the dev Garage container and the CLI share (read here from the compose
 * file, never written down).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { skipsPath } from '../../../src/lib/secret-scan-rules.js';
import { fakeCloudflareToken, randomString, UPPER_ALNUM } from '../../_shared/fake-secrets.js';
import { type Finding, issuedLooking, madeUp } from '../../_shared/issued-looking.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const HEX = '0123456789abcdef';

/** A value of the shape `make` builds that no reader would take for made up. */
function issued(make: () => string): string {
  for (;;) {
    const value = make();
    if (!madeUp(value)) return value;
  }
}
const hetznerToken = () => issued(() => randomString(64));
/**
 * An S3 access key id as a store issues one: a letter and a digit among its
 * 20, which is what the rule asks for, and no other provider's prefix at its
 * head. Twenty random draws hold no digit about once in 670 (measured), and
 * begin `SCW` about once in 47,000, which reads as a Scaleway access key too.
 */
const s3AccessKeyId = () => {
  for (;;) {
    const id = issued(() => randomString(20, UPPER_ALNUM));
    if (/[A-Z]/.test(id) && /\d/.test(id) && !/^(SCW|AKIA|ASIA)/.test(id)) return id;
  }
};
const rulesIn = (text: string) => issuedLooking(text).map((f) => f.rule);

/**
 * A finding as a reviewer may see it: where, which shape, and never the value
 * whole. In a .env* file, not a character of it.
 */
const masked = (file: string, f: Finding) =>
  basename(file).startsWith('.env')
    ? `${file}:${f.line}  ${f.rule}`
    : `${file}:${f.line}  ${f.rule}  ${f.value.slice(0, 4)}... (${f.value.length} characters)`;

/** The template's local S3 key pair: the dev Garage container's, public by design. */
const garage = (
  parse(readFileSync(join(REPO_ROOT, 'carbon', 'docker-compose.override.yml'), 'utf-8')) as {
    services: { s3: { environment: Record<string, string> } };
  }
).services.s3.environment;
const EXEMPT = new Set([garage.GARAGE_DEFAULT_ACCESS_KEY, garage.GARAGE_DEFAULT_SECRET_KEY]);

const files = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf-8' })
  .split('\n')
  .filter(Boolean)
  .filter((f) => !skipsPath(f));

describe('the fixture-secret check itself', () => {
  it('refuses a generated Cloudflare-shaped token in a dotenv-line fixture', () => {
    const line = `      'CLOUDFLARE_API_TOKEN="${issued(fakeCloudflareToken)}"\\n',`;
    expect(rulesIn(line)).toContain('cloudflare-api-token');
  });

  it('passes the same fixture when the test builds the value, or when it is made up all through', () => {
    const built = '`CLOUDFLARE_API_TOKEN="$' + '{fakeCloudflareToken()}"\\n`';
    expect(issuedLooking(built)).toEqual([]);
    const random = issued(fakeCloudflareToken);
    for (const fake of [
      `FAKE${random.slice(4)}`,
      `${random.slice(0, 33)}Example`,
      `${random.slice(0, 28)}000000000000`,
      `${random.slice(0, 30)}qRsTuVwXyZ`,
      'f00d'.repeat(10),
      `aB3${'x9Z'.repeat(12)}c`,
    ]) {
      expect(issuedLooking(`CLOUDFLARE_API_TOKEN="${fake}"`), fake.slice(0, 4)).toEqual([]);
    }
  });

  it('passes hex that spells text, as a phrase hex-encoded by hand does, and refuses random hex', () => {
    const spelt = Buffer.from('a phrase spelt out in hex by hand').toString('hex').slice(0, 64);
    expect(issuedLooking(`LINODE_TOKEN=${spelt}`)).toEqual([]);
    const h = Buffer.from('scaleway fixture').toString('hex');
    const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    expect(issuedLooking(`SCW_SECRET_KEY=${uuid}`)).toEqual([]);
    expect(rulesIn(`LINODE_TOKEN=${issued(() => randomString(64, HEX))}`)).toEqual([
      'hetzner-or-linode-token',
    ]);
  });

  it('refuses a value with only a short made-up run in it: chance puts those in real ones', () => {
    const random = issued(fakeCloudflareToken).slice(0, 36);
    for (const tail of ['qRsT', '0000', 'xxxx']) {
      expect(rulesIn(`CLOUDFLARE_API_TOKEN="${random}${tail}"`)).toEqual(['cloudflare-api-token']);
    }
    // A marker word in random case is no marker: random letters spell one.
    expect(rulesIn(`CLOUDFLARE_API_TOKEN="${random.slice(0, 32)}tEsTfAkE"`)).toEqual([
      'cloudflare-api-token',
    ]);
  });

  it('passes almost no generated value of each issued shape as made up', () => {
    // The report on #639 measured 20,000 of each; this keeps the bound.
    const shapes: Array<[string, () => string]> = [
      ['linode 64 hex', () => randomString(64, HEX)],
      ['hetzner 64', () => randomString(64)],
      ['scaleway secret uuid', () => randomUUID()],
      ['cloudflare 40', fakeCloudflareToken],
      ['vultr 36', () => randomString(36, UPPER_ALNUM)],
      ['s3 access key id 20', () => randomString(20, UPPER_ALNUM)],
      ['aws access key body 16', () => randomString(16, UPPER_ALNUM)],
    ];
    for (const [shape, make] of shapes) {
      let passed = 0;
      for (let i = 0; i < 2000; i++) if (madeUp(make())) passed++;
      expect(passed, `${shape}: ${passed} of 2000 passed as made up`).toBeLessThanOrEqual(10);
    }
  });

  it('refuses a provider-prefixed token wherever it is written, judged on its body', () => {
    const DIGITS = '0123456789';
    for (const [rule, prefix, body] of [
      ['github-token', 'ghp_', () => randomString(36)],
      ['aws-access-key-id', 'AKIA', () => randomString(16, UPPER_ALNUM)],
      ['scaleway-access-key', 'SCW', () => randomString(17, UPPER_ALNUM)],
      ['digitalocean-token', 'dop_v1_', () => randomString(64, HEX)],
      // The prefix's own "test" marks nothing: a test-mode key is still a key.
      ['stripe-key', 'sk_test_', () => randomString(24)],
      ['stripe-webhook-secret', 'whsec_', () => randomString(32)],
      [
        'slack-app-token',
        'xapp-1-',
        () =>
          `A${randomString(10, UPPER_ALNUM)}-${randomString(13, DIGITS)}-${randomString(64, HEX)}`,
      ],
      [
        'slack-webhook-url',
        'https://hooks.slack.com/services/',
        () =>
          `T${randomString(10, UPPER_ALNUM)}/B${randomString(10, UPPER_ALNUM)}/${randomString(24)}`,
      ],
    ] as const) {
      expect(rulesIn(`see ${prefix}${issued(body)} in prose`), rule).toContain(rule);
    }
    // Slack's docs placeholder (zeros and X), built here: GitHub's push
    // protection refuses even that URL written whole.
    const placeholder = `T${'0'.repeat(8)}/B${'0'.repeat(8)}/${'X'.repeat(24)}`;
    expect(issuedLooking(`https://hooks.slack.com/services/${placeholder}`)).toEqual([]);
  });

  it('refuses an unprefixed shape only where a credential goes', () => {
    const token = hetznerToken();
    expect(rulesIn(`const HCLOUD_TOKEN = '${token}';`)).toEqual(['hetzner-or-linode-token']);
    expect(issuedLooking(`const IMAGE_DIGEST = '${token}';`)).toEqual([]);
    expect(issuedLooking(`peerPubKey: '${token}',`)).toEqual([]);
  });

  it('refuses each way the repo writes a credential down', () => {
    const token = hetznerToken();
    const uuid = issued(randomUUID);
    for (const [idiom, line, rule] of [
      ['vi.stubEnv', `vi.stubEnv('HETZNER_API_TOKEN', '${token}');`, 'hetzner-or-linode-token'],
      [
        'a Bearer header',
        `headers: { Authorization: 'Bearer ${token}' },`,
        'hetzner-or-linode-token',
      ],
      ['an X-Auth-Token header', `headers: { 'X-Auth-Token': '${uuid}' },`, 'uuid-secret'],
      ['a CLI argument list', `run(['deploy', '--token', '${token}']);`, 'hetzner-or-linode-token'],
      ['a command line', `$ vibecarbon deploy --token ${token}`, 'hetzner-or-linode-token'],
      ['a suffixed name', `HCLOUD_TOKEN_E2E=${token}`, 'hetzner-or-linode-token'],
      ['an id suffix', `AWS_ACCESS_KEY_ID: '${s3AccessKeyId()}'`, 's3-access-key-id'],
      [
        'a provider-keyed map',
        `const tokens = { hetzner: '${token}' };`,
        'hetzner-or-linode-token',
      ],
      ['a UUID API key', `SCW_API_KEY=${uuid}`, 'uuid-secret'],
      ['a UUID secret', `SCW_SECRET_KEY: '${uuid}'`, 'uuid-secret'],
    ] as const) {
      expect(rulesIn(line), idiom).toEqual([rule]);
    }
  });

  it('passes a UUID under a name for an identifier, and a JWT after Bearer', () => {
    expect(issuedLooking(`const unsubscribeToken = '${randomUUID()}';`)).toEqual([]);
    expect(issuedLooking(`{ token: '${randomUUID()}' }`)).toEqual([]);
    const jwt = `eyJ${randomString(32)}.${randomString(40)}.${randomString(43)}`;
    expect(issuedLooking(`Authorization: 'Bearer ${jwt}'`)).toEqual([]);
  });
});

describe('the tracked tree', () => {
  it('the scope holds every tracked file the scanner reads, the .env examples too, and nothing untracked', () => {
    expect(files).toContain('tests/integration/cli/_global/not-in-project.test.ts');
    expect(files).toContain('tests/.env.e2e.example');
    expect(files).toContain('docs/history.md');
    expect(files).toContain('src/create.js');
    expect(files.some((f) => f.startsWith('carbon/tests/'))).toBe(true);
    expect(files).not.toContain('tests/.env.e2e');
  });

  it('the exemption holds the template local S3 key pair, and only that', () => {
    expect(EXEMPT.size).toBe(2);
    for (const key of EXEMPT) expect(typeof key === 'string' && key.length >= 20).toBe(true);
  });

  it('no file git tracks holds an issued-looking credential', () => {
    const offenders = files.flatMap((file) =>
      issuedLooking(readFileSync(join(REPO_ROOT, file), 'utf-8'))
        .filter((f) => !EXEMPT.has(f.value))
        .map((f) => masked(file, f)),
    );
    expect(
      offenders,
      'Build the value at test time (tests/_shared/fake-secrets.ts) or make it plainly fake',
    ).toEqual([]);
  });
});
