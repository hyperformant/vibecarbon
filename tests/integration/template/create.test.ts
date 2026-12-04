import { execFileSync, execSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDotenv } from '../../../src/lib/dotenv.js';
import { buildGitAddArgv, validateGitignore } from '../../../src/lib/project.js';
import { statePassphraseFingerprint } from '../../../src/lib/state-passphrase.js';
// Shared scrub for test-spawned git (GIT_DIR hook-leak class — see the
// module doc in _shared/git-env.ts; this file's local copy converged there
// after the 2026-07-30 incident showed a second hand-rolled copy drifting).
import { gitScrubbedEnv } from '../../_shared/git-env.js';
// `create` infers the package manager from npm_config_user_agent, which the
// runner sets — see the module doc. Without this the "default options" block
// below tests whatever manager launched vitest, not the customer default.
import { pmScrubbedEnv } from '../../_shared/pm-env.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

describe('create-vibecarbon E2E', () => {
  let tempDir: string;
  const projectName = 'test-e2e-project';

  beforeAll(() => {
    tempDir = createTempDir('vibecarbon-e2e-');
  });

  afterAll(() => {
    cleanupTempDir(tempDir);
  });

  function expectAllowlistCoversTrackedFiles(dir: string) {
    // `vibecarbon configure` makes the first commit from the allowlist when
    // a project has none (create ran without git), then pushes it to a new
    // GitHub repository. A shipped file the allowlist does not name is left
    // out of that push: without tests/ or vitest.config.ts the project's
    // own build workflow, which runs the tests, fails. Derived from what
    // create really commits, so a file added to the template cannot be
    // forgotten here.
    const tracked = execSync('git ls-files', {
      cwd: dir,
      encoding: 'utf-8',
      env: gitScrubbedEnv(),
    })
      .split('\n')
      .filter(Boolean);
    const staged = buildGitAddArgv(dir)
      .slice(3)
      .filter((path) => !path.startsWith(':('));
    const covered = (file: string) =>
      staged.some((path) => (path.endsWith('/') ? file.startsWith(path) : file === path));

    // Tracked by create, deliberately not staged by the allowlist.
    const NOT_STAGED: Record<string, string> = {
      // The allowlist names nothing that starts with .env, so no entry can
      // ever sit one typo away from .env or .env.local. Both examples hold
      // no values, and nothing the CLI or the build workflow does reads them.
      '.env.example': 'no .env name in the allowlist',
      '.env.local.example': 'no .env name in the allowlist',
      // Whether its state passphrase fingerprint is committed decides whose
      // passphrase the project trusts (docs/security.md, "What
      // .vibecarbon.json records"). Committing it stays the operator's act.
      '.vibecarbon.json': "committing the passphrase fingerprint is the operator's decision",
    };

    expect(tracked.filter((file) => !covered(file) && !(file in NOT_STAGED))).toEqual([]);
    // An exemption that create stopped shipping, or that the allowlist now
    // covers, is stale: remove it.
    for (const file of Object.keys(NOT_STAGED)) {
      expect(tracked, `${file} is no longer tracked`).toContain(file);
      expect(covered(file), `${file} is staged now`).toBe(false);
    }
  }

  describe('a state passphrase exported in the shell', () => {
    it('belongs to another project: create makes its own and records that one', () => {
      const other = 'x'.repeat(43);
      // No shell: the path and arguments go to node as they are.
      const out = execFileSync(
        'node',
        [
          join(REPO_ROOT, 'src/cli.js'),
          'create',
          'shell-pass',
          '-y',
          '-admin-email',
          'test@e2e.local',
          '-admin-password',
          'testpass123',
          '-skip-lockfile',
        ],
        {
          cwd: tempDir,
          encoding: 'utf-8',
          timeout: 60000,
          env: { ...pmScrubbedEnv(), VIBECARBON_STATE_PASSPHRASE: other },
        },
      );
      // Says which variable, why, and never the value.
      expect(out).toContain('VIBECARBON_STATE_PASSPHRASE');
      expect(out).toContain('wins over .env.local');
      expect(out).not.toContain(other);
      const dir = join(tempDir, 'shell-pass');
      const value = parseDotenv(
        readFileSync(join(dir, '.env.local'), 'utf-8'),
      ).VIBECARBON_STATE_PASSPHRASE;
      expect(value).toBeDefined();
      expect(value).not.toBe(other);
      expect(
        JSON.parse(readFileSync(join(dir, '.vibecarbon.json'), 'utf-8')).stateEncryption,
      ).toEqual({
        fingerprint: statePassphraseFingerprint(value as string),
      });
    }, 60000);
  });

  describe('project creation with default options', () => {
    const projectDir = () => join(tempDir, projectName);

    beforeAll(() => {
      // Run create-vibecarbon with -y flag (non-interactive)
      execSync(
        `node ${join(REPO_ROOT, 'src/cli.js')} create ${projectName} -y -admin-email test@e2e.local -admin-password testpass123 -skip-lockfile`,
        {
          cwd: tempDir,
          encoding: 'utf-8',
          timeout: 60000,
          env: pmScrubbedEnv(),
        },
      );
    }, 60000);

    it('creates project directory', () => {
      expect(existsSync(projectDir())).toBe(true);
    });

    it('the staging allowlist covers every file the initial commit tracks (npm)', () => {
      expectAllowlistCoversTrackedFiles(projectDir());
    });

    it('generates package.json', () => {
      expect(existsSync(join(projectDir(), 'package.json'))).toBe(true);
      const pkg = JSON.parse(readFileSync(join(projectDir(), 'package.json'), 'utf-8'));
      // Package name is set from template - verify it exists
      expect(pkg.name).toBeDefined();
      expect(pkg.scripts).toBeDefined();
      expect(pkg.scripts.dev).toBeDefined();
      expect(pkg.scripts.build).toBeDefined();
    });

    it('ships no packageManager pin — at the template or in the default project', () => {
      // Successor to the byte-identical pin guard from PR #213. That guard
      // existed because create.js overwrote the field with the CREATING
      // host's package-manager version, which un-pinned a template whose
      // lockfile and config were pinned somewhere else. The npm-based
      // template resolves that by having nothing to un-pin: npm ships with
      // Node, so the default project is corepack-free by construction.
      //
      // Both halves matter. A pin appearing at the SOURCE would push every
      // generated project through corepack — the extra install step the npm
      // default exists to remove. A pin appearing only in the OUTPUT would
      // mean create.js started inventing one again.
      const templatePkg = JSON.parse(readRepoFile('carbon', 'package.json'));
      expect(templatePkg.packageManager).toBeUndefined();
      const pkg = JSON.parse(readFileSync(join(projectDir(), 'package.json'), 'utf-8'));
      expect(pkg.packageManager).toBeUndefined();
    });

    it('generates all required directories', () => {
      const requiredDirs = [
        'src/server/routes/api',
        'src/server/routes/v1',
        'src/server/lib',
        'src/client/components/auth',
        'src/client/components/ui',
        'src/client/pages',
        'src/client/lib',
        'src/shared',
        'db/migrations',
        'volumes/db',
      ];

      for (const dir of requiredDirs) {
        expect(existsSync(join(projectDir(), dir))).toBe(true);
      }
    });

    it('generates all required config files', () => {
      const requiredFiles = [
        'package.json',
        'tsconfig.json',
        'tsconfig.server.json',
        'vite.config.ts',
        'biome.json',
        'components.json',
        '.env.example',
        '.env.local',
        'Dockerfile',
        'docker-compose.yml',
        'docker-compose.prod.yml',
        'README.md',
      ];

      for (const file of requiredFiles) {
        expect(existsSync(join(projectDir(), file))).toBe(true);
      }
    });

    it('emits biome.json as a ROOT config (standalone project has no parent)', () => {
      // carbon/biome.json ships "root": false (nested under the monorepo root
      // config); a standalone scaffold has no parent, and Biome 2.x would then
      // ignore the config entirely and lint gitignored output. create must flip it.
      const biome = JSON.parse(readFileSync(join(projectDir(), 'biome.json'), 'utf-8'));
      expect(biome.root).toBe(true);
    });

    it('makes the state passphrase in .env.local only and records its fingerprint', () => {
      const local = parseDotenv(readFileSync(join(projectDir(), '.env.local'), 'utf-8'));
      const shipped = parseDotenv(readFileSync(join(projectDir(), '.env'), 'utf-8'));
      const value = local.VIBECARBON_STATE_PASSPHRASE;
      expect(value?.length).toBeGreaterThanOrEqual(43);
      // SECURITY: .env is the file a deploy ships to servers.
      expect(shipped.VIBECARBON_STATE_PASSPHRASE).toBeUndefined();
      const config = readFileSync(join(projectDir(), '.vibecarbon.json'), 'utf-8');
      expect(JSON.parse(config).stateEncryption.fingerprint).toBe(
        statePassphraseFingerprint(value as string),
      );
      // The fingerprint is committed; the passphrase never is.
      expect(config).not.toContain(value as string);
    });

    it('writes config only: the keys create owns, and no state file', () => {
      // The committed file holds what is the same on every machine. State (an
      // environment, an operator address) first appears at a deploy, in
      // .vibecarbon/state.json, so the first commit never carries any.
      const config = JSON.parse(readFileSync(join(projectDir(), '.vibecarbon.json'), 'utf-8'));
      expect(Object.keys(config).sort()).toEqual(
        [
          'projectName',
          'projectId',
          'bucketSalt',
          'stateBucketGeneration',
          'templateVersion',
          'fileChecksums',
          'services',
          'stateEncryption',
        ].sort(),
      );
      expect(existsSync(join(projectDir(), '.vibecarbon', 'state.json'))).toBe(false);
    });

    it('generates .env.local with secrets', () => {
      const envContent = readFileSync(join(projectDir(), '.env.local'), 'utf-8');
      expect(envContent).toContain('BETTER_AUTH_SECRET=');
      expect(envContent).not.toContain('JWT_SECRET');
      expect(envContent).toContain('DB_PASSWORD=');
    });

    it('writes the local-S3 dev vars, agreeing with the Garage service', () => {
      const env = parseDotenv(readFileSync(join(projectDir(), '.env.local'), 'utf-8'));
      expect(env.S3_ENDPOINT).toBe('http://localhost:8333');
      expect(env.S3_REGION).toBe('us-east-1');
      expect(env.S3_BUCKET).toMatch(/-local$/);
      const override = readFileSync(join(projectDir(), 'docker-compose.override.yml'), 'utf-8');
      expect(override).toContain(`GARAGE_DEFAULT_ACCESS_KEY: ${env.S3_ACCESS_KEY}\n`);
      expect(override).toContain(`GARAGE_DEFAULT_SECRET_KEY: ${env.S3_SECRET_KEY}\n`);
      // The Garage config the s3 service mounts is scaffolded.
      expect(readFileSync(join(projectDir(), 'volumes/s3/garage.toml'), 'utf-8')).toContain(
        'replication_factor = 1',
      );
    });

    it('replaces all template placeholders', () => {
      // Check docker-compose.yml for placeholder replacement
      const dockerCompose = readFileSync(join(projectDir(), 'docker-compose.yml'), 'utf-8');
      expect(dockerCompose).not.toContain('{{PROJECT_NAME}}');
      expect(dockerCompose).not.toContain('{{DB_PASSWORD}}');
      expect(dockerCompose).not.toContain('{{JWT_SECRET}}');
      // Verify placeholder replacement happened (actual project name gets embedded)
      expect(dockerCompose.length).toBeGreaterThan(100);
    });

    it('k8s/base/db/statefulset.yaml carries no credentials, only deploy-time placeholders', () => {
      // A password substituted at create time would be a high-entropy secret
      // in a checked-in file, tripping the preflight secret-scan during
      // `vibecarbon deploy`. The db reads its password from vibecarbon-secrets,
      // and the deploy-time placeholders renderK8sBase resolves
      // (src/lib/deploy/k8s/k3s.js) stay unsubstituted.
      const sts = readFileSync(join(projectDir(), 'k8s/base/db/statefulset.yaml'), 'utf-8');
      expect(sts).not.toMatch(/ADMIN_(EMAIL|PASSWORD)|username:|password:/);
      expect(sts).toContain('key: DB_PASSWORD');
      expect(sts).toContain('{{DB_IMAGE}}');
      expect(sts).toContain('{{WALG_S3_PREFIX_BASE}}');
      expect(sts).toContain('{{K8S_STORAGE_CLASS}}');
      // The chart era's files are not scaffolded any more.
      expect(existsSync(join(projectDir(), 'k8s/values'))).toBe(false);
    });

    it('copies binary icon assets byte-identical to the template (no UTF-8 corruption)', () => {
      // copyTemplate() runs a UTF-8 read/replace/write over template files;
      // binary assets must bypass it (isBinaryFile) or PNGs arrive corrupted.
      const templatePublic = join(REPO_ROOT, 'carbon/src/client/public');
      const projectPublic = join(projectDir(), 'src/client/public');
      for (const asset of [
        'favicon.svg',
        'apple-touch-icon.png',
        'icon-192.png',
        'icon-512.png',
        'icon-maskable-512.png',
        'og-image.png',
      ]) {
        const generated = readFileSync(join(projectPublic, asset));
        expect(generated.equals(readFileSync(join(templatePublic, asset))), asset).toBe(true);
      }
      // PNG magic bytes — the corruption mode replaces these with U+FFFD sequences
      const png = readFileSync(join(projectPublic, 'icon-512.png'));
      expect(png.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });

    it('substitutes the display name into site.webmanifest', () => {
      const manifest = JSON.parse(
        readFileSync(join(projectDir(), 'src/client/public/site.webmanifest'), 'utf-8'),
      );
      expect(manifest.name).toBe('Test E2e Project');
      expect(manifest.short_name).toBe('Test E2e Project');
      expect(manifest.icons).toHaveLength(3);
    });

    it('substitutes the derived display name into the browser title', () => {
      const html = readFileSync(join(projectDir(), 'src/client/index.html'), 'utf-8');
      expect(html).toContain('<title>Test E2e Project</title>');
      expect(html).not.toContain('{{PROJECT_DISPLAY_NAME}}');
    });

    it('bakes the display name into the Logo fallback constant', () => {
      const logo = readFileSync(join(projectDir(), 'src/client/components/Logo.tsx'), 'utf-8');
      expect(logo).toContain("'Test E2e Project'");
      expect(logo).not.toContain('{{PROJECT_DISPLAY_NAME}}');
    });

    it('records the display name in .env.local for upgrade reconstruction', () => {
      const envLocal = readFileSync(join(projectDir(), '.env.local'), 'utf-8');
      // Spaces put the display name in the grammar's double-quoted form.
      expect(envLocal).toMatch(/^PROJECT_DISPLAY_NAME="Test E2e Project"$/m);
      expect(envLocal).toMatch(/^SMTP_SENDER_NAME="Test E2e Project"$/m);
    });

    it('links the mobile icon set from index.html', () => {
      const html = readFileSync(join(projectDir(), 'src/client/index.html'), 'utf-8');
      expect(html).toContain('rel="apple-touch-icon"');
      expect(html).toContain('rel="manifest"');
      expect(html).toContain('name="theme-color"');
    });

    it('generates valid TypeScript configuration', () => {
      const tsconfig = JSON.parse(readFileSync(join(projectDir(), 'tsconfig.json'), 'utf-8'));
      expect(tsconfig.compilerOptions).toBeDefined();
      expect(tsconfig.compilerOptions.strict).toBe(true);
    });

    it('generates source files', () => {
      const sourceFiles = [
        'src/server/index.ts',
        'src/server/lib/env.ts',
        'src/server/auth/index.ts',
        'src/server/routes/health.ts',
        'src/client/App.tsx',
        'src/client/main.tsx',
        'src/client/lib/auth-client.ts',
        'src/shared/pricing.ts',
      ];

      for (const file of sourceFiles) {
        expect(existsSync(join(projectDir(), file))).toBe(true);
      }
    });

    it('ships drizzle.config.ts with every file and path it names', () => {
      // AGENTS.md's schema workflow is `npx drizzle-kit generate --name <slug>`,
      // which reads this file. It was missing from the copy list, so the
      // documented command failed in every new project.
      const configPath = join(projectDir(), 'drizzle.config.ts');
      expect(existsSync(configPath)).toBe(true);
      const config = readFileSync(configPath, 'utf-8');
      const relativeImports = [...config.matchAll(/from '(\.[^']+)'/g)].map((m) => m[1]);
      expect(relativeImports).toContain('./src/server/db/port');
      for (const spec of relativeImports) {
        expect(existsSync(join(projectDir(), `${spec}.ts`)), spec).toBe(true);
      }
      expect(config).toContain("schema: './src/server/db/schema.ts'");
      expect(existsSync(join(projectDir(), 'src/server/db/schema.ts'))).toBe(true);
      expect(config).toContain("out: './db/migrations'");
      expect(existsSync(join(projectDir(), 'db/migrations'))).toBe(true);
      // Recorded for upgrade, so a later template change reaches the project.
      const manifest = JSON.parse(readFileSync(join(projectDir(), '.vibecarbon.json'), 'utf-8'));
      expect(Object.keys(manifest.fileChecksums ?? {})).toContain('drizzle.config.ts');
    });

    it('scaffolds the whole migration baseline (SQL + drizzle meta) and the seed file', () => {
      // All of carbon/db/migrations, meta/ included: the app's migrator reads
      // meta/_journal.json, and a scaffold missing a baseline file ships
      // code whose schema never gets created
      // (docs/rca/2026-08-25-migration-drift.md).
      const dir = (root: string) => join(root, 'db/migrations');
      const template = join(REPO_ROOT, 'carbon');
      for (const sub of ['', 'meta']) {
        const want = readdirSync(join(dir(template), sub)).sort();
        expect(want.length).toBeGreaterThan(1);
        expect(readdirSync(join(dir(projectDir()), sub)).sort()).toEqual(want);
      }
      expect(existsSync(join(projectDir(), 'db/seed.sql'))).toBe(true);
    });

    it('leaves the template-only migrations census out of the project', () => {
      expect(
        existsSync(join(projectDir(), 'tests/structural/template-migrations-census.test.ts')),
      ).toBe(false);
      expect(existsSync(join(projectDir(), 'tests/db/addon-init-grants.test.ts'))).toBe(false);
      expect(existsSync(join(projectDir(), 'tests/structural/migrations-drift.test.ts'))).toBe(
        true,
      );
    });

    it('ships the test-seed scaffolding (tiered vitest setup + helpers)', () => {
      // The seed gives test-maintainer a fixed shape to mimic and the
      // user a day-1 safety net. If any of these go missing the agent's
      // output gets idiosyncratic in every new project.
      const requiredTestFiles = [
        'vitest.config.ts',
        'tsconfig.test.json',
        'TESTING.md',
        'tests/_helpers/app.ts',
        'tests/_helpers/env.ts',
        'tests/_helpers/factories.ts',
        'tests/_helpers/setup-rtl.ts',
        'tests/_helpers/setup-integration.ts',
        'tests/unit/shared/pricing.test.ts',
        'tests/unit/client/utils.test.ts',
        'tests/structural/i18n-parity.test.ts',
        'tests/component/ErrorBoundary.test.tsx',
        'tests/component/use-auth-settings.test.tsx',
        'tests/integration/server/routes/health.test.ts',
        'tests/integration/server/routes/contact.test.ts',
      ];

      for (const file of requiredTestFiles) {
        expect(existsSync(join(projectDir(), file)), `missing ${file}`).toBe(true);
      }
    });

    it('does not leave the original i18n-parity test in src/', () => {
      // Moved to tests/structural/. Leaving it in src/ would double-run
      // and confuse the structural-vs-unit pattern.
      expect(existsSync(join(projectDir(), 'src/client/locales/i18n-parity.test.ts'))).toBe(false);
    });

    it('wires test:* scripts in package.json', () => {
      const pkg = JSON.parse(readFileSync(join(projectDir(), 'package.json'), 'utf-8'));
      expect(pkg.scripts['test:unit']).toBe('vitest run --project unit');
      expect(pkg.scripts['test:component']).toBe('vitest run --project component');
      expect(pkg.scripts['test:integration']).toBe('vitest run --project integration');
      expect(pkg.scripts['test:coverage']).toBe('vitest run --coverage');
      expect(pkg.scripts['test:prepush']).toContain('test:unit');
      expect(pkg.scripts['test:prepush']).toContain('test:component');
      expect(pkg.scripts['test:prepush']).toContain('test:integration');
    });

    it('declares the RTL + coverage devDependencies', () => {
      const pkg = JSON.parse(readFileSync(join(projectDir(), 'package.json'), 'utf-8'));
      const required = [
        '@testing-library/react',
        '@testing-library/jest-dom',
        '@testing-library/user-event',
        '@vitest/coverage-v8',
        'jsdom',
      ];
      for (const dep of required) {
        expect(pkg.devDependencies?.[dep], `missing devDep ${dep}`).toBeDefined();
      }
    });

    it('ships the Claude Code agent team the hooks and AGENTS.md promise', () => {
      // The definitions used to be read from the CLI repo's own
      // .claude/agents/, which package.json `files` does not publish — so an
      // installed vibecarbon produced a project with gate hooks and an
      // "Agent Orchestration" doc section for a team that was not on disk.
      // They now come from carbon/.claude/agents/, which ships.
      const agents = [
        'backend-engineer',
        'frontend-engineer',
        'lead-coordinator',
        'security-reviewer',
        'test-maintainer',
      ];
      for (const agent of agents) {
        const path = join(projectDir(), '.claude', 'agents', `${agent}.md`);
        expect(existsSync(path), `missing .claude/agents/${agent}.md`).toBe(true);
        expect(readFileSync(path, 'utf-8')).toMatch(new RegExp(`^name: ${agent}$`, 'm'));
      }
      // The e2e-perf-optimizer reads the CLI's real-infra metrics db; a
      // generated app has no such tier.
      expect(existsSync(join(projectDir(), '.claude/agents/e2e-perf-optimizer.md'))).toBe(false);
      // The hooks and settings that gate them ship alongside.
      expect(existsSync(join(projectDir(), '.claude/settings.json'))).toBe(true);
      expect(existsSync(join(projectDir(), '.claude/hooks/teammate-idle-gate.sh'))).toBe(true);
      expect(existsSync(join(projectDir(), '.claude/hooks/task-completed-gate.sh'))).toBe(true);
      // The hooks that keep a project's worktrees and default branch tidy
      // ship, run, and are executable. Never run them here.
      const settings = readFileSync(join(projectDir(), '.claude/settings.json'), 'utf-8');
      for (const script of ['clean-merged.sh', 'ff-main.sh']) {
        const path = join(projectDir(), '.claude/hooks', script);
        expect(existsSync(path), `missing .claude/hooks/${script}`).toBe(true);
        expect(statSync(path).mode & 0o111, `${script} is not executable`).not.toBe(0);
        expect(settings, `settings.json does not run ${script}`).toContain(
          `.claude/hooks/${script}`,
        );
      }
    });

    it('ships the compose TLS snapshot script, executable (compose-backup.sh runs it)', () => {
      const path = join(projectDir(), 'backup/tls-snapshot.sh');
      expect(existsSync(path), 'missing backup/tls-snapshot.sh').toBe(true);
      expect(statSync(path).mode & 0o111, 'tls-snapshot.sh is not executable').not.toBe(0);
    });
  });

  describe('project creation initializes git by default', () => {
    const gitProject = 'test-e2e-git-hooks';
    const projectDir = () => join(tempDir, gitProject);

    beforeAll(() => {
      const result = spawnSync(
        'node',
        [
          join(REPO_ROOT, 'src/cli.js'),
          'create',
          gitProject,
          '-y',
          '-admin-email',
          'test@e2e.local',
          '-admin-password',
          'testpass123',
          '-skip-lockfile',
        ],
        { cwd: tempDir, encoding: 'utf-8', timeout: 60000 },
      );
      if (result.status !== 0) {
        throw new Error(`create failed: ${result.stderr || result.stdout}`);
      }
    }, 60000);

    it('creates a .git directory at the project root', () => {
      expect(existsSync(join(projectDir(), '.git'))).toBe(true);
    });

    it('installs an executable pre-commit hook (lint + secret scan)', () => {
      const hookPath = join(projectDir(), '.git/hooks/pre-commit');
      expect(existsSync(hookPath)).toBe(true);
      const content = readFileSync(hookPath, 'utf-8');
      expect(content).toContain('lint');
      expect(content).toContain('secret-scan');
      // Lint steps aside while node_modules is absent, which it is after a
      // plain create (src/lib/project-hooks.js; its unit test runs the hook).
      expect(content.indexOf('if [ -d node_modules ]; then')).toBeGreaterThan(-1);
      expect(content.indexOf('if [ -d node_modules ]; then')).toBeLessThan(
        content.indexOf(' lint\n'),
      );
      expect(statSync(hookPath).mode & 0o111).not.toBe(0);
    });

    it('ships the scanner with its rule module, and it refuses a provider token', () => {
      // The scanner imports scripts/lib/secret-scan-rules.js: shipped without
      // it, every commit in the project would fail on a missing module.
      expect(existsSync(join(projectDir(), 'scripts/secret-scan.mjs'))).toBe(true);
      expect(existsSync(join(projectDir(), 'scripts/lib/secret-scan-rules.js'))).toBe(true);
      // An obviously fake token, assembled here; never issued by a provider.
      writeFileSync(
        join(projectDir(), 'leak-fixture.txt'),
        `DIGITALOCEAN_TOKEN=dop_v1_${'ab'.repeat(32)}\n`,
      );
      try {
        const r = spawnSync(process.execPath, ['scripts/secret-scan.mjs', 'leak-fixture.txt'], {
          cwd: projectDir(),
          encoding: 'utf-8',
        });
        expect(r.stderr).toContain('[digitalocean-token]');
        expect(r.status).toBe(1);
      } finally {
        rmSync(join(projectDir(), 'leak-fixture.txt'), { force: true });
      }
    });

    it('installs an executable pre-push hook that runs test:prepush', () => {
      const hookPath = join(projectDir(), '.git/hooks/pre-push');
      expect(existsSync(hookPath)).toBe(true);
      const content = readFileSync(hookPath, 'utf-8');
      expect(content).toContain('test:prepush');
      expect(statSync(hookPath).mode & 0o111).not.toBe(0);
    });

    it('creates exactly one initial commit titled "Initial commit from vibecarbon"', () => {
      const count = execSync('git rev-list --count HEAD', {
        cwd: projectDir(),
        encoding: 'utf-8',
        env: gitScrubbedEnv(),
      }).trim();
      expect(count).toBe('1');

      const subject = execSync('git log -1 --format=%s', {
        cwd: projectDir(),
        encoding: 'utf-8',
        env: gitScrubbedEnv(),
      }).trim();
      expect(subject).toBe('Initial commit from vibecarbon');
    });

    it('leaves a clean working tree after the initial commit', () => {
      const status = execSync('git status --porcelain', {
        cwd: projectDir(),
        encoding: 'utf-8',
        env: gitScrubbedEnv(),
      }).trim();
      expect(status).toBe('');
    });

    it('does not track gitignored secret files in the initial commit', () => {
      const tracked = execSync('git ls-files', {
        cwd: projectDir(),
        encoding: 'utf-8',
        env: gitScrubbedEnv(),
      });
      // Real generated secrets live in .env / .env.local — both must stay
      // untracked. Exact line membership, not a substring match: .env.local.example
      // (the value-free docs counterpart of .env.local) IS legitimately
      // tracked, and ".env.local" is a substring of its name.
      const trackedLines = tracked.split('\n');
      expect(trackedLines).not.toContain('.env.local');
      expect(trackedLines).not.toContain('.env');
      // sanity: the commit DID include real template files (and the example envs).
      expect(tracked).toContain('package.json');
      expect(tracked).toContain('.env.example');
      expect(trackedLines).toContain('.env.local.example');
    });

    it('the staging allowlist covers every file the initial commit tracks (launching package manager)', () => {
      expectAllowlistCoversTrackedFiles(projectDir());
    });

    it('gitignores `vibecarbon upgrade` backup/new files at root and nested paths', () => {
      // `vibecarbon upgrade` writes two kinds of review artifacts alongside a
      // replaced file (src/upgrade.js): `<file>.upgrade-backup` (the user's
      // pre-upgrade copy) and `<file>.upgrade-new` (the incoming template
      // content, left for manual review). A real upgraded project produced
      // these both at repo root and nested under template directories (e.g.
      // k8s/base) — all of them must be ignored so `git add -A` never sweeps
      // a pre-upgrade copy (which can hold credentials) into history.
      const relPaths = [
        'package.json.upgrade-backup',
        'package.json.upgrade-new',
        join('k8s', 'base', 'kustomization.yaml.upgrade-backup'),
        join('k8s', 'base', 'kustomization.yaml.upgrade-new'),
      ];
      mkdirSync(join(projectDir(), 'k8s', 'base'), { recursive: true });
      for (const relPath of relPaths) {
        writeFileSync(join(projectDir(), relPath), 'upgrade artifact\n');
      }
      try {
        for (const relPath of relPaths) {
          const result = spawnSync('git', ['check-ignore', relPath], {
            cwd: projectDir(),
            encoding: 'utf-8',
            env: gitScrubbedEnv(),
          });
          expect(result.status, `expected ${relPath} to be gitignored`).toBe(0);
          expect(result.stdout.trim()).toBe(relPath);
        }

        const tracked = execSync('git ls-files', {
          cwd: projectDir(),
          encoding: 'utf-8',
          env: gitScrubbedEnv(),
        });
        expect(tracked).not.toContain('.upgrade-backup');
        expect(tracked).not.toContain('.upgrade-new');
      } finally {
        for (const relPath of relPaths) {
          rmSync(join(projectDir(), relPath), { force: true });
        }
      }
    });

    it("gitignores the project-config write's lock and temp files", () => {
      // updateProjectConfig (src/lib/config.js) holds .vibecarbon.json.lock
      // (and .lock.break while removing a dead holder's lock) and renames
      // .vibecarbon.json.tmp over the config. A killed command can leave one;
      // `git add -A` must never commit it.
      const relPaths = [
        '.vibecarbon.json.lock',
        '.vibecarbon.json.lock.break',
        '.vibecarbon.json.tmp',
      ];
      for (const relPath of relPaths) writeFileSync(join(projectDir(), relPath), '1\n');
      try {
        for (const relPath of relPaths) {
          const result = spawnSync('git', ['check-ignore', relPath], {
            cwd: projectDir(),
            encoding: 'utf-8',
            env: gitScrubbedEnv(),
          });
          expect(result.status, `expected ${relPath} to be gitignored`).toBe(0);
        }
        // The config itself stays tracked.
        const config = spawnSync('git', ['check-ignore', '.vibecarbon.json'], {
          cwd: projectDir(),
          encoding: 'utf-8',
          env: gitScrubbedEnv(),
        });
        expect(config.status).toBe(1);
      } finally {
        for (const relPath of relPaths) rmSync(join(projectDir(), relPath), { force: true });
      }
    });
  });

  describe('initial commit succeeds with no git identity configured', () => {
    const noIdProject = 'test-e2e-no-git-id';
    const projectDir = () => join(tempDir, noIdProject);

    beforeAll(() => {
      // Strip any inherited identity so `git config user.*` is empty inside
      // the create subprocess — forces the fallback identity path.
      const env = { ...process.env };
      env.GIT_CONFIG_GLOBAL = '/dev/null';
      env.GIT_CONFIG_SYSTEM = '/dev/null';
      delete env.GIT_AUTHOR_NAME;
      delete env.GIT_AUTHOR_EMAIL;
      delete env.GIT_COMMITTER_NAME;
      delete env.GIT_COMMITTER_EMAIL;

      const result = spawnSync(
        'node',
        [
          join(REPO_ROOT, 'src/cli.js'),
          'create',
          noIdProject,
          '-y',
          '-admin-email',
          'test@e2e.local',
          '-admin-password',
          'testpass123',
          '-skip-lockfile',
        ],
        { cwd: tempDir, encoding: 'utf-8', timeout: 60000, env },
      );
      if (result.status !== 0) {
        throw new Error(`create failed: ${result.stderr || result.stdout}`);
      }
    }, 60000);

    it('still produces the initial commit, authored by the vibecarbon fallback', () => {
      const noIdEnv = {
        ...gitScrubbedEnv(),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      };
      const count = execSync('git rev-list --count HEAD', {
        cwd: projectDir(),
        encoding: 'utf-8',
        env: noIdEnv,
      }).trim();
      expect(count).toBe('1');

      // Quote the format: the literal `<` / `>` would otherwise be parsed as
      // shell redirects by execSync's /bin/sh.
      const author = execSync('git log -1 "--format=%an <%ae>"', {
        cwd: projectDir(),
        encoding: 'utf-8',
        env: noIdEnv,
      }).trim();
      expect(author).toBe('vibecarbon <vibecarbon@users.noreply.github.com>');
    });
  });

  describe('create on a machine without git', () => {
    const noGitProject = 'test-e2e-no-git';
    const projectDir = () => join(tempDir, noGitProject);
    let output = '';

    beforeAll(() => {
      // A PATH that holds node and nothing else, so `git --version` fails
      // inside create exactly as it does where git is not installed.
      const binDir = join(tempDir, 'node-only-bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync(process.execPath, join(binDir, 'node'));

      const result = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, 'src/cli.js'),
          'create',
          noGitProject,
          '-y',
          '-admin-email',
          'test@e2e.local',
          '-admin-password',
          'testpass123',
          '-skip-lockfile',
        ],
        {
          cwd: tempDir,
          encoding: 'utf-8',
          timeout: 60000,
          env: { ...pmScrubbedEnv(), PATH: binDir },
        },
      );
      if (result.status !== 0) {
        throw new Error(`create failed: ${result.stderr || result.stdout}`);
      }
      output = `${result.stdout}${result.stderr}`;
    }, 60000);

    it('really ran without git: no repository, and create said so', () => {
      // Without this the tests below would pass on a PATH that still found git.
      expect(existsSync(join(projectDir(), '.git'))).toBe(false);
      expect(output).toContain('git not found on PATH');
    });

    it('still writes a .gitignore with every required security pattern', () => {
      expect(existsSync(join(projectDir(), '.gitignore'))).toBe(true);
      expect(validateGitignore(join(projectDir(), '.gitignore'))).toEqual([]);
    });

    it('a later `git init` and `git add .` leaves the secret files out', () => {
      // What the operator does once git is installed. The generated secrets
      // are on disk from create; only .gitignore keeps them out of the index.
      expect(existsSync(join(projectDir(), '.env'))).toBe(true);
      expect(existsSync(join(projectDir(), '.env.local'))).toBe(true);
      const git = (args: string[]) =>
        execFileSync('git', args, {
          cwd: projectDir(),
          encoding: 'utf-8',
          env: gitScrubbedEnv(),
        });
      git(['init', '-q']);
      git(['add', '.']);
      const staged = git(['ls-files']).split('\n').filter(Boolean);
      expect(staged).not.toContain('.env');
      expect(staged).not.toContain('.env.local');
      // sanity: the add did stage the project.
      expect(staged).toContain('package.json');
      expect(staged).toContain('.gitignore');
    });
  });

  describe('package manager selection', () => {
    // These tests only assert the `packageManager` field — they don't
    // exercise the lockfile-gen step, so we pass `-skip-lockfile` to
    // sidestep `bun install` (bun has no `--lockfile-only` mode and a
    // full registry install dominated wall-time, occasionally blowing
    // past 240s under parallel-suite contention). Each test now runs
    // in a couple of seconds; 60s is a generous ceiling.
    const PM_CREATE_TIMEOUT = 60000;

    it(
      'creates project with -pm npm and pins nothing (npm ships with Node)',
      () => {
        const npmProject = 'test-e2e-npm';
        execSync(
          `node ${join(REPO_ROOT, 'src/cli.js')} create ${npmProject} -y -admin-email test@e2e.local -admin-password testpass123 -pm npm -skip-lockfile`,
          {
            cwd: tempDir,
            encoding: 'utf-8',
            timeout: PM_CREATE_TIMEOUT,
          },
        );

        const pkg = JSON.parse(readFileSync(join(tempDir, npmProject, 'package.json'), 'utf-8'));
        // A `packageManager` pin would route the project through corepack,
        // reintroducing the extra install step the npm default removes.
        expect(pkg.packageManager).toBeUndefined();
        expect(pkg.scripts.build).toBe('npm run build:client && npm run build:server');
      },
      PM_CREATE_TIMEOUT,
    );

    it(
      'creates project with -pm pnpm and sets correct packageManager field',
      () => {
        const pnpmProject = 'test-e2e-pnpm';
        execSync(
          `node ${join(REPO_ROOT, 'src/cli.js')} create ${pnpmProject} -y -admin-email test@e2e.local -admin-password testpass123 -pm pnpm -skip-lockfile`,
          {
            cwd: tempDir,
            encoding: 'utf-8',
            timeout: PM_CREATE_TIMEOUT,
          },
        );

        const pkg = JSON.parse(readFileSync(join(tempDir, pnpmProject, 'package.json'), 'utf-8'));
        // pnpm has to be installed, so it does get pinned — and the template's
        // `npm run` script chains are rewritten for it.
        expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+/);
        expect(pkg.scripts.build).toBe('pnpm build:client && pnpm build:server');
      },
      PM_CREATE_TIMEOUT,
    );

    it(
      'creates project with -pm bun and sets correct packageManager field',
      () => {
        const bunProject = 'test-e2e-bun';
        execSync(
          `node ${join(REPO_ROOT, 'src/cli.js')} create ${bunProject} -y -admin-email test@e2e.local -admin-password testpass123 -pm bun -skip-lockfile`,
          {
            cwd: tempDir,
            encoding: 'utf-8',
            timeout: PM_CREATE_TIMEOUT,
          },
        );

        const pkg = JSON.parse(readFileSync(join(tempDir, bunProject, 'package.json'), 'utf-8'));
        // Uses bun if installed; falls back to npm in non-interactive mode,
        // and the npm path pins nothing.
        if (pkg.packageManager === undefined) {
          expect(pkg.scripts.build).toBe('npm run build:client && npm run build:server');
        } else {
          expect(pkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+/);
          expect(pkg.scripts.build).toBe('bun run build:client && bun run build:server');
        }
      },
      PM_CREATE_TIMEOUT,
    );
  });

  describe('CLI flags behavior', () => {
    it('generates all required security secrets in .env.local', () => {
      const secretsProject = 'test-e2e-secrets';
      execSync(
        `node ${join(REPO_ROOT, 'src/cli.js')} create ${secretsProject} -y -admin-email test@e2e.local -admin-password testpass123 -skip-lockfile`,
        {
          cwd: tempDir,
          encoding: 'utf-8',
          timeout: 60000,
        },
      );

      const envLocal = readFileSync(join(tempDir, secretsProject, '.env.local'), 'utf-8');

      // All required secrets should be present and non-empty. Every line goes
      // through formatDotenvLine (src/lib/dotenv.js): machine-generated secrets
      // are base64/base64url/JWT and the test password is alphanumeric, all in
      // the bare alphabet, so each is written unquoted.
      const BARE = '[A-Za-z0-9_./:@+=,%-]+';
      expect(envLocal).toMatch(new RegExp(`^BETTER_AUTH_SECRET=${BARE}$`, 'm'));
      expect(envLocal).not.toMatch(/^JWT_SECRET=/m);
      expect(envLocal).toMatch(new RegExp(`^DB_PASSWORD=${BARE}$`, 'm'));
      expect(envLocal).toMatch(/^ADMIN_PASSWORD=testpass123$/m);

      // Secrets should be unique (not placeholders). Values are read back
      // through parseDotenv, the codebase's one dotenv reader.
      const env = parseDotenv(envLocal);
      expect(env.BETTER_AUTH_SECRET).toBeTruthy();
      expect(env.BETTER_AUTH_SECRET).not.toBe(env.DB_PASSWORD);
    }, 60000);

    it('-display-name overrides the derived display name', () => {
      const displayProject = 'test-e2e-display';
      execSync(
        `node ${join(REPO_ROOT, 'src/cli.js')} create ${displayProject} -y -admin-email test@e2e.local -admin-password testpass123 -skip-lockfile -display-name "Acme Cloud"`,
        {
          cwd: tempDir,
          encoding: 'utf-8',
          timeout: 60000,
        },
      );

      const html = readFileSync(join(tempDir, displayProject, 'src/client/index.html'), 'utf-8');
      expect(html).toContain('<title>Acme Cloud</title>');
      const envLocal = readFileSync(join(tempDir, displayProject, '.env.local'), 'utf-8');
      expect(envLocal).toMatch(/^PROJECT_DISPLAY_NAME="Acme Cloud"$/m);
      // Machine slug is untouched by the display name (slug alphabet → bare)
      expect(envLocal).toMatch(/^PROJECT_NAME=test-e2e-display$/m);
    }, 60000);
  });
});
