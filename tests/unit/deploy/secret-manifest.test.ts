/**
 * secretManifest (src/lib/deploy/k8s/secret-apply.js): the one manifest every
 * Secret the CLI renders has.
 *
 * It writes `data`, base64, never `stringData`: a server-side apply removes a
 * `data` key its manager leaves out and never a `stringData` one, so a key
 * the CLI stops sending (REDIS_URL after `vibecarbon remove redis`) only
 * leaves the Secret this way. That rule is the apiserver's, proven on k3s in
 * tests/integration/docker/k8s-secret-last-applied.test.ts; this file holds
 * the bytes.
 */
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { buildAppSecretData, buildInfraSecretData } from '../../../src/lib/deploy/k8s/k3s.js';
import { secretManifest } from '../../../src/lib/deploy/k8s/secret-apply.js';
import { secretValues } from '../../_shared/secret-manifest.js';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('secretManifest', () => {
  it('is a Secret with each value base64 under data, quoted, one line each', () => {
    expect(secretManifest('vibecarbon-app-secrets', { A: 'one', 'config.json': '{"a":1}' })).toBe(
      [
        'apiVersion: v1',
        'kind: Secret',
        'metadata:',
        '  name: vibecarbon-app-secrets',
        '  namespace: vibecarbon',
        'type: Opaque',
        'data:',
        `  A: "${b64('one')}"`,
        `  config.json: "${b64('{"a":1}')}"`,
      ].join('\n'),
    );
  });

  it('takes a namespace and a type', () => {
    const doc = load(
      secretManifest('pull', { '.dockerconfigjson': '{}' }, 'ns', 'kubernetes.io/dockerconfigjson'),
    );
    expect(doc).toEqual({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'pull', namespace: 'ns' },
      type: 'kubernetes.io/dockerconfigjson',
      data: { '.dockerconfigjson': b64('{}') },
    });
  });

  it('never writes stringData, which no apply could ever remove a key from', () => {
    expect(secretManifest('s', { A: 'a' })).not.toContain('stringData');
  });

  it.each([
    ['unicode', 'pässwörd ✓ 日本語 🔑'],
    ['an empty string', ''],
    ['a multi-line value', '[default]\naws_access_key_id=AK\naws_secret_access_key=SK\n'],
    ['YAML and shell metacharacters', `a: "dq" 'sq' #hash \\bs {x} $HOME \`id\``],
    ['leading and trailing spaces', '  padded  '],
  ])('%s comes back byte for byte', (_what, value) => {
    const manifest = secretManifest('s', { KEY: value });
    expect(secretValues(manifest)).toEqual({ KEY: value });
    // One line per key, whatever the value holds.
    expect(manifest.split('\n')).toHaveLength(8);
  });

  it('an empty value is a key that is there, not a key left out', () => {
    expect(secretManifest('s', { EMPTY: '' })).toContain('\n  EMPTY: ""');
  });

  // U+04CD then "4" is base64 "0400": unquoted, YAML reads a number, and
  // kubectl refuses a number where it expects base64 text.
  it('a value whose base64 reads as a number is still a string', () => {
    const manifest = secretManifest('s', { KEY: 'Ӎ4' });
    expect(manifest).toContain('\n  KEY: "0400"');
    expect(secretValues(manifest)).toEqual({ KEY: 'Ӎ4' });
  });

  it('holds no value as plain text', () => {
    const value = 'vctest-value-that-must-never-print-0123456789';
    expect(secretManifest('s', { KEY: value })).not.toContain(value);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 5432],
  ])('refuses %s as a value, naming the key and never writing "undefined"', (_what, value) => {
    expect(() => secretManifest('s', { GOOD: 'x', BAD: value as unknown as string }, 'ns')).toThrow(
      'Secret ns/s: the value of BAD is not a string',
    );
  });
});

// The apiserver decodes standard base64 only: padded, never the url-safe
// alphabet. Node's decoder takes both, so a renderer that drifted to either
// would pass every test that reads a manifest back through secretValues.
describe('secretValues reads a manifest as strictly as the apiserver', () => {
  const manifest = (encoded: string) =>
    ['apiVersion: v1', 'kind: Secret', 'data:', `  KEY: "${encoded}"`].join('\n');

  it('reads standard, padded base64', () => {
    expect(secretValues(manifest(b64('a?>')))).toEqual({ KEY: 'a?>' });
    expect(secretValues(manifest(''))).toEqual({ KEY: '' });
  });

  it.each([
    ['url-safe', Buffer.from('a?>', 'utf8').toString('base64url')],
    ['unpadded', b64('ab').replace(/=+$/, '')],
    ['with a space inside', `${b64('abc')} ${b64('def')}`],
    ['not base64 at all', 'pl@in text'],
  ])('refuses %s', (_what, encoded) => {
    expect(() => secretValues(manifest(encoded))).toThrow(
      'KEY is not standard padded base64, which is all the apiserver decodes',
    );
  });
});

describe('a key the app no longer has is absent from its manifest', () => {
  const s3Config = {
    accessKey: 'AK',
    secretKey: 'SK',
    bucket: 'b',
    endpoint: 'https://s3.example.test',
    region: 'r1',
  };
  const render = (envLocal: Record<string, string>) => ({
    app: secretValues(
      secretManifest('vibecarbon-app-secrets', buildAppSecretData({ envLocal, s3Config })),
    ),
    infra: secretValues(
      secretManifest('vibecarbon-infra-secrets', buildInfraSecretData({ envLocal, s3Config })),
    ),
  });
  const base = { BETTER_AUTH_SECRET: 'x', DB_PASSWORD: 'y', REDIS_PASSWORD: 'vctest-redis' };

  // `vibecarbon remove redis` writes REDIS_ENABLED=false and leaves the
  // password (tests/integration/cli/remove/remove.test.ts drives the command).
  it('remove redis: REDIS_URL leaves the app Secret, and REDIS_PASSWORD stays in the infra one', () => {
    const on = render({ ...base, REDIS_ENABLED: 'true' });
    expect(on.app.REDIS_URL).toBe('redis://:vctest-redis@redis:6379');
    expect(on.infra.REDIS_PASSWORD).toBe('vctest-redis');
    const off = render({ ...base, REDIS_ENABLED: 'false' });
    expect(Object.keys(off.app)).not.toContain('REDIS_URL');
    // The password follows the file, like every add-on password: the
    // Deployment a CLI-applied deploy leaves behind requires it.
    expect(off.infra.REDIS_PASSWORD).toBe('vctest-redis');
    // The flag itself stays, as an explicit false.
    expect(off.app.REDIS_ENABLED).toBe('false');
  });

  it('a cleared optional key is left out, not written empty', () => {
    const set = render({
      ...base,
      PLAUSIBLE_DOMAIN: 'example.com',
      SMTP_HOST: 'smtp.example.test',
    });
    expect(set.app.PLAUSIBLE_DOMAIN).toBe('example.com');
    const cleared = render({ ...base, PLAUSIBLE_DOMAIN: '' });
    for (const key of ['PLAUSIBLE_DOMAIN', 'PLAUSIBLE_SCRIPT_URL', 'SMTP_HOST']) {
      expect(Object.keys(cleared.app), key).not.toContain(key);
    }
  });
});
