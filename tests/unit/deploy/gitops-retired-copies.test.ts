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
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  /** stderr for a call whose argv joined with spaces matches, by pattern, after what `race` does. */
  fail: [] as Array<{ match: RegExp; stderr: string; race?: () => void }>,
  calls: [] as string[],
}));

vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: async (argv: string[]) => {
    const line = argv.join(' ');
    gh.calls.push(line);
    const failure = gh.fail.find((f) => f.match.test(line));
    if (failure) {
      failure.race?.();
      throw Object.assign(new Error('gh failed'), { stderr: failure.stderr });
    }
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
      'src/lib/deploy/renderers/render-backup-settings.mjs',
      'src/lib/deploy/renderers/render-cert-manager.mjs',
      'src/lib/deploy/renderers/render-tls-certificate.mjs',
    ]) {
      expect(readRepoFile(rel), rel).not.toContain('process.argv');
    }
    expect(existsSync('carbon/scripts/await-cert-manager-leader.sh')).toBe(false);
  });

  it('no renderer ships into a new project: only the CLI runs them, so none is in the template', () => {
    expect(
      readdirSync(join(REPO_ROOT, 'carbon/scripts')).filter((n) => n.startsWith('render-')),
    ).toEqual([]);
    const files = sourceFiles(join(REPO_ROOT, 'carbon'), { skip: ['node_modules', 'dist'] });
    for (const file of files) {
      expect(readFileSync(file, 'utf-8'), file).not.toMatch(/scripts\/render-/);
    }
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
    removeRetiredGitopsCopies({
      projectDir,
      owner: 'acme',
      repo: 'shop',
      envNames,
      rerun: `vibecarbon configure cicd ${envNames[0]}`,
    });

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

  it('a stock project, with the build workflow this version ships, has every copy removed', async () => {
    gh.envs.prod = seeded();
    const dir = project({ [BUILD_WORKFLOW]: readRepoFile(join('carbon', BUILD_WORKFLOW)) });
    const result = await remove(['prod'], dir);
    expect(result.kept).toEqual([]);
    expect(gh.envs.prod).toBeUndefined();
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
    // What keeps prod is named, from what github lists, with a command to look
    // for each kind it holds: a variable is not in `gh secret list`.
    expect(infos.slice(1)).toEqual([
      [
        'the github environment prod still holds DEPLOY_TOKEN, REPL_PASSWORD and MY_VAR, which ' +
          'this version does not know an earlier vibecarbon copied there, so it stays. look with:',
        'gh secret list --env prod --repo acme/shop',
        'gh variable list --env prod --repo acme/shop',
      ].join('\n'),
    ]);
    expect(warns).toEqual([]);
  });

  it('a 404 race: a copy, or the Environment, another run took first counts as gone, and nothing is said of it', async () => {
    gh.envs.prod = seeded();
    // A run beside this one deletes DB_PASSWORD, and then the Environment,
    // between this run's list and its delete: GitHub answers 404.
    gh.fail.push({
      match: /environments\/prod\/secrets\/DB_PASSWORD$/,
      stderr: 'gh: Not Found (HTTP 404)',
      race: () => {
        gh.envs.prod.secrets = gh.envs.prod.secrets.filter((n) => n !== 'DB_PASSWORD');
      },
    });
    gh.fail.push({
      match: /-X DELETE repos\/acme\/shop\/environments\/prod$/,
      stderr: 'gh: Not Found (HTTP 404)',
      race: () => {
        delete gh.envs.prod;
      },
    });
    const result = await remove(['prod']);
    expect(result.failed).toEqual([]);
    expect(result.removed).toContain('prod:DB_PASSWORD');
    expect(result.removed).not.toContain('prod');
    expect(warns).toEqual([]);
    expect(infos).toHaveLength(1);
  });

  it('a permission failure on KUBECONFIG_B64: said once with what gh said, the rerun and the command, every other copy still removed', async () => {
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
      [
        'could not remove these copies an earlier vibecarbon made at github for its old deploy ' +
          'workflow (gh said: gh: Must have admin rights to Repository. (HTTP 403)), so they stay:',
        'prod: KUBECONFIG_B64 (secret)',
        'KUBECONFIG_B64 is a cluster-admin credential, and nothing vibecarbon runs needs it now.',
        'run this again:',
        'vibecarbon configure cicd prod',
        'or delete each with gh:',
        'gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop',
      ].join('\n'),
    ]);
    expect(infos).toHaveLength(1);
    expect(infos[0]).toContain("prod's 40 secrets and 9 variables; staging's KUBECONFIG_B64");
  });

  it('a copy that fails mid way: KUBECONFIG_B64 stays with it, the warning names each one left, and the rerun finishes the job', async () => {
    gh.envs.prod = seeded();
    gh.fail.push(
      { match: /environments\/prod\/secrets\/DB_PASSWORD$/, stderr: 'gh: Server Error (HTTP 502)' },
      { match: /environments\/prod\/variables\/SITE_URL$/, stderr: 'gh: Server Error (HTTP 502)' },
    );
    const first = await remove(['prod']);
    expect(first.failed).toEqual(['prod:DB_PASSWORD', 'prod:SITE_URL']);
    // The sign the Environment is vibecarbon's stays while a copy does.
    expect(gh.envs.prod).toEqual({
      secrets: ['DB_PASSWORD', 'KUBECONFIG_B64'],
      vars: ['SITE_URL'],
      rules: undefined,
    });
    expect(deletes()).not.toContain(
      'gh api -X DELETE repos/acme/shop/environments/prod/secrets/KUBECONFIG_B64',
    );
    expect(warns).toEqual([
      [
        'could not remove these copies an earlier vibecarbon made at github for its old deploy ' +
          'workflow (gh said: gh: Server Error (HTTP 502)), so they stay:',
        'prod: DB_PASSWORD (secret) and SITE_URL (variable)',
        'KUBECONFIG_B64, a cluster-admin credential nothing vibecarbon runs needs now, stays in ' +
          'prod with them, so the next run finds them.',
        'run this again:',
        'vibecarbon configure cicd prod',
        'or delete each with gh:',
        'gh secret delete DB_PASSWORD --env prod --repo acme/shop',
        'gh variable delete SITE_URL --env prod --repo acme/shop',
        'gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop',
      ].join('\n'),
    ]);

    // The rerun the warning says to run, once github answers: it finishes.
    gh.fail = [];
    warns.length = 0;
    const second = await remove(['prod']);
    expect(new Set(second.removed)).toEqual(
      new Set(['prod:DB_PASSWORD', 'prod:SITE_URL', 'prod:KUBECONFIG_B64', 'prod']),
    );
    expect(gh.envs.prod).toBeUndefined();
    expect(warns).toEqual([]);
  });

  it('a copy that fails and one a workflow reads, in one Environment: the KUBECONFIG_B64 lines are said once', async () => {
    gh.envs.prod = seeded();
    gh.fail.push({
      match: /environments\/prod\/variables\/SITE_URL$/,
      stderr: 'gh: Server Error (HTTP 502)',
    });
    const dir = project({
      '.github/workflows/migrate.yml':
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
        'jobs:\n  m:\n    environment: prod\n    env:\n      DB: ${{ secrets.DB_PASSWORD }}\n',
    });
    const result = await remove(['prod'], dir);
    expect(result.failed).toEqual(['prod:SITE_URL']);
    expect(result.kept).toEqual(['prod:DB_PASSWORD']);
    expect(warns).toEqual([
      [
        'could not remove these copies an earlier vibecarbon made at github for its old deploy ' +
          'workflow (gh said: gh: Server Error (HTTP 502)), so they stay:',
        'prod: SITE_URL (variable)',
        'KUBECONFIG_B64, a cluster-admin credential nothing vibecarbon runs needs now, stays in ' +
          'prod with them, so the next run finds them.',
        'run this again:',
        'vibecarbon configure cicd prod',
        'or delete each with gh:',
        'gh variable delete SITE_URL --env prod --repo acme/shop',
        'gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop',
      ].join('\n'),
      [
        'kept these copies an earlier vibecarbon made at github for its old deploy workflow, ' +
          'since a workflow still reads them:',
        'prod: DB_PASSWORD (secret), since .github/workflows/migrate.yml reads it',
        'delete each with gh:',
        'gh secret delete DB_PASSWORD --env prod --repo acme/shop',
      ].join('\n'),
    ]);
    // Once each across both warnings.
    const all = warns.join('\n');
    expect(all.match(/KUBECONFIG_B64, a cluster-admin credential/g)).toHaveLength(1);
    expect(all.match(/gh secret delete KUBECONFIG_B64 /g)).toHaveLength(1);
  });

  it('an Environment left holding only variables of no known copy is looked at with gh variable list', async () => {
    gh.envs.prod = seeded({ vars: ['MY_VAR'] });
    await remove(['prod']);
    expect(infos.slice(1)).toEqual([
      'the github environment prod still holds MY_VAR, which this version does not know an ' +
        'earlier vibecarbon copied there, so it stays. look with:\n' +
        'gh variable list --env prod --repo acme/shop',
    ]);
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
        'jobs:\n  m:\n    environment: prod\n    env:\n      DB: ${{ secrets.DB_PASSWORD }}\n      URL: ${{ vars.SITE_URL }}\n',
      [DEPLOY_WORKFLOW]: readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml'),
    });
    const result = await remove(['prod'], dir);
    expect(result.kept).toEqual(['prod:DB_PASSWORD', 'prod:SITE_URL']);
    // KUBECONFIG_B64 stays with them, so a later run finds them.
    expect(gh.envs.prod).toEqual({
      secrets: ['DB_PASSWORD', 'KUBECONFIG_B64'],
      vars: ['SITE_URL'],
      rules: undefined,
    });
    expect(result.removed).not.toContain('prod:KUBECONFIG_B64');
    expect(warns).toEqual([
      [
        'kept these copies an earlier vibecarbon made at github for its old deploy workflow, ' +
          'since a workflow still reads them:',
        'prod: DB_PASSWORD (secret) and SITE_URL (variable), since .github/workflows/migrate.yml ' +
          'reads them',
        'KUBECONFIG_B64, a cluster-admin credential nothing vibecarbon runs needs now, stays in ' +
          'prod with them, so the next run finds them.',
        'once no workflow reads them, run this again:',
        'vibecarbon configure cicd prod',
        'or delete each with gh:',
        'gh secret delete DB_PASSWORD --env prod --repo acme/shop',
        'gh variable delete SITE_URL --env prod --repo acme/shop',
        'gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop',
      ].join('\n'),
    ]);

    // Once that workflow is gone, the rerun the warning says finishes the job.
    warns.length = 0;
    const after = await remove(['prod'], project());
    expect(after.removed).toEqual([
      'prod:DB_PASSWORD',
      'prod:SITE_URL',
      'prod:KUBECONFIG_B64',
      'prod',
    ]);
    expect(gh.envs.prod).toBeUndefined();
    expect(warns).toEqual([]);

    // A deploy.yml someone changed is a reader like any other: the
    // cluster-admin credential stays, and the warning says what it is.
    gh.envs.prod = seeded();
    gh.calls = [];
    warns.length = 0;
    const changed = project({
      [DEPLOY_WORKFLOW]: `${readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml')}# ours\n`,
    });
    const kept = await remove(['prod'], changed);
    // It reads every secret at once (toJSON(secrets)), so every copy stays:
    // the app's secrets it applies with them.
    expect(deletes()).toEqual([]);
    expect(gh.envs.prod).toEqual(seeded());
    // Every copy kept, by name; KUBECONFIG_B64 stays with them.
    expect(kept.kept).toHaveLength(V0541_SECRETS.length - 1 + V0541_VARS.length);
    const line = warns[0].split('\n')[1];
    expect(line.startsWith('prod: ')).toBe(true);
    expect(line).toContain(' (secrets) and ');
    expect(
      line.endsWith(
        ` (variables), since ${DEPLOY_WORKFLOW} reads every one at once, with toJSON(secrets)`,
      ),
    ).toBe(true);
    for (const name of [...V0541_SECRETS, ...V0541_VARS].filter((n) => n !== 'KUBECONFIG_B64')) {
      expect(line).toMatch(new RegExp(`[ ,]${name}[ ,]`));
    }
    expect(warns[0]).toContain(
      '\nKUBECONFIG_B64, a cluster-admin credential nothing vibecarbon runs needs now, stays in ' +
        'prod with them, so the next run finds them.\n',
    );
    expect(warns[0].split('\n').at(-1)).toBe(
      'gh secret delete KUBECONFIG_B64 --env prod --repo acme/shop',
    );
  });

  for (const [what, read, how] of [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
    ['the whole secrets context as json', '${{ toJSON(secrets) }}', 'toJSON(secrets)'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
    ['the whole vars context as json', '${{ toJson(VARS) }}', 'toJSON(vars)'],
    [
      'a lookup by expression',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
      '${{ secrets[matrix.name] }}',
      'a secrets[...] lookup by expression',
    ],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
    ['the object filter', "${{ join(secrets.*, ',') }}", 'the secrets.* filter'],
  ] as const) {
    it(`a job in the environment that reads every name at once (${what}) keeps every copy, and says why`, async () => {
      gh.envs.prod = seeded();
      const workflow = `jobs:\n  s:\n    environment: prod\n    env:\n      ALL: ${read}\n`;
      const result = await remove(['prod'], project({ '.github/workflows/sync.yml': workflow }));
      expect(deletes()).toEqual([]);
      expect(result.removed).toEqual([]);
      expect(gh.envs.prod).toEqual(seeded());
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain(
        `since .github/workflows/sync.yml reads every one at once, with ${how}`,
      );
    });

    it(`a job in no environment that reads every name at once (${what}) reads the repo's own, and keeps nothing`, async () => {
      gh.envs.prod = seeded();
      const workflow = `jobs:\n  s:\n    runs-on: ubuntu-latest\n    env:\n      ALL: ${read}\n`;
      const result = await remove(['prod'], project({ '.github/workflows/sync.yml': workflow }));
      expect(result.kept).toEqual([]);
      expect(result.removed).toContain('prod:KUBECONFIG_B64');
      expect(gh.envs.prod).toBeUndefined();
      expect(warns).toEqual([]);
    });
  }

  it('a repo-level read of a same-named secret, in a job with no environment, keeps nothing: KUBECONFIG_B64 goes', async () => {
    gh.envs.prod = seeded();
    const dir = project({
      '.github/workflows/migrate.yml':
        'on: push\njobs:\n  m:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./migrate\n' +
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
        '        env:\n          DB: ${{ secrets.DB_PASSWORD }}\n          K: ${{ secrets.KUBECONFIG_B64 }}\n',
    });
    const result = await remove(['prod'], dir);
    expect(result.kept).toEqual([]);
    expect(result.removed).toContain('prod:DB_PASSWORD');
    expect(result.removed).toContain('prod:KUBECONFIG_B64');
    expect(gh.envs.prod).toBeUndefined();
    expect(warns).toEqual([]);
  });

  it('a read in a job that names another environment keeps nothing here; the one it names keeps its copy', async () => {
    gh.envs.prod = seeded();
    gh.envs.staging = seeded();
    const dir = project({
      // Steps listed at the key's own indent, and comments on the key lines.
      '.github/workflows/migrate.yml':
        'jobs:\n  m: # migrations\n    environment: staging # theirs\n    steps:\n    - run: ./migrate\n' +
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
        '      env:\n        DB: ${{ secrets.DB_PASSWORD }}\n',
    });
    const result = await remove(['prod', 'staging'], dir);
    expect(gh.envs.prod).toBeUndefined();
    expect(result.kept).toEqual(['staging:DB_PASSWORD']);
    expect(gh.envs.staging.secrets).toEqual(['DB_PASSWORD', 'KUBECONFIG_B64']);
  });

  for (const [what, environment] of [
    ['a quoted name', "'prod'"],
    ['the block form', '\n      name: prod\n      url: https://shop.example.com'],
    ['the flow form', '{ name: "prod", url: https://shop.example.com }'],
    ['a name in another case', 'Prod'],
    // GitHub's YAML decodes the escape to prod; this reads it as may name any.
    ['a double-quoted name with an escape', '"pro\\x64"'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
    ['an expression it may resolve to', '${{ matrix.target }}'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
    ['a block form named by an expression', '\n      name: ${{ inputs.env }}'],
  ] as const) {
    it(`a job whose environment names it as ${what} reads its copy`, async () => {
      gh.envs.prod = seeded();
      const dir = project({
        '.github/workflows/db.yml':
          `jobs:\n  d:\n    runs-on: ubuntu-latest\n    environment: ${environment}\n    steps:\n` +
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
          '    - run: ./db\n      env:\n        DB: ${{ secrets.DB_PASSWORD }}\n',
      });
      const result = await remove(['prod'], dir);
      expect(result.kept).toEqual(['prod:DB_PASSWORD']);
      expect(gh.envs.prod.secrets).toEqual(['DB_PASSWORD', 'KUBECONFIG_B64']);
    });
  }

  for (const [what, environment] of [
    ['the block form', '\n      name: staging\n      url: https://staging.example.com'],
    ['the flow form', '{ name: staging, url: https://staging.example.com }'],
  ] as const) {
    it(`a job whose environment names another one in ${what} reads none of its copies`, async () => {
      gh.envs.prod = seeded();
      const dir = project({
        '.github/workflows/db.yml':
          `jobs:\n  d:\n    runs-on: ubuntu-latest\n    environment: ${environment}\n    steps:\n` +
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
          '    - run: ./db\n      env:\n        DB: ${{ secrets.DB_PASSWORD }}\n',
      });
      const result = await remove(['prod'], dir);
      expect(result.kept).toEqual([]);
      expect(gh.envs.prod).toBeUndefined();
    });
  }

  it("the workflow's own env reads a copy only beside a job that runs in the environment", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
    const top = 'on: push\nenv:\n  DB: ${{ secrets.DB_PASSWORD }}\njobs:\n';
    gh.envs.prod = seeded();
    let result = await remove(
      ['prod'],
      project({ '.github/workflows/a.yml': `${top}  a:\n    environment: prod\n    steps: []\n` }),
    );
    expect(result.kept).toEqual(['prod:DB_PASSWORD']);
    gh.envs.prod = seeded();
    warns.length = 0;
    result = await remove(
      ['prod'],
      project({ '.github/workflows/a.yml': `${top}  a:\n    runs-on: ubuntu-latest\n` }),
    );
    expect(result.kept).toEqual([]);
    expect(gh.envs.prod).toBeUndefined();
  });

  it('the configure cicd docs give the rule this run keeps by: the environment a job names', () => {
    const docs = readRepoFile('carbon/content/docs/cli.mdx').replace(/\s+/g, ' ');
    expect(docs).toContain(
      "GitHub hands a job an Environment's secrets and variables only when the job names that " +
        'Environment, so a read counts only in a job whose `environment:` names it',
    );
    expect(docs).toContain(
      '`secrets: inherit` passes on only repo and organization secrets, so neither keeps anything.',
    );
    expect(docs).toContain('and the run says that is why.');
    // The old rule kept every copy for secrets: inherit.
    expect(docs).not.toMatch(/`secrets\[matrix\.name\]`, `secrets: inherit`/);
  });

  it('secrets: inherit hands no environment secret on: alone it keeps nothing', async () => {
    gh.envs.prod = seeded();
    const dir = project({
      '.github/workflows/call.yml':
        'jobs:\n  call:\n    uses: ./.github/workflows/ship.yml\n    secrets: inherit\n',
      '.github/workflows/ship.yml':
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
        'on: workflow_call\njobs:\n  s:\n    runs-on: ubuntu-latest\n    env:\n      DB: ${{ secrets.DB_PASSWORD }}\n',
    });
    const result = await remove(['prod'], dir);
    expect(result.kept).toEqual([]);
    expect(gh.envs.prod).toBeUndefined();
  });

  it('a reusable workflow in this repo reads a copy where it names the environment itself, or a job that does calls it', async () => {
    const ship =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
      'on: workflow_call\njobs:\n  s:\n    runs-on: ubuntu-latest\n    env:\n      DB: ${{ secrets.DB_PASSWORD }}\n';
    // It names the environment itself.
    gh.envs.prod = seeded();
    let result = await remove(
      ['prod'],
      project({
        '.github/workflows/call.yml': 'jobs:\n  call:\n    uses: ./.github/workflows/ship.yml\n',
        '.github/workflows/ship.yml': ship.replace('runs-on:', 'environment: prod\n    runs-on:'),
      }),
    );
    expect(result.kept).toEqual(['prod:DB_PASSWORD']);
    expect(warns[0]).toContain('since .github/workflows/ship.yml reads it');
    // A job that names it calls it, and what it calls in turn.
    gh.envs.prod = seeded();
    warns.length = 0;
    result = await remove(
      ['prod'],
      project({
        '.github/workflows/call.yml':
          'jobs:\n  call:\n    environment: prod\n    uses: ./.github/workflows/hop.yml\n',
        '.github/workflows/hop.yml':
          'on: workflow_call\njobs:\n  h:\n    uses: ./.github/workflows/ship.yml\n',
        '.github/workflows/ship.yml': ship,
      }),
    );
    expect(result.kept).toEqual(['prod:DB_PASSWORD']);
    // One it calls that is not here may read anything: every copy stays, and the line says why.
    gh.envs.prod = seeded();
    gh.calls = [];
    warns.length = 0;
    result = await remove(
      ['prod'],
      project({
        '.github/workflows/call.yml':
          'jobs:\n  call:\n    environment: prod\n    uses: ./.github/workflows/gone.yml\n',
      }),
    );
    expect(deletes()).toEqual([]);
    expect(warns[0]).toContain(
      'since .github/workflows/call.yml calls ./.github/workflows/gone.yml, which is not in this ' +
        "project, so vibecarbon can't see what it reads",
    );
  });

  for (const [what, workflow] of [
    [
      'a job written as a flow mapping',
      'jobs:\n  call: { uses: acme/ops/.github/workflows/ship.yml@v1 }\n',
    ],
    ['a quoted uses key', 'jobs:\n  call:\n    "uses": acme/ops/.github/workflows/ship.yml@v1\n'],
    [
      'a folded scalar',
      'jobs:\n  call:\n    uses: >-\n      acme/ops/.github/workflows/ship.yml@v1\n',
    ],
    [
      'an alias',
      'x-ref: &r acme/ops/.github/workflows/ship.yml@v1\njobs:\n  call:\n    uses: *r\n',
    ],
  ] as const) {
    it(`a reusable workflow from another repo called through ${what} keeps every copy`, async () => {
      gh.envs.prod = seeded();
      const result = await remove(['prod'], project({ '.github/workflows/sync.yml': workflow }));
      // Every copy kept, KUBECONFIG_B64 with them.
      expect(deletes()).toEqual([]);
      expect(result.kept).toContain('prod:DB_PASSWORD');
      expect(gh.envs.prod).toEqual(seeded());
      expect(warns[0]).toContain(
        'since .github/workflows/sync.yml calls acme/ops/.github/workflows/ship.yml@v1, a workflow ' +
          "in another repo that vibecarbon can't read, and a job there may run in the prod environment",
      );
    });
  }

  it('a reusable workflow from another repo still keeps every copy, KUBECONFIG_B64 among them, and the warning says why', async () => {
    gh.envs.prod = seeded();
    gh.envs['prod-standby'] = { secrets: ['KUBECONFIG_B64'], vars: [] };
    const dir = project({
      '.github/workflows/sync.yml':
        'jobs:\n  call:\n    uses: acme/ops/.github/workflows/ship.yml@v1\n    secrets: inherit\n',
    });
    const result = await remove(['prod', 'prod-standby'], dir);
    expect(deletes()).toEqual([]);
    expect(result.kept).toContain('prod-standby:KUBECONFIG_B64');
    expect(gh.envs.prod).toEqual(seeded());
    const lines = warns[0].split('\n');
    const why =
      'since .github/workflows/sync.yml calls acme/ops/.github/workflows/ship.yml@v1, a workflow ' +
      "in another repo that vibecarbon can't read, and a job there may run in the";
    expect(lines[1]).toMatch(/^prod: /);
    expect(lines[1]).toContain(`${why} prod environment, where it can read every copy`);
    expect(lines[2]).toBe(
      `prod-standby: KUBECONFIG_B64 (secret), ${why} prod-standby environment, where it can read every copy`,
    );
  });

  for (const [what, workflow] of [
    [
      'an anchor and alias',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
      'x-env: &db\n  DB: ${{ secrets.DB_PASSWORD }}\njobs:\n  d:\n    runs-on: ubuntu-latest\n    env: *db\n',
    ],
    [
      'a job written as a flow mapping',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
      "jobs:\n  d: { environment: prod, env: { DB: '${{ secrets.DB_PASSWORD }}' } }\n",
    ],
  ] as const) {
    it(`a workflow with ${what} is read whole, as one that may name any environment`, async () => {
      gh.envs.prod = seeded();
      const result = await remove(['prod'], project({ '.github/workflows/db.yml': workflow }));
      expect(result.kept).toEqual(['prod:DB_PASSWORD']);
    });
  }

  it('a name read in another case is read: github matches names whatever their case', async () => {
    gh.envs.prod = seeded();
    const dir = project({
      '.github/workflows/db.yml':
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow's own expressions
        'jobs:\n  d:\n    environment: prod\n    env:\n      DB: ${{ Secrets.db_password }}\n',
    });
    const result = await remove(['prod'], dir);
    expect(result.kept).toEqual(['prod:DB_PASSWORD']);
    expect(gh.envs.prod.secrets).toEqual(['DB_PASSWORD', 'KUBECONFIG_B64']);
  });

  it('a retired deploy.yml checked out with CRLF line endings reads nothing either', async () => {
    gh.envs.prod = seeded();
    const dir = project({
      [DEPLOY_WORKFLOW]: readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml').replace(
        /\n/g,
        '\r\n',
      ),
    });
    const result = await remove(['prod'], dir);
    expect(result.kept).toEqual([]);
    expect(gh.envs.prod).toBeUndefined();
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
      fn.indexOf('await lockDeployBranch({ owner, repo, environment, keep });'),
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
      // The TLS_CERT_* vars it spread in (gitopsTlsCertificateVars).
      const tls = src.match(/@returns \{\{ (TLS_CERT_ISSUER: string[^}]*)\}\}/)?.[1] ?? '';
      const tlsNames = [...tls.matchAll(/([A-Z][A-Z0-9_]+):/g)].map((m) => m[1]);
      expect(tlsNames.length).toBe(3);
      for (const name of tlsNames) expect(V0541_VARS).toContain(name);
    },
  );

  it.skipIf(shallow || !hasTag)(
    "every feature key v0.54.1's own registry fed the seeding is on the list",
    async () => {
      // The release's registry itself, which imports nothing: the keys
      // buildPerEnvSecrets spread in (featureSecretKeys, featureConfigKeys).
      const registry = execFileSync('git', ['show', 'v0.54.1:src/lib/config-registry.js'], {
        cwd: REPO_ROOT,
        env: gitSafeEnv(),
        encoding: 'utf-8',
      });
      expect(registry).not.toMatch(/^import /m);
      const file = join(createTempDir('vc-registry-v0541-'), 'config-registry.mjs');
      writeFileSync(file, registry);
      const old = (await import(file)) as {
        featureSecretKeys: () => string[];
        featureConfigKeys: () => string[];
      };
      const keys = [...new Set([...old.featureSecretKeys(), ...old.featureConfigKeys()])];
      expect(keys.length).toBeGreaterThan(20);
      // All of them. (The four names the terminology census keeps out of
      // every file here came from seedings before v0.50.0; an Environment
      // still holding them is named from GitHub's own listing.)
      expect(keys.filter((name) => !V0541_SECRETS.includes(name))).toEqual([]);
    },
  );
});
