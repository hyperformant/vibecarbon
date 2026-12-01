/**
 * Whether a literal in a source file looks like an issued credential, for
 * tests/unit/security/fixture-secrets-census.test.ts.
 *
 * A literal looks issued when it has a provider's shape and nothing plainly
 * marks it made up. Two kinds of value are looked at:
 *  - a provider-prefixed token anywhere in a file (AKIA..., ghp_...,
 *    sk_live_..., sk_test_..., whsec_..., xoxb-..., xapp-..., a Slack webhook
 *    URL, dckr_pat_..., dop_v1_..., SCW..., K10...::), judged on its body
 *    after the prefix;
 *  - an unprefixed provider shape where a credential goes: as the value of a
 *    name that ends in TOKEN, KEY, SECRET or PASSWORD (a short suffix like
 *    _E2E or _ID allowed) or names a provider (`hetzner: '...'`), in
 *    any of the ways a test writes one down (`NAME=v`, `NAME: v`,
 *    `vi.stubEnv('NAME', 'v')`, `['--token', 'v']`, `--token v`,
 *    `'X-Auth-Token': 'v'`), or after `Bearer`. The shapes: Cloudflare's 40
 *    characters, an AWS or S3 secret key's 40, Hetzner's and Linode's 64,
 *    Vultr's 36 upper-case, an S3 access key id's 20, a UUID where Scaleway
 *    puts its secret key (a secret, an API key or the X-Auth-Token header),
 *    or any other value of 24 or more letters and digits that mixes upper
 *    case, lower case and digits.
 * A public key is not a secret, so a name like `peerPubKey` is passed over,
 * and neither is a JWT after `Bearer` (it carries its own claims, and the
 * repo's are built at test time).
 */

