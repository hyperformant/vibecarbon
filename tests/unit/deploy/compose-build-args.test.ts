/**
 * Unit tests for collectComposeBuildArgs + buildArgFlags.
 *
 * Verifies that VITE_* values flow through from .env.local into docker
 * --build-arg flags, with VITE_PROJECT_NAME rewritten for production.
 * Regression for vibecarbon.com 2026-05-19 where the browser bundle shipped
 * with empty VITE_* values.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildArgFlags,
  collectComposeBuildArgs,
} from '../../../src/lib/deploy/compose/build-args.js';
import { createTempDir } from '../../_shared/temp-dir.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = createTempDir('vc-build-args-');
});

function writeEnvLocal(content: string) {
  writeFileSync(join(tmpDir, '.env.local'), content);
}

describe('collectComposeBuildArgs', () => {
  it('returns an empty object when no .env.local exists', () => {
    expect(collectComposeBuildArgs(tmpDir)).toEqual({});
  });

  it('picks up only VITE_* keys from .env.local', () => {
    writeEnvLocal(
      [
        'VITE_PROJECT_NAME="my-app"',
        'VITE_GITHUB_REPO_URL="my-app.com"',
        'VITE_ADMIN_EMAIL="admin@my-app.com"',
        'SITE_URL="http://localhost:3000"', // not VITE_, must be excluded
        'DB_PASSWORD="secret"', // not VITE_, must be excluded
      ].join('\n'),
    );
    const args = collectComposeBuildArgs(tmpDir);
    expect(args).toEqual({
      VITE_PROJECT_NAME: 'my-app',
      VITE_GITHUB_REPO_URL: 'my-app.com',
      VITE_ADMIN_EMAIL: 'admin@my-app.com',
    });
    expect(args).not.toHaveProperty('SITE_URL');
    expect(args).not.toHaveProperty('DB_PASSWORD');
  });

  // One image serves every environment of a project, so nothing that differs
  // per environment is a build arg: the app fills its public origin and
  // analytics in at request time (carbon/src/server/lib/client-settings.ts).
  // Two environments on two domains once both showed the last one's address.
  it('takes no domain: the same args for every environment', () => {
    writeEnvLocal('VITE_PROJECT_NAME="x"\nSITE_URL="https://staging.example.com"');
    const staging = collectComposeBuildArgs(tmpDir, {
      projectName: 'x',
      domain: 'staging.example.com',
    } as { projectName: string });
    const production = collectComposeBuildArgs(tmpDir, {
      projectName: 'x',
      domain: 'example.com',
    } as { projectName: string });
    expect(staging).toEqual({ VITE_PROJECT_NAME: 'x' });
    expect(production).toEqual(staging);
  });

  it('never collects the analytics settings, which the server reads at runtime', () => {
    writeFileSync(join(tmpDir, '.env'), 'PLAUSIBLE_DOMAIN="example.com"\n');
    writeEnvLocal('PLAUSIBLE_SCRIPT_URL="https://plausible.io/js/script.js"\n');
    expect(collectComposeBuildArgs(tmpDir)).toEqual({});
  });

  it('overrides VITE_PROJECT_NAME with the deploy projectName', () => {
    writeEnvLocal('VITE_PROJECT_NAME="dev-local"');
    const args = collectComposeBuildArgs(tmpDir, { projectName: 'my-real-project' });
    expect(args.VITE_PROJECT_NAME).toBe('my-real-project');
  });

  it('passes other VITE_* values through unchanged in prod context', () => {
    writeEnvLocal(
      ['VITE_PROJECT_DISPLAY_NAME="My App"', 'VITE_GITHUB_REPO_URL="myapp.com"'].join('\n'),
    );
    const args = collectComposeBuildArgs(tmpDir, { projectName: 'proj' });
    expect(args.VITE_PROJECT_DISPLAY_NAME).toBe('My App');
    expect(args.VITE_GITHUB_REPO_URL).toBe('myapp.com');
  });

  // Which add-ons are on is the app server's runtime answer, the same for
  // every build (carbon/src/server/routes/_internal/services-status.ts).
  it('never collects an add-on flag, which the server reads at runtime', () => {
    writeFileSync(join(tmpDir, '.env'), 'OBSERVABILITY_ENABLED="true"\n');
    writeEnvLocal('OBSERVABILITY_ENABLED="true"\nREDIS_ENABLED="true"\n');
    expect(collectComposeBuildArgs(tmpDir)).toEqual({});
  });

  // The client bundle must agree with the server runtime env: bundle.js ships
  // `.env` as the server baseline, so build-time VITE_* values must come from
  // `.env` when it has them. Regression for vibecarbon.com 2026-08-22: an
  // .env.local migrated from another project baked that project's client key
  // into the image while the server ran this project's secret from .env —
  // every browser auth call answered 401.
  it('prefers a non-empty .env value over .env.local for the same VITE_ key', () => {
    writeFileSync(join(tmpDir, '.env'), 'VITE_GITHUB_REPO_URL="prod-anon-jwt"\n');
    writeEnvLocal('VITE_GITHUB_REPO_URL="old-project-anon-jwt"\n');
    const args = collectComposeBuildArgs(tmpDir);
    expect(args.VITE_GITHUB_REPO_URL).toBe('prod-anon-jwt');
  });

  it('falls back to .env.local for VITE_ keys empty or missing in .env', () => {
    writeFileSync(
      join(tmpDir, '.env'),
      ['VITE_GITHUB_REPO_URL=""', 'VITE_PROJECT_NAME="my-app"'].join('\n'),
    );
    writeEnvLocal(
      ['VITE_GITHUB_REPO_URL="local-anon-jwt"', 'VITE_ADMIN_EMAIL="a@b.co"'].join('\n'),
    );
    const args = collectComposeBuildArgs(tmpDir);
    expect(args.VITE_GITHUB_REPO_URL).toBe('local-anon-jwt'); // empty in .env
    expect(args.VITE_ADMIN_EMAIL).toBe('a@b.co'); // missing from .env
    expect(args.VITE_PROJECT_NAME).toBe('my-app');
  });

  it('collects VITE_ keys from .env alone when no .env.local exists', () => {
    writeFileSync(join(tmpDir, '.env'), 'VITE_GITHUB_REPO_URL="prod-anon-jwt"\n');
    const args = collectComposeBuildArgs(tmpDir);
    expect(args.VITE_GITHUB_REPO_URL).toBe('prod-anon-jwt');
  });
});

describe('buildArgFlags', () => {
  it('flattens a dict into alternating --build-arg / K=V tokens', () => {
    const flags = buildArgFlags({
      VITE_GITHUB_REPO_URL: 'https://github.com/o/r',
      VITE_PROJECT_NAME: 'proj',
    });
    expect(flags).toEqual([
      '--build-arg',
      'VITE_GITHUB_REPO_URL=https://github.com/o/r',
      '--build-arg',
      'VITE_PROJECT_NAME=proj',
    ]);
  });

  it('skips empty/undefined/null values (avoids passing literal empty ARGs)', () => {
    const flags = buildArgFlags({
      VITE_GOOD: 'present',
      VITE_EMPTY: '',
      // @ts-expect-error - testing defensive runtime behavior on bad inputs
      VITE_NULL: null,
      // @ts-expect-error - same
      VITE_UNDEF: undefined,
    });
    expect(flags).toEqual(['--build-arg', 'VITE_GOOD=present']);
  });

  it('returns an empty array for an empty dict', () => {
    expect(buildArgFlags({})).toEqual([]);
  });
});
