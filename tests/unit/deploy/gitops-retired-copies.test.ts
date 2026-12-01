/**
 * CI/CD on k8s is pull only: `configure cicd <env>` hands each cluster to Flux
 * from the operator's machine, and nothing at GitHub reaches the cluster. So
 * the template ships no deploy workflow, and the CLI copies no secret, no
 * variable and no kubeconfig into a GitHub Environment for one to read; a
 * failover has no GitHub copy to refresh.
 *
 * What an earlier vibecarbon (v0.54.1 and before) copied there for its old
 * deploy.yml is still there, KUBECONFIG_B64 (a cluster-admin credential)
 * first among it. `configure cicd` removes it once its checks pass
 * (removeRetiredGitopsCopies): only in an Environment named for one of the
 * environment's clusters that holds KUBECONFIG_B64, only the names the old
 * seeding wrote, never one a workflow still reads, and the Environment itself
 * only once nothing of anyone's is left in it. A failure is said and stops
 * nothing. `vibecarbon destroy` still changes nothing at GitHub.
 *
 * Driven through the real github-environments.js against a fake `gh`
 * (runCommandAsync) that holds each Environment's secrets, variables and
 * rules.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CICD_WORKFLOW_FILES } from '../../../src/lib/ci-setup.js';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { SHIPPED_WORKFLOWS } from '../../../src/lib/shipped-workflows.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/** GitHub as the fake gh sees it: each Environment, and what fails. */
const gh = vi.hoisted(() => ({
  envs: {} as Record<string, { secrets: string[]; vars: string[]; rules?: boolean }>,
  /** stderr for a call whose argv joined with spaces matches, by pattern. */
  fail: [] as Array<{ match: RegExp; stderr: string }>,
  calls: [] as string[],
}));

vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: async (argv: string[]) => {
    const line = argv.join(' ');
    gh.calls.push(line);
    const failure = gh.fail.find((f) => f.match.test(line));
    if (failure) throw Object.assign(new Error('gh failed'), { stderr: failure.stderr });
    const missing = () =>
      Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' });
    if (argv[2] === 'list') {
      const env = gh.envs[argv[argv.indexOf('--env') + 1]];
      if (!env) throw missing();
      return `${(argv[1] === 'secret' ? env.secrets : env.vars).join('\n')}\n`;
    }
    if (argv[1] === 'api') {
      const del = argv.includes('DELETE');
      const path = argv.at(-1) as string;
      const m = path.match(
        /^repos\/acme\/shop\/environments\/([^/]+)(?:\/(secrets|variables)\/(\w+))?$/,
      );
      if (!m) throw new Error(`unexpected gh api ${line}`);
      const env = gh.envs[decodeURIComponent(m[1])];
      if (!env) throw missing();
      if (!del) {
        return JSON.stringify({
          name: m[1],
          protection_rules: env.rules ? [{ type: 'required_reviewers' }] : [],
          deployment_branch_policy: null,
        });
      }
      if (!m[2]) {
        delete gh.envs[decodeURIComponent(m[1])];
        return '';
      }
      const list = m[2] === 'secrets' ? env.secrets : env.vars;
      if (!list.includes(m[3])) throw missing();
      list.splice(list.indexOf(m[3]), 1);
      return '';
    }
    throw new Error(`unexpected command ${line}`);
  },
}));
// The spinner's own lines are not what this file reads.
vi.mock('../../../src/lib/cli/progress.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  spinner: () => ({ start: () => {}, stop: () => {}, error: () => {}, message: () => {} }),
}));
vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'success', 'warn', 'error', 'message'],
  }),
);

const { removeRetiredGitopsCopies } = await import(
  '../../../src/lib/deploy/k8s/retired-gitops-copies.js'
);
const p = await import('@clack/prompts');

/**
 * Each string literal naming a GitHub Environments API path in a `gh` call
 * that deletes (DELETE within the call's reach).
 */
