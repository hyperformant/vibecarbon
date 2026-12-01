import { randomInt } from 'node:crypto';

/**
 * Secret-shaped values for fixtures, made when the test runs.
 *
 * A test that needs a value to look like an issued credential (a scanner must
 * flag it, a redactor must strip it) builds it here. Written into the source,
 * such a value is one nobody can tell from a real credential: not a reviewer,
 * not a secret scanner, not the next person who copies it.
 * `tests/unit/security/fixture-secrets-census.test.ts` refuses that literal.
 */

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';

/** Upper-case letters and digits: a Scaleway access key's body, a Vultr API key. */
export const UPPER_ALNUM = UPPER + DIGITS;

/** `length` characters, each drawn uniformly from `alphabet` with a CSPRNG. */
export function randomString(length: number, alphabet: string = UPPER + LOWER + DIGITS): string {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

const hasEveryClass = (s: string) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s);

/**
 * A value shaped like a Cloudflare API token: 40 characters of
 * `[A-Za-z0-9_-]`. It begins and ends on a letter or digit and holds an
 * upper-case letter, a lower-case letter and a digit, so the secret scanner's
 * `cloudflare-api-token` rule matches it whole every time (its `\b` anchors
 * and its upper-case and not-all-hex checks).
 */
export function fakeCloudflareToken(): string {
  for (;;) {
    const token = `${randomString(1)}${randomString(38, `${UPPER}${LOWER}${DIGITS}_-`)}${randomString(1)}`;
    if (hasEveryClass(token)) return token;
  }
}

/**
 * A high-entropy password or API key of `length` letters and digits, the
 * kind the scanner's `generic-secret-assignment` rule exists for. It starts
 * with a digit, so it can never read as one of the placeholder words
 * (`TODO...`, `YOUR...`, `fake-...`) that rule lets through.
 */
export function fakeSecret(length = 32): string {
  for (;;) {
    const secret = `${randomString(1, DIGITS)}${randomString(length - 1)}`;
    if (hasEveryClass(secret)) return secret;
  }
}
