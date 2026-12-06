/**
 * Census: every path into the CLI's per-user state directory goes through
 * carbon8Home() (src/lib/carbon8-home.js), never a home dir joined to
 * '.carbon8' by hand.
 *
 * The test tiers give each test file its own CARBON8_HOME, and CLI
 * children inherit it. A path built from homedir() or $HOME ignores it, so
 * tests write the developer's real ~/.carbon8 again: one laptop had 751
 * deploy logs and 614 registry entries from test runs before the override.
 *
 * Walks the CLI's sources, the e2e harness and scripts/. The project-local
 * `<project>/.carbon8/` (deploy keys, kubeconfigs, deploy state) is a
 * different directory and is not flagged: it is never built from a home dir.
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { carbon8Home } from '../../../src/lib/carbon8-home.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

const HELPER = 'src/lib/carbon8-home.js';

const files = execFileSync(
  'git',
  ['ls-files', 'src/*.js', 'src/**/*.js', 'scripts/*.js', 'scripts/**/*.js', 'tests/e2e/**/*.ts'],
  { cwd: REPO_ROOT, encoding: 'utf-8' },
)
  .split('\n')
  .filter(Boolean);

/** Block and line comments out, so prose naming ~/.carbon8 is not flagged. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

// A home dir, then within one expression a '.carbon8' path segment (not
// '.carbon8.json', the project config file).
const HOME_THEN_DIR =
  /(?:homedir\(\)|env\.HOME\b|env\.USERPROFILE\b)[^;]{0,160}?['"`/]\.carbon8(?![.\w-])/;

function offenders(): string[] {
  return files.filter((f) => f !== HELPER).filter((f) => HOME_THEN_DIR.test(code(readRepoFile(f))));
}

describe('carbon8 home census', () => {
  it('builds no path into ~/.carbon8 outside carbon8Home()', () => {
    expect(offenders()).toEqual([]);
  });

  it('walks the sources that write there (not vacuous)', () => {
    const users = files.filter((f) => readRepoFile(f).includes('carbon8Home('));
    // deploy logs, registry, Pulumi state, ssh mux, uplink lock, fingerprint
    // key, telemetry, update check, volume ledger, diagnose, e2e logs.
    expect(users.length).toBeGreaterThanOrEqual(12);
    expect(files.length).toBeGreaterThan(300);
  });

  it('flags the shapes it exists for', () => {
    const flagged = (s: string) => HOME_THEN_DIR.test(code(s));
    expect(flagged("join(homedir(), '.carbon8', 'logs')")).toBe(true);
    expect(flagged("join(\n  homedir(),\n  '.carbon8',\n)")).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: sample source text fed to the regex, the shape deploy.js had
    expect(flagged('`${process.env.HOME}/.carbon8/logs/`')).toBe(true);
    expect(flagged("join(homedir(), '.cache', 'puppeteer')")).toBe(false);
    expect(flagged("join(cwd, '.carbon8', 'known_hosts')")).toBe(false);
    expect(flagged("join(homedir(), '.carbon8.json')")).toBe(false);
    expect(flagged("// state lives in join(homedir(), '.carbon8')")).toBe(false);
  });

  it('follows CARBON8_HOME, and is ~/.carbon8 without it', () => {
    const saved = process.env.CARBON8_HOME;
    try {
      process.env.CARBON8_HOME = '/somewhere/else';
      expect(carbon8Home()).toBe('/somewhere/else');
      delete process.env.CARBON8_HOME;
      expect(carbon8Home()).toBe(join(homedir(), '.carbon8'));
    } finally {
      process.env.CARBON8_HOME = saved;
    }
  });

  it('is set per test file, so nothing here reaches the real one', () => {
    expect(process.env.CARBON8_HOME).toBeTruthy();
    expect(carbon8Home()).not.toBe(join(homedir(), '.carbon8'));
  });
});