function environmentDeletes(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(/['"`][^'"`\n]*\/environments\b[^'"`\n]*['"`]/g)) {
    const at = m.index ?? 0;
    const call = text.slice(Math.max(0, at - 200), at + m[0].length + 200);
    if (/['"`]gh['"`]|\bgh api\b/.test(call) && /\bDELETE\b/.test(call)) hits.push(m[0]);
  }
  return hits;
}

const BUILD_WORKFLOW = '.github/workflows/vibecarbon-build.yml';
const DEPLOY_WORKFLOW = '.github/workflows/deploy.yml';

describe('nothing at GitHub reaches the cluster', () => {
  it('the template ships no deploy workflow, and configure installs only the build workflow', () => {
    expect(existsSync(join('carbon', DEPLOY_WORKFLOW))).toBe(false);
    expect(CICD_WORKFLOW_FILES).toEqual([BUILD_WORKFLOW]);
    expect(Object.keys(SHIPPED_WORKFLOWS)).toEqual([BUILD_WORKFLOW]);
  });

  it('nothing copies a secret, a variable or a kubeconfig to a GitHub Environment', async () => {
    const environments = await vi.importActual<Record<string, unknown>>(
      '../../../src/lib/github-environments.js',
    );
    for (const name of [
      'seedEnvironmentSecrets',
      'uploadKubeconfig',
      'triggerDeployWorkflow',
      'waitForLatestWorkflowRun',
      'ensureEnvironment',
    ]) {
      expect(Object.keys(environments), name).not.toContain(name);
    }
    const gitops = await vi.importActual<Record<string, unknown>>(
      '../../../src/lib/deploy/k8s/gitops-deploy.js',
    );
    for (const name of ['buildPerEnvSecrets', 'refreshGitopsTlsVars', 'gitopsTlsCertificateVars']) {
      expect(Object.keys(gitops), name).not.toContain(name);
    }
  });

  it('only the retired copies removal deletes at a GitHub Environment, and destroy never does', () => {
    // An Environment vibecarbon did not make is the operator's own, with its
    // protection rules and secrets: the one delete of an Environment or its
    // entries lives in github-environments.js, and only the removal of what
    // the old deploy workflow left reaches it.
    const files = sourceFiles(join(REPO_ROOT, 'src'), {
      exts: ['.js', '.mjs'],
      relativeTo: REPO_ROOT,
    });
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((rel) =>
      environmentDeletes(readFileSync(join(REPO_ROOT, rel), 'utf8')).map((hit) => `${rel}: ${hit}`),
    );
    expect(hits.length).toBeGreaterThan(0);
    // The one hit elsewhere is the command a failed removal says, for the
    // operator to run: text, never argv.
    const said =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text the guard reads
      'src/lib/deploy/k8s/retired-gitops-copies.js: `gh api -X DELETE repos/${repo}/environments/${envName}`';
    for (const hit of hits.filter((h) => h !== said)) {
      expect(hit).toMatch(/^src\/lib\/github-environments\.js: /);
    }
    const callers = files.filter((rel) =>
      /\b(deleteEmptyEnvironment|deleteEnvironmentEntry)\b/.test(
        readFileSync(join(REPO_ROOT, rel), 'utf8'),
      ),
    );
    expect(callers.sort()).toEqual([
      'src/lib/deploy/k8s/retired-gitops-copies.js',
      'src/lib/github-environments.js',
    ]);
    expect(readRepoFile('src/destroy.js')).not.toMatch(/retired-gitops-copies|github-environments/);
  });

  it('the guard bites a gh delete at an Environments path, and spares a read', () => {
    // Source text fed to the guard as input, so its `${}` stays literal.
    const deletes = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: sample source fed to the guard
      "runCommand(['gh', 'api', `repos/${repo}/environments/${env}`, '-X', 'DELETE'], {});",
      "run('gh api --method DELETE repos/acme/app/environments/prod');",
    ];
    for (const text of deletes) expect(environmentDeletes(text), text).toHaveLength(1);
    const reads = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: sample source fed to the guard
      "run(['gh', 'api', `repos/${repo}/environments/${env}`]);",
      "run(['gh', 'secret', 'list', '--env', env]);",
    ];
    for (const text of reads) expect(environmentDeletes(text), text).toEqual([]);
  });

  it('a failover leaves GitHub alone', () => {
    expect(readRepoFile('src/failover.js')).not.toMatch(/gitops-deploy\.js|refreshGitopsTls/);
  });

  it('the renderers are modules only', () => {
    for (const rel of [
      'carbon/scripts/render-backup-settings.mjs',
      'carbon/scripts/render-cert-manager.mjs',
      'carbon/scripts/render-tls-certificate.mjs',
    ]) {
      expect(readRepoFile(rel), rel).not.toContain('process.argv');
    }
    expect(existsSync('carbon/scripts/await-cert-manager-leader.sh')).toBe(false);
  });
});

