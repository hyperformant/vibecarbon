import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { oauthCallbackUrl } from '../../../src/configure.js';
import { parseDotenv } from '../../../src/lib/dotenv.js';
import { betterAuthUpgradeNote, ensureBetterAuthSecret } from '../../../src/upgrade.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * BETTER_AUTH_SECRET signs the app's sessions (auth runs inside the app).
 * The app refuses to start in production without it (docker-compose.prod.yml
 * `:?`, env.ts min 32), so `create` writes one and `upgrade` gives one to a
 * project whose env files lack a usable one.
 */
describe('BETTER_AUTH_SECRET reaches every project', () => {
  const project = (line: string | null) => {
    const dir = createTempDir('vc-bas-');
    const body = `PROJECT_NAME=demo\n${line ? `${line}\n` : ''}`;
    writeFileSync(join(dir, '.env.local'), body);
    writeFileSync(join(dir, '.env'), body);
    return dir;
  };
  const secretIn = (dir: string, file: string) =>
    parseDotenv(readFileSync(join(dir, file), 'utf-8')).BETTER_AUTH_SECRET ?? '';

  it('upgrade writes one to BOTH .env.local and .env when it is missing', () => {
    const dir = project(null);
    expect(ensureBetterAuthSecret(dir)).toBe('generated');
    const local = secretIn(dir, '.env.local');
    expect(local.length).toBe(64);
    // .env is the file a deploy ships; the prod overlay requires it there.
    expect(secretIn(dir, '.env')).toBe(local);
  });

  it('replaces one too short for the app (min 32)', () => {
    const dir = project('BETTER_AUTH_SECRET=short');
    expect(ensureBetterAuthSecret(dir)).toBe('generated');
    expect(secretIn(dir, '.env.local').length).toBe(64);
  });

  it('never rotates a valid one (that would sign everyone out)', () => {
    const existing = 'k'.repeat(40);
    const dir = project(`BETTER_AUTH_SECRET=${existing}`);
    expect(ensureBetterAuthSecret(dir)).toBeNull();
    expect(secretIn(dir, '.env.local')).toBe(existing);
    expect(secretIn(dir, '.env')).toBe(existing);
  });

  it('heals .env from a valid .env.local key (the deploy ships .env)', () => {
    const existing = 'L'.repeat(48);
    const dir = createTempDir('vc-bas-');
    writeFileSync(join(dir, '.env.local'), `BETTER_AUTH_SECRET=${existing}\n`);
    writeFileSync(join(dir, '.env'), 'PROJECT_NAME=demo\n');
    expect(ensureBetterAuthSecret(dir)).toBe('copied');
    expect(secretIn(dir, '.env')).toBe(existing);
    expect(secretIn(dir, '.env.local')).toBe(existing);
  });

  it('heals .env.local from a valid .env key instead of rotating it', () => {
    const existing = 'E'.repeat(48);
    const dir = createTempDir('vc-bas-');
    writeFileSync(join(dir, '.env.local'), 'PROJECT_NAME=demo\n');
    writeFileSync(join(dir, '.env'), `BETTER_AUTH_SECRET=${existing}\n`);
    expect(ensureBetterAuthSecret(dir)).toBe('copied');
    expect(secretIn(dir, '.env.local')).toBe(existing);
    expect(secretIn(dir, '.env')).toBe(existing);
  });

  it('writes nothing under -dry', () => {
    const dir = project(null);
    expect(ensureBetterAuthSecret(dir, { dryRun: true })).toBe('generated');
    expect(secretIn(dir, '.env.local')).toBe('');
  });
});

describe('upgrade says what it did with the key, and nothing about the database', () => {
  it('a generated key: one line, with no advice to rebuild anything', () => {
    expect(betterAuthUpgradeNote('generated', { dryRun: false })).toBe(
      'Added BETTER_AUTH_SECRET to .env.local and .env',
    );
    expect(betterAuthUpgradeNote('generated', { dryRun: true })).toBe(
      'Would add BETTER_AUTH_SECRET to .env.local and .env',
    );
  });

  it('a copied key says which way it went', () => {
    expect(betterAuthUpgradeNote('copied', { dryRun: false })).toContain(
      'Copied BETTER_AUTH_SECRET into the .env file that lacked it',
    );
  });

  it('nothing to say when the key was already in place', () => {
    expect(betterAuthUpgradeNote(null, { dryRun: false })).toBeNull();
  });
});

describe('configure shows the OAuth redirect URI the app serves', () => {
  it('uses the deployed domain when there is one', () => {
    expect(
      oauthCallbackUrl(
        { SITE_URL: 'http://localhost:5173' },
        { domain: 'app.example.com' },
        'google',
      ),
    ).toBe('https://app.example.com/api/auth/callback/google');
  });

  it('falls back to SITE_URL before a deploy, and to a placeholder without one', () => {
    expect(oauthCallbackUrl({ SITE_URL: 'http://localhost:5173/' }, {}, 'microsoft')).toBe(
      'http://localhost:5173/api/auth/callback/microsoft',
    );
    expect(oauthCallbackUrl({}, undefined, 'google')).toBe('<SITE_URL>/api/auth/callback/google');
  });
});