/** Each prefixed shape, with the token's body after its prefix as group 1. */
const PREFIXED: Array<[rule: string, pattern: RegExp]> = [
  ['aws-access-key-id', /\b(?:AKIA|ASIA)([0-9A-Z]{16})\b/g],
  ['github-token', /\bgh[pousr]_([A-Za-z0-9]{36,})\b/g],
  ['github-fine-grained-pat', /\bgithub_pat_([A-Za-z0-9_]{60,})\b/g],
  ['stripe-key', /\b(?:sk|rk)_(?:live|test)_([A-Za-z0-9]{20,})\b/g],
  ['stripe-webhook-secret', /\bwhsec_([A-Za-z0-9]{24,})\b/g],
  ['slack-token', /\bxox[abeprs]-([A-Za-z0-9-]{10,})\b/g],
  ['slack-app-token', /\bxapp-\d-([A-Za-z0-9-]{20,})\b/g],
  [
    'slack-webhook-url',
    /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/([A-Za-z0-9/_-]{20,})/g,
  ],
  ['docker-hub-pat', /\bdckr_pat_([A-Za-z0-9_-]{27})(?![A-Za-z0-9_-])/g],
  ['npm-token', /\bnpm_([A-Za-z0-9]{36})\b/g],
  ['digitalocean-token', /\bdo[por]_v1_([a-f0-9]{64})\b/g],
  ['scaleway-access-key', /\bSCW([A-Z0-9]{17})\b/g],
  ['google-api-key', /\bAIza([0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g],
  ['anthropic-key', /\bsk-ant-([A-Za-z0-9_-]{40,})/g],
  ['openai-key', /\bsk-(?:proj-)?([A-Za-z0-9]{20,})\b/g],
  ['pulumi-token', /\bpul-([a-f0-9]{40})\b/g],
  ['k3s-token', /\bK10([a-f0-9]{64})::/g],
];

const mixed = (v: string) => /[A-Z]/.test(v) && /[a-z]/.test(v) && /\d/.test(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where Scaleway's secret key, a UUID, goes: a secret, an API key, the
 * X-Auth-Token header, or a map keyed by the provider. A UUID under any other
 * name (a token, an id) is an identifier, not a credential.
 */
const UUID_SECRET_NAME = /secret|api[_-]?key|^x-auth-token$|^scaleway$/i;

/** First match wins, so a value is reported under its most specific shape. */
const ASSIGNED: Array<[rule: string, matches: (value: string, name: string) => boolean]> = [
  ['cloudflare-api-token', (v) => /^[A-Za-z0-9_-]{40}$/.test(v) && mixed(v)],
  ['aws-or-s3-secret-key', (v) => /^[A-Za-z0-9/+]{40}$/.test(v) && mixed(v)],
  ['hetzner-or-linode-token', (v) => /^[A-Za-z0-9]{64}$/.test(v)],
  ['vultr-api-key', (v) => /^[A-Z0-9]{36}$/.test(v) && /[A-Z]/.test(v) && /\d/.test(v)],
  ['s3-access-key-id', (v) => /^[A-Z0-9]{20}$/.test(v) && /[A-Z]/.test(v) && /\d/.test(v)],
  ['uuid-secret', (v, name) => UUID_SECRET_NAME.test(name) && UUID.test(v)],
  ['high-entropy-secret', (v) => v.length >= 24 && /^[A-Za-z0-9_\-+/=]+$/.test(v) && mixed(v)],
];

/** The providers whose credentials a test keys by the provider's name. */
const PROVIDERS = 'hetzner|digitalocean|linode|vultr|scaleway|cloudflare';
/**
 * A name a credential goes under: ending in token, key, secret or password,
 * with an optional plural and a short suffix (`_E2E`, `_ID`), or a provider's
 * name. Dashes are allowed, for a header or a CLI flag.
 */
const NAME = `[A-Za-z0-9_-]*?(?:token|key|secret|password|${PROVIDERS})s?(?:_[A-Za-z0-9]{1,8}){0,2}`;
const VALUE = '[A-Za-z0-9_\\-+/=]+';

/** The ways a test writes a credential down, each with the name as group 1 and the value as group 2. */
const WRITTEN: RegExp[] = [
  // NAME=v, NAME: v, NAME => v, 'NAME': 'v', process.env['NAME'] = 'v', a dotenv line.
  new RegExp(`\\b(${NAME})\\b\\\\?["'\`]?\\]?\\s*(?:[:=]|=>)\\s*\\\\?["'\`]?(${VALUE})`, 'gi'),
  // vi.stubEnv('NAME', 'v'), ['--token', 'v'], new Map([['NAME', 'v']]).
  new RegExp(`["'\`](${NAME})["'\`]\\s*,\\s*["'\`](${VALUE})`, 'gi'),
  // A CLI flag and its value in a command line: --token v.
  new RegExp(`--(${NAME})\\s+["']?(${VALUE})`, 'gi'),
  // Authorization: 'Bearer v'.
  new RegExp(`\\b(Bearer)\\s+(${VALUE})`, 'g'),
];
const PUBLIC_KEY_NAME = /pub(?:lic)?[_-]?key$/i;
const JWT = /^eyJ/;

const MARKER_WORDS = [
  'fake',
  'dummy',
  'example',
  'sample',
  'placeholder',
  'test',
  'mock',
  'stub',
  'canary',
  'sentinel',
  'redact',
  'notreal',
  'changeme',
  'bogus',
  'invalid',
];
/**
 * A marker word written as a word: all lower case, all upper case or
 * capitalized. Mixed-case random letters spell one about one time in ten
 * thousand; any case at all, one in a thousand.
 */
const MARKER = new RegExp(
  MARKER_WORDS.flatMap((w) => [w, w.toUpperCase(), w[0].toUpperCase() + w.slice(1)]).join('|'),
);

/**
 * How many characters of `value` sit in a run of one character (BBBB), a run of
 * characters that step by one either way, ignoring case (qRsT, 1234, dcba), or
 * a unit of 2 to 8 characters repeated at least three times (f00df00df00d).
 * A piece counts from four characters, or from six in a hex value, where four
 * in a row turn up by chance in about one 64-character value in seventy.
 */
function patterned(value: string): number {
  const min = /^[0-9a-f-]+$/i.test(value) ? 6 : 4;
  const covered = new Array<boolean>(value.length).fill(false);
  const cover = (start: number, length: number) => {
    if (length >= min) covered.fill(true, start, start + length);
  };
  for (const m of value.matchAll(/(.)\1+/g)) cover(m.index, m[0].length);
  for (const m of value.matchAll(/(.{2,8}?)\1{2,}/g)) cover(m.index, m[0].length);
  const s = value.toLowerCase();
  const alnum = (i: number) => /[a-z0-9]/.test(s[i]);
  for (const dir of [1, -1]) {
    let start = 0;
    for (let i = 1; i <= s.length; i++) {
      const steps =
        i < s.length && alnum(i) && alnum(i - 1) && s.charCodeAt(i) - s.charCodeAt(i - 1) === dir;
      if (!steps) {
        cover(start, i - start);
        start = i;
      }
    }
  }
  return covered.filter(Boolean).length;
}

/**
 * A hex value (a UUID's dashes aside) whose bytes spell text: at least three
 * quarters of them letters, digits, spaces, `-` or `_`, as when a phrase is
 * hex-encoded by hand. Random bytes are text about one time in four, so
 * twelve of a UUID's sixteen happen by chance about once in twenty thousand.
 */
function spellsText(value: string): boolean {
  const hex = value.replace(/-/g, '');
  if (hex.length < 32 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return false;
  const bytes = Buffer.from(hex, 'hex');
  const text = [...bytes].filter((b) => /[A-Za-z0-9 _-]/.test(String.fromCharCode(b))).length;
  return text >= bytes.length * 0.75;
}

/**
 * Plainly made up: the made-up signal holds the whole value, so no reader
 * could take it for an issued credential. A marker word, fewer than eight
 * distinct characters, runs, sequences and repeats over at least a quarter of
 * it (and over six characters at least), or hex that spells text. A short
 * run inside an otherwise random value is not enough: one turns up by chance.
 */
export function madeUp(value: string): boolean {
  return (
    MARKER.test(value) ||
    new Set(value).size < 8 ||
    patterned(value) >= Math.max(6, value.length / 4) ||
    spellsText(value)
  );
}

export interface Finding {
  line: number;
  rule: string;
  value: string;
}

/** Every issued-looking literal in `text`, with its 1-based line. */
export function issuedLooking(text: string): Finding[] {
  const lineAt = (index: number) => text.slice(0, index).split('\n').length;
  const found: Finding[] = [];
  for (const [rule, pattern] of PREFIXED) {
    for (const m of text.matchAll(pattern)) {
      if (!madeUp(m[1])) found.push({ line: lineAt(m.index), rule, value: m[0] });
    }
  }
  const seen = new Set<string>();
  for (const pattern of WRITTEN) {
    for (const m of text.matchAll(pattern)) {
      const [, name, value] = m;
      if (PUBLIC_KEY_NAME.test(name) || madeUp(value)) continue;
      if (name === 'Bearer' && JWT.test(value)) continue;
      const shape = ASSIGNED.find(
        ([rule, matches]) => (name !== 'Bearer' || rule !== 'uuid-secret') && matches(value, name),
      );
      const line = lineAt(m.index);
      if (shape && !seen.has(`${line}:${value}`)) {
        seen.add(`${line}:${value}`);
        found.push({ line, rule: shape[0], value });
      }
    }
  }
  return found;
}