/** v0.54.1's seeding of one cluster's Environment, every name it wrote (buildPerEnvSecrets, uploadKubeconfig). */
const V0541_SECRETS = [
  'DB_PASSWORD',
  'APP_DB_PASSWORD',
  'BETTER_AUTH_SECRET',
  'ADMIN_EMAIL',
  'ADMIN_PASSWORD',
  'METABASE_DB_PASSWORD',
  'N8N_DB_PASSWORD',
  'N8N_ENCRYPTION_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'PADDLE_API_KEY',
  'PADDLE_WEBHOOK_SECRET',
  'POLAR_ACCESS_TOKEN',
  'POLAR_WEBHOOK_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'MICROSOFT_CLIENT_SECRET',
  'SMTP_PASS',
  'BILLING_PROVIDER',
  'STRIPE_PRICE_STARTER',
  'STRIPE_PRICE_PRO',
  'PADDLE_ENVIRONMENT',
  'PADDLE_PRICE_STARTER',
  'PADDLE_PRICE_PRO',
  'POLAR_ORGANIZATION_ID',
  'POLAR_PRICE_STARTER',
  'POLAR_PRICE_PRO',
  'GOOGLE_ENABLED',
  'GOOGLE_CLIENT_ID',
  'MICROSOFT_ENABLED',
  'MICROSOFT_CLIENT_ID',
  'MICROSOFT_TENANT_ID',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_ADMIN_EMAIL',
  'SMTP_SENDER_NAME',
  'ACME_CA_SERVER',
  'ALLOWED_SSH_IPS',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'KUBECONFIG_B64',
];
const V0541_VARS = [
  'SITE_URL',
  'BACKUP_SCHEDULE',
  'BACKUP_RETENTION_DAYS',
  'TLS_SNAPSHOT_S3_PREFIX',
  'TLS_CERT_ISSUER',
  'TLS_CERT_EFFECTIVE_ISSUER',
  'TLS_CERT_DNS_NAMES',
  'KUBECTL_IMAGE',
  'TRAEFIK_VERSION',
];

