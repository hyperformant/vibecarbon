/**
 * The pre-commit check that no committed file holds a value from
 * tests/.env.e2e (scripts/check-env-e2e-leak.js): its pure parts, and where
 * the hook runs it. The real git side (staged, tracked, untracked, a
 * temporary index) is tests/integration/hooks/env-e2e-leak.test.ts.
 *
 * Every value here is made up. The real tests/.env.e2e is never read.
 */
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_KEY,
  findLeaks,
  leakMessage,
  MIN_VALUE_LENGTH,
  secretValues,
} from '../../../scripts/check-env-e2e-leak.js';
import { readRepoFile } from '../../_shared/source-files.js';

const LONG = 'vctest-fake-token-0123456789';
const QUOTED = 'vctest fake "quoted" value #1';

describe('secretValues', () => {
  it('reads the file the way util.parseEnv does, and keeps values of 12 characters or more', () => {
    const text = [
      '# a comment',
      `HETZNER_API_TOKEN=${LONG}`,
      `DOCKER_HUB_TOKEN='${QUOTED}'`,
      'ELEVEN_CHAR_SECRET=abcdefghijk',
      'TWELVE_CHAR_SECRET=abcdefghijkl',
      'EMPTY_PASSWORD=',
    ].join('\n');
    const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
    expect(secretValues(text).sort(byKey)).toEqual(
      [
        { key: 'HETZNER_API_TOKEN', value: LONG },
        { key: 'DOCKER_HUB_TOKEN', value: QUOTED },
        { key: 'TWELVE_CHAR_SECRET', value: 'abcdefghijkl' },
      ].sort(byKey),
    );
    expect(MIN_VALUE_LENGTH).toBe(12);
  });

  it('keeps only keys whose names mark a credential: public values are never looked for', () => {
    const text = [
      `VULTR_ACCESS_KEY=${LONG}-a`,
      `LINODE_STORAGE_SECRET_KEY=${LONG}-b`,
      `STATE_PASSPHRASE=${LONG}-c`,
      `DEPLOY_PRIVATE=${LONG}-d`,
      `GCP_CREDENTIALS=${LONG}-e`,
      `basic_auth_header=${LONG}-f`,
      `GITHUB_PAT=${LONG}-g`,
      `PAT=${LONG}-h`,
      `DB_PASSWORD=${LONG}-i`,
      `DOCKER_HUB_USERNAME=${LONG}-j`,
      `VC_E2E_STATE_BUCKET=${LONG}-k`,
      `SCALEWAY_STORAGE_REGION=${LONG}-l`,
      `E2E_DOMAIN_PATH=${LONG}-m`,
      `PATTERN=${LONG}-n`,
    ].join('\n');
    // parseEnv's key order is not the file's, so compare as sets.
    expect(
      secretValues(text)
        .map((v) => v.key)
        .sort(),
    ).toEqual(
      [
        'VULTR_ACCESS_KEY',
        'LINODE_STORAGE_SECRET_KEY',
        'STATE_PASSPHRASE',
        'DEPLOY_PRIVATE',
        'GCP_CREDENTIALS',
        'basic_auth_header',
        'GITHUB_PAT',
        'PAT',
        'DB_PASSWORD',
      ].sort(),
    );
    expect(CREDENTIAL_KEY.test('github_pat_rw')).toBe(true);
    expect(CREDENTIAL_KEY.test('KUBECONFIG_PATH')).toBe(false);
  });

  it('uses the one dotenv dialect, never its own parser', () => {
    const source = readRepoFile('scripts', 'check-env-e2e-leak.js');
    expect(source).toContain("import { parseDotenv } from '../src/lib/dotenv.js';");
    expect(source).not.toMatch(/\.split\(['"]=['"]\)|indexOf\(['"]=['"]\)/);
  });
});

describe('findLeaks', () => {
  const values = [
    { key: 'A_TOKEN', value: LONG },
    { key: 'B_SECRET', value: QUOTED },
  ];

  it('names each key and file holding a value, text or binary', () => {
    const files = [
      { path: 'clean.ts', content: Buffer.from('nothing here') },
      { path: 'fixture.ts', content: Buffer.from(`const t = "${LONG}";`) },
      {
        path: 'blob.bin',
        content: Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(QUOTED), Buffer.from([255])]),
      },
      { path: 'both.md', content: Buffer.from(`${QUOTED}\n${LONG}`) },
    ];
    expect(findLeaks(values, files)).toEqual([
      { key: 'A_TOKEN', path: 'fixture.ts' },
      { key: 'B_SECRET', path: 'blob.bin' },
      { key: 'A_TOKEN', path: 'both.md' },
      { key: 'B_SECRET', path: 'both.md' },
    ]);
  });

  it('a part of a value is not a leak', () => {
    const files = [{ path: 'x.ts', content: Buffer.from(LONG.slice(0, -1)) }];
    expect(findLeaks(values, files)).toEqual([]);
  });
});

describe('leakMessage', () => {
  it('names the key and the file, says what to do, and never prints a value', () => {
    const leaks = [
      { key: 'A_TOKEN', path: 'tests/fixture.ts' },
      { key: 'B_SECRET', path: 'docs/notes.md' },
    ];
    const message = leakMessage(leaks);
    expect(message).toBe(
      [
        'commit stopped: a credential from tests/.env.e2e is in a file git tracks or is about to commit.',
        '  A_TOKEN is in tests/fixture.ts',
        '  B_SECRET is in docs/notes.md',
        'take the value out of each file (and unstage it), so a credential never reaches a commit.',
        'a credential here is a value of 12 or more characters under a key naming a token, secret,',
        'key, password, passphrase, private key, credential, auth or pat. the values are never printed.',
      ].join('\n'),
    );
    expect(message).not.toContain(LONG);
    expect(message).not.toContain(QUOTED);
    // The house copy rules: no em or en dash.
    expect(message).not.toMatch(/[–—]/);
  });
});

describe('the pre-commit hook', () => {
  const hook = readRepoFile('git-hooks', 'pre-commit');
  const check = hook.search(
    /^node "\$\(git rev-parse --show-toplevel\)\/scripts\/check-env-e2e-leak\.js" \|\| exit 1$/m,
  );

  it('runs the check and stops the commit when it fails', () => {
    expect(check).toBeGreaterThan(-1);
  });

  it('runs it after the CI guard (CI has no env file) and before the slow gates', () => {
    expect(hook.search(/if\s+\[\s+-n\s+"\$CI"\s+\]/)).toBeLessThan(check);
    expect(check).toBeLessThan(hook.search(/^\s*pnpm\s+lint/m));
  });
});
