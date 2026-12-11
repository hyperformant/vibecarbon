import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseDotenv } from '../../../src/lib/dotenv.js';
import { setComposeProjectName, setPortOffset } from '../../../src/up.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * DEV_PORT_OFFSET is written with formatDotenvLine: an offset is
 * bare-alphabet, so the on-disk form is `DEV_PORT_OFFSET=100`, and the match
 * is the WHOLE existing line whatever its quoting (`create` writes `=0`,
 * older files hold `="0"`), never a second copy of the key.
 */
describe('setPortOffset', () => {
  let dir: string;
  beforeEach(() => {
    dir = createTempDir('vc-portoffset-');
  });

  const envLocal = () => readFileSync(join(dir, '.env.local'), 'utf-8');

  it('writes the offset into a fresh .env.local', () => {
    setPortOffset(100, dir);
    expect(envLocal()).toMatch(/^DEV_PORT_OFFSET=100$/m);
  });

  it('updates the key on subsequent calls', () => {
    setPortOffset(100, dir);
    setPortOffset(200, dir);
    const content = envLocal();
    expect(content).toMatch(/^DEV_PORT_OFFSET=200$/m);
    expect(content).not.toContain('100');
  });

  /** Every line holding the key, in file order. */
  const offsetLines = (content: string) =>
    content.split('\n').filter((l) => /^DEV_PORT_OFFSET=/.test(l));

  it('replaces the bare line create writes (no duplicate key, no reader disagreement)', () => {
    writeFileSync(
      join(dir, '.env.local'),
      '# from create\nPROJECT_NAME=my-app\nDEV_PORT_OFFSET=0\nNODE_ENV=development\n',
    );
    setPortOffset(100, dir);
    const content = envLocal();
    expect(offsetLines(content)).toEqual(['DEV_PORT_OFFSET=100']);
    expect(parseDotenv(content)).toEqual({
      PROJECT_NAME: 'my-app',
      DEV_PORT_OFFSET: '100',
      NODE_ENV: 'development',
    });
  });

  it('replaces the double-quoted line older files hold', () => {
    writeFileSync(join(dir, '.env.local'), 'DEV_PORT_OFFSET="0"\nKEEP="me"\n');
    setPortOffset(100, dir);
    const content = envLocal();
    expect(offsetLines(content)).toEqual(['DEV_PORT_OFFSET=100']);
    expect(parseDotenv(content)).toEqual({ DEV_PORT_OFFSET: '100', KEEP: 'me' });
  });

  it('creates .env.local with the comment line and the key when the file is missing', () => {
    expect(existsSync(join(dir, '.env.local'))).toBe(false);
    setPortOffset(100, dir);
    const content = envLocal();
    expect(content).toBe(
      '# Port offset (set by carbon8 up to avoid conflicts)\nDEV_PORT_OFFSET=100\n',
    );
    expect(parseDotenv(content)).toEqual({ DEV_PORT_OFFSET: '100' });
  });
});

describe('setComposeProjectName', () => {
  let dir: string;
  beforeEach(() => {
    dir = createTempDir('vc-composename-');
  });

  it('replaces a hand-edited `export` form instead of duplicating the key', () => {
    writeFileSync(join(dir, '.env'), 'A=1\nexport COMPOSE_PROJECT_NAME=old\nB=2\n');
    setComposeProjectName('yippy', dir);
    const raw = readFileSync(join(dir, '.env'), 'utf-8');
    expect(raw.match(/COMPOSE_PROJECT_NAME/g)).toHaveLength(1);
    expect(parseDotenv(raw).COMPOSE_PROJECT_NAME).toBe('yippy');
  });

  it('replaces an indented plain line too', () => {
    writeFileSync(join(dir, '.env'), '  COMPOSE_PROJECT_NAME = old\n');
    setComposeProjectName('yippy', dir);
    const raw = readFileSync(join(dir, '.env'), 'utf-8');
    expect(raw.match(/COMPOSE_PROJECT_NAME/g)).toHaveLength(1);
    expect(parseDotenv(raw).COMPOSE_PROJECT_NAME).toBe('yippy');
  });
});