describe('configure cicd removes what v0.54.1 copied to GitHub for its deploy workflow', () => {
  let infos: string[];
  let warns: string[];
  beforeEach(() => {
    vi.clearAllMocks();
    gh.envs = {};
    gh.fail = [];
    gh.calls = [];
    infos = [];
    warns = [];
    vi.spyOn(p.log, 'info').mockImplementation((line: string) => {
      infos.push(line);
    });
    vi.spyOn(p.log, 'warn').mockImplementation((line: string) => {
      warns.push(line);
    });
  });

  /** An Environment as v0.54.1's configure cicd left it: a bare PUT, then its seeding. */
  const seeded = (extra: { secrets?: string[]; vars?: string[]; rules?: boolean } = {}) => ({
    secrets: [...V0541_SECRETS, ...(extra.secrets ?? [])],
    vars: [...V0541_VARS, ...(extra.vars ?? [])],
    rules: extra.rules,
  });

  /** A project, with these workflows. */
  const project = (workflows: Record<string, string> = {}) => {
    const dir = createTempDir('vc-gitops-leftovers-');
    for (const [rel, text] of Object.entries(workflows)) {
      mkdirSync(join(dir, '.github/workflows'), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    return dir;
  };

  const remove = (envNames: string[], projectDir = project()) =>
    removeRetiredGitopsCopies({ projectDir, owner: 'acme', repo: 'shop', envNames });

  const deletes = () => gh.calls.filter((c) => c.includes('-X DELETE'));

  it('present: every copy v0.54.1 made, KUBECONFIG_B64 last, then the empty Environment, said in one line with why', async () => {
    gh.envs.prod = seeded();
    const result = await remove(['prod']);
    expect(gh.envs.prod).toBeUndefined();
    expect(new Set(result.removed)).toEqual(
      new Set([...V0541_SECRETS, ...V0541_VARS].map((n) => `prod:${n}`).concat('prod')),
    );
    expect(result.failed).toEqual([]);
    expect(result.kept).toEqual([]);
    // The kubeconfig goes last of the entries, so a run cut short keeps the
    // sign that the Environment is vibecarbon's for the next run.
    const order = deletes();
    expect(order.at(-2)).toBe(
      'gh api -X DELETE repos/acme/shop/environments/prod/secrets/KUBECONFIG_B64',
    );
    expect(order.at(-1)).toBe('gh api -X DELETE repos/acme/shop/environments/prod');
    expect(infos).toEqual([
      'removed what an earlier vibecarbon copied to github for its old deploy workflow, which ' +
        "nothing reads now: prod's KUBECONFIG_B64, 40 more secrets and 9 variables and the prod " +
        'environment, left empty. KUBECONFIG_B64 was a cluster-admin credential nothing uses any ' +
        'more. removing the copy does not revoke it on the cluster: the configure cicd docs say ' +
        'what to do if you think someone else read it.',
    ]);
    expect(warns).toEqual([]);
    // Every list names the repo, and every call is bounded.
    for (const call of gh.calls.filter((c) => c.includes(' list '))) {
      expect(call).toContain('--repo acme/shop');
    }
  });

  it("k8s-ha: the environment and each side, and never the deploy branch lock's Environment", async () => {
    gh.envs['prod-primary'] = seeded();
    gh.envs['prod-standby'] = { secrets: ['KUBECONFIG_B64'], vars: [] };
    gh.envs['vibecarbon-deploy'] = {
      secrets: ['VIBECARBON_DEPLOY_KEY', 'KUBECONFIG_B64'],
      vars: [],
    };
    const result = await remove(['prod', 'prod-primary', 'prod-standby', 'vibecarbon-deploy']);
    expect(gh.envs['prod-primary']).toBeUndefined();
    expect(gh.envs['prod-standby']).toBeUndefined();
    expect(gh.envs['vibecarbon-deploy']).toEqual({
      secrets: ['VIBECARBON_DEPLOY_KEY', 'KUBECONFIG_B64'],
      vars: [],
    });
    expect(gh.calls.some((c) => c.includes('vibecarbon-deploy'))).toBe(false);
    expect(result.removed).toContain('prod-standby:KUBECONFIG_B64');
    expect(infos).toHaveLength(1);
    expect(infos[0]).toContain(
      "prod-primary's KUBECONFIG_B64, 40 more secrets and 9 variables and the prod-primary " +
        "environment, left empty; prod-standby's KUBECONFIG_B64 and the prod-standby environment, left empty.",
    );
  });

  it('absent: no Environment, nothing deleted, nothing said', async () => {
    const result = await remove(['prod']);
    expect(result).toEqual({ removed: [], failed: [], kept: [] });
    expect(deletes()).toEqual([]);
    expect(infos).toEqual([]);
    expect(warns).toEqual([]);
  });

  it("an Environment without KUBECONFIG_B64 is not known to be vibecarbon's: nothing in it is touched", async () => {
    gh.envs.prod = { secrets: ['DB_PASSWORD', 'SMTP_HOST', 'DEPLOY_TOKEN'], vars: ['SITE_URL'] };
    expect(await remove(['prod'])).toEqual({ removed: [], failed: [], kept: [] });
    expect(deletes()).toEqual([]);
    expect(gh.envs.prod.secrets).toEqual(['DB_PASSWORD', 'SMTP_HOST', 'DEPLOY_TOKEN']);
    expect(infos).toEqual([]);
  });

  it("the operator's own names stay, and so does their Environment; so does one with rules of its own", async () => {
    gh.envs.prod = seeded({ secrets: ['DEPLOY_TOKEN', 'REPL_PASSWORD'], vars: ['MY_VAR'] });
    gh.envs.staging = seeded({ rules: true });
    const result = await remove(['prod', 'staging']);
    expect(gh.envs.prod).toEqual({
      secrets: ['DEPLOY_TOKEN', 'REPL_PASSWORD'],
      vars: ['MY_VAR'],
      rules: undefined,
    });
    expect(gh.envs.staging).toEqual({ secrets: [], vars: [], rules: true });
    expect(result.removed).not.toContain('prod');
    expect(result.removed).not.toContain('staging');
    expect(result.removed).toContain('prod:KUBECONFIG_B64');
    expect(gh.calls).not.toContain('gh api -X DELETE repos/acme/shop/environments/prod');
    expect(gh.calls).not.toContain('gh api -X DELETE repos/acme/shop/environments/staging');
    expect(infos[0]).toContain("prod's KUBECONFIG_B64, 40 more secrets and 9 variables; staging's");
    expect(warns).toEqual([]);
  });

  it('a 404 race: a copy, or the Environment, another run took first counts as gone, and nothing is said of it', async () => {
    gh.envs.prod = seeded();
    // A run beside this one deletes DB_PASSWORD, and then the Environment,
    // between this run's list and its delete: GitHub answers 404.
    gh.fail.push({
      match: /environments\/prod\/secrets\/DB_PASSWORD$/,
      stderr: 'gh: Not Found (HTTP 404)',
    });
    gh.fail.push({
      match: /-X DELETE repos\/acme\/shop\/environments\/prod$/,
      stderr: 'gh: Not Found (HTTP 404)',
    });
    const result = await remove(['prod']);
    expect(result.failed).toEqual([]);
    expect(result.removed).toContain('prod:DB_PASSWORD');
    expect(result.removed).not.toContain('prod');
    expect(warns).toEqual([]);
    expect(infos).toHaveLength(1);
  });

  it('a permission failure: said once with what gh said and the command, every other copy still removed, and the run goes on', async () => {
    gh.envs.prod = seeded();
    gh.envs.staging = seeded();
    gh.fail.push({
      match: /environments\/prod\/secrets\/KUBECONFIG_B64$/,
      stderr: 'gh: Must have admin rights to Repository. (HTTP 403)',
    });
    const result = await remove(['prod', 'staging']);
    expect(result.failed).toEqual(['prod:KUBECONFIG_B64']);
    // The others went, and prod stays with only what failed.
    expect(gh.envs.prod).toEqual({ secrets: ['KUBECONFIG_B64'], vars: [], rules: undefined });
    expect(gh.envs.staging).toBeUndefined();
    expect(warns).toEqual([
      "could not remove prod's KUBECONFIG_B64 from github (gh said: gh: Must have admin rights to " +
        'Repository. (HTTP 403)), so it stays. KUBECONFIG_B64 is a cluster-admin credential nothing ' +
        'uses. delete them with gh, for example: gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop',
    ]);
    expect(warns[0].endsWith('gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop')).toBe(
      true,
    );
    expect(infos).toHaveLength(1);
    expect(infos[0]).toContain("prod's 40 secrets and 9 variables; staging's KUBECONFIG_B64");
  });

  it('a list GitHub refuses: said with the command to look, and the next Environment still cleaned', async () => {
    gh.envs.prod = seeded();
    gh.envs.staging = seeded();
    gh.fail.push({
      match: /secret list --env prod /,
      stderr: 'gh: HTTP 403: Resource not accessible',
    });
    await expect(remove(['prod', 'staging'])).resolves.toMatchObject({ failed: [] });
    expect(gh.envs.staging).toBeUndefined();
    expect(gh.envs.prod.secrets).toContain('KUBECONFIG_B64');
    expect(warns).toEqual([
      'could not read what the github environment prod holds (gh said: gh: HTTP 403: Resource not ' +
        'accessible), so any copy an earlier vibecarbon made there for its old deploy workflow ' +
        'stays, KUBECONFIG_B64 among them, a cluster-admin credential. look with: gh secret list ' +
        '--env prod --repo acme/shop',
    ]);
  });

  it('a copy a workflow still reads stays and is named; a retired deploy.yml exactly as shipped reads nothing', async () => {
    gh.envs.prod = seeded();
    const dir = project({
      '.github/workflows/migrate.yml':
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
        'jobs:\n  m:\n    env:\n      DB: ${{ secrets.DB_PASSWORD }}\n      URL: ${{ vars.SITE_URL }}\n',
      [DEPLOY_WORKFLOW]: readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml'),
    });
    const result = await remove(['prod'], dir);
    expect(result.kept).toEqual(['prod:DB_PASSWORD', 'prod:SITE_URL']);
    expect(gh.envs.prod).toEqual({
      secrets: ['DB_PASSWORD'],
      vars: ['SITE_URL'],
      rules: undefined,
    });
    expect(result.removed).toContain('prod:KUBECONFIG_B64');
    expect(warns).toEqual([
      "kept prod's 1 secret and 1 variable at github, copies an earlier vibecarbon made for its " +
        'old deploy workflow, since .github/workflows/migrate.yml reads them. once no workflow ' +
        'reads them, run this again, or delete them with gh, for example: gh secret delete ' +
        'DB_PASSWORD --env prod --repo acme/shop',
    ]);

    // A deploy.yml someone changed is a reader like any other: the
    // cluster-admin credential stays, and the warning says what it is.
    gh.envs.prod = seeded();
    gh.calls = [];
    warns.length = 0;
    const changed = project({
      [DEPLOY_WORKFLOW]: `${readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml')}# ours\n`,
    });
    const kept = await remove(['prod'], changed);
    expect(kept.kept).toContain('prod:KUBECONFIG_B64');
    expect(gh.envs.prod.secrets).toContain('KUBECONFIG_B64');
    expect(warns[0]).toContain(
      `since ${DEPLOY_WORKFLOW} reads them. KUBECONFIG_B64 is a cluster-admin credential`,
    );
    expect(warns[0].endsWith('gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop')).toBe(
      true,
    );
  });

  it('the list is frozen: it follows neither SECRET_KEYS nor the registry', () => {
    const src = readRepoFile('src/lib/deploy/k8s/retired-gitops-copies.js');
    expect(src).not.toMatch(/import\s*\{[^}]*\bSECRET_KEYS\b[^}]*\}\s*from/);
    expect(src).not.toMatch(/from\s+['"][^'"]*config-registry\.js['"]/);
    // Every name v0.54.1 wrote is on it.
    for (const name of [...V0541_SECRETS, ...V0541_VARS]) expect(src).toContain(`'${name}'`);
  });

  it('deployK8sGitOps removes them once, after the lock and before the push; configure names none of its own', () => {
    const src = readRepoFile('src/lib/deploy/k8s/gitops-deploy.js');
    const body = src.slice(src.indexOf('export async function deployK8sGitOps('));
    const fn = body.slice(0, body.indexOf('\n}\n'));
    expect(fn.match(/removeRetiredGitopsCopies\(/g)).toHaveLength(1);
    const at = fn.indexOf('await removeRetiredGitopsCopies(');
    expect(at).toBeGreaterThan(
      fn.indexOf('await lockDeployBranch({ owner, repo, environment });\n\n'),
    );
    expect(at).toBeLessThan(fn.indexOf('pushThroughHooks('));
    expect(fn).toContain('envNames: [environment, ...sides.map((side) => side.envName)],');
    expect(readRepoFile('src/configure.js')).not.toMatch(
      /noteLeftoverGitopsCopies|removeRetiredGitopsCopies/,
    );
  });
});

describe('v0.54.1 wrote these names', () => {
  // Read from the release itself when history is here (a shallow CI checkout has none).
  const shallow = (() => {
    try {
      return (
        execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
          cwd: REPO_ROOT,
          env: gitSafeEnv(),
          encoding: 'utf-8',
        }).trim() !== 'false'
      );
    } catch {
      return true;
    }
  })();
  const hasTag = (() => {
    try {
      execFileSync('git', ['rev-parse', '--verify', '-q', 'v0.54.1^{commit}'], {
        cwd: REPO_ROOT,
        env: gitSafeEnv(),
        stdio: 'ignore',
      });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(shallow || !hasTag)(
    "every literal name in v0.54.1's seeding is in the test's list",
    () => {
      const src = execFileSync('git', ['show', 'v0.54.1:src/lib/deploy/k8s/gitops-deploy.js'], {
        cwd: REPO_ROOT,
        env: gitSafeEnv(),
        encoding: 'utf-8',
      });
      const infra = src.slice(src.indexOf('export function buildPerEnvSecrets('));
      const block = infra.slice(infra.indexOf('const infra = {'), infra.indexOf('};'));
      const names = [...block.matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]);
      expect(names.length).toBeGreaterThan(5);
      for (const name of names) expect(V0541_SECRETS).toContain(name);
      const vars = src.slice(src.indexOf('const perEnvVars = {'));
      const varNames = [
        ...vars.slice(0, vars.indexOf('};')).matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm),
      ].map((m) => m[1]);
      for (const name of varNames) expect(V0541_VARS).toContain(name);
      expect(src).toContain('uploadKubeconfig(environment, kubeconfigPath)');
    },
  );
});
