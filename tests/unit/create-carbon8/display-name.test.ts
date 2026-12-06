import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateEnvLocal, PLACEHOLDERS, TEMPLATE_DIR } from '../../../src/create.js';
import { getFilePolicy } from '../../../src/lib/upgrade-policy.js';
import { sourceFiles } from '../../_shared/source-files.js';

const baseVariables = {
  PROJECT_NAME: 'my-cool-app',
  PROJECT_DISPLAY_NAME: 'My Cool App',
  DB_PASSWORD: 'db-pass',
  JWT_SECRET: 'jwt-secret',
  REPL_PASSWORD: 'repl-pass',
  SITE_URL: 'http://localhost:5173',
  ADMIN_EMAIL: 'admin@example.com',
  ADMIN_PASSWORD: 'admin-pass',
  ADMIN_PASSWORD_HASH: '',
};

describe('PROJECT_DISPLAY_NAME placeholder', () => {
  it('is registered for creation-time substitution', () => {
    expect(PLACEHOLDERS.PROJECT_DISPLAY_NAME).toBe('{{PROJECT_DISPLAY_NAME}}');
  });
});

describe('generateEnvLocal display name', () => {
  it('records PROJECT_DISPLAY_NAME so upgrade can reconstruct it', () => {
    const env = generateEnvLocal('my-cool-app', baseVariables);
    // Spaces, no `"` `\` `$`: the portable grammar picks the double-quoted form.
    expect(env).toMatch(/^PROJECT_DISPLAY_NAME="My Cool App"$/m);
  });

  it('uses the display name, not the slug, as the SMTP sender name', () => {
    const env = generateEnvLocal('my-cool-app', baseVariables);
    expect(env).toMatch(/^SMTP_SENDER_NAME="My Cool App"$/m);
    expect(env).not.toMatch(/SMTP_SENDER_NAME=my-cool-app/);
  });
});

describe('upgrade-managed files never carry {{PROJECT_DISPLAY_NAME}}', () => {
  // Upgrade re-substitutes placeholders into safe/merge files using values
  // reconstructed from the project's .env.local. Legacy projects have no
  // PROJECT_DISPLAY_NAME recorded there, so the value comes from the
  // titleize fallback (resolveDisplayName) — fine for display, but nothing
  // end-to-end exercises delivering this placeholder through upgrade today.
  // If you add {{PROJECT_DISPLAY_NAME}} to an upgrade-managed template file,
  // this test forces you to add that end-to-end legacy-upgrade coverage.
  it('no safe/merge template file contains the placeholder', () => {
    const offenders: string[] = [];
    for (const full of sourceFiles(TEMPLATE_DIR, { skip: ['node_modules', '.git'] })) {
      const rel = relative(TEMPLATE_DIR, full);
      if (getFilePolicy(rel) === 'never') continue;
      let content: string;
      try {
        content = readFileSync(full, 'utf-8');
      } catch {
        continue;
      }
      if (content.includes('{{PROJECT_DISPLAY_NAME}}')) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});

// `create` writes the same keys to both files. Only the header differs: it
// says what each file is for (`.env` ships, `.env.local` is this machine).
describe('generateEnvLocal: each file says what it is for', () => {
  const body = (text: string) => text.split('\n').filter((line) => !line.startsWith('#'));

  it('.env says a deploy ships it', () => {
    const env = generateEnvLocal('my-cool-app', baseVariables, '.env');
    expect(env).toContain(
      '# .env is what a deploy ships, in every mode. Docker Compose reads it too.',
    );
    expect(env).not.toContain('.env.local is this machine');
  });

  it('.env.local says it is this machine and never ships', () => {
    const local = generateEnvLocal('my-cool-app', baseVariables, '.env.local');
    expect(local).toContain(
      '# .env.local is this machine: local dev reads it, and your provider\n# credentials go here. No deploy ships it.',
    );
    expect(local).not.toContain('is what a deploy ships');
    expect(generateEnvLocal('my-cool-app', baseVariables)).toBe(local);
  });

  it('the two hold the same keys and values', () => {
    expect(body(generateEnvLocal('my-cool-app', baseVariables, '.env'))).toEqual(
      body(generateEnvLocal('my-cool-app', baseVariables, '.env.local')),
    );
  });
});
