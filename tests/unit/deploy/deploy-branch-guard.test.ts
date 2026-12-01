/**
 * Only a build of main can move vibecarbon/deploy (deploy-branch-guard.js):
 * `configure cicd <env>` gives the repo a write deploy key whose private half
 * lives only in the vibecarbon-deploy environment, which only main may
 * deploy to, and a ruleset whose only bypass is a deploy key. A rerun
 * rotates the key and updates the ruleset in place. Where GitHub can't lock
 * the branch, an unprotected main goes on with one line, and a protected one
 * stops before any key exists.
 *
 * gh is a fake GitHub here, which keeps what it was asked to set and
 * answers from it; the order of what it was asked is part of the contract.
 * No private key is ever printed: each check on one is a yes or no.
 */
import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

const h = vi.hoisted(() => ({
  calls: [] as Array<{ argv: string[]; input?: string }>,
  gh: (_argv: string[], _input?: string): string => '',
}));

vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: async (argv: string[], { input }: { input?: string } = {}) => {
    h.calls.push({ argv, input });
    return h.gh(argv, input);
  },
}));

const {
  DEPLOY_BRANCH_ENVIRONMENT,
  DEPLOY_BRANCH_KEY_SECRET,
  DEPLOY_BRANCH_KEY_TITLE,
  DEPLOY_BRANCH_RULESET,
  deployBranchRuleset,
  generateDeployBranchKeyPair,
  guardDeployBranch,
} = await import('../../../src/lib/deploy/k8s/deploy-branch-guard.js');

/** What runCommandAsync throws for a gh that exited 1 with this stderr. */
const ghFailed = (argv: string[], stderr: string) =>
  Object.assign(new Error(`Command failed: ${argv.join(' ')}\n${stderr}`), { status: 1, stderr });

type Key = { id: number; title: string; read_only: boolean };
type GitHub = {
  /** `.permissions.admin` as gh prints it, or stderr for a read that fails. */
  admin: string;
  adminRefused: string | null;
  /** stderr for a refused environment write, or null when it takes it. */
  environmentRefused: string | null;
  policies: Array<{ id: number; name: string; type?: string }>;
  /** stderr for a refused ruleset write, or null when it takes it. */
  rulesetRefused: string | null;
  rulesets: Array<{ id: number; name: string; source_type: string }>;
  /** The bodies of every ruleset write, parsed. */
  rulesetBodies: unknown[];
  keys: Key[];
  /** Which secret stores hold the key's secret. */
  secrets: Set<'environment' | 'repository'>;
  /** The last secret value set, kept here to be checked, never printed. */
  lastSecret: string | null;
  /** classic protection on main, or a 404 for a main that doesn't exist. */
  classic: 'true' | 'false' | '404';
  /** the active rules on main, or stderr for a read that fails */
  mainRules: string[] | string;
  failSecretSet: string | null;
  failKeyDelete: string | null;
  failKeyAdd: string | null;
  failSecretDelete: string | null;
  nextId: number;
};

const REPO = 'repos/acme/shop';
const ENV_PATH = `${REPO}/environments/${DEPLOY_BRANCH_ENVIRONMENT}`;

function newGitHub(over: Partial<GitHub> = {}): GitHub {
  return {
    admin: 'true',
    adminRefused: null,
    environmentRefused: null,
    policies: [],
    rulesetRefused: null,
    rulesets: [],
    rulesetBodies: [],
    keys: [],
    secrets: new Set(),
    lastSecret: null,
    classic: 'false',
    mainRules: [],
    failSecretSet: null,
    failKeyDelete: null,
    failKeyAdd: null,
    failSecretDelete: null,
    nextId: 500,
    ...over,
  };
}

/** A fake GitHub that answers every gh call the guard makes, from `gh`'s state. */
function fake(gh: GitHub) {
  return (argv: string[], input?: string): string => {
    const a = argv.slice(1);
    const fail = (stderr: string): never => {
      throw ghFailed(argv, stderr);
    };
    if (a[0] === 'secret') {
      const store = a.includes('--env') ? 'environment' : 'repository';
      expect(a.slice(2, 5)).toEqual([DEPLOY_BRANCH_KEY_SECRET, '--repo', 'acme/shop']);
      if (a[1] === 'set') {
        if (gh.failSecretSet) fail(gh.failSecretSet);
        gh.secrets.add(store);
        gh.lastSecret = input ?? null;
        return '';
      }
      if (gh.failSecretDelete) fail(gh.failSecretDelete);
      if (!gh.secrets.has(store)) fail('HTTP 404: Not Found');
      gh.secrets.delete(store);
      return '';
    }
    const method = a.includes('-X') ? a[a.indexOf('-X') + 1] : 'GET';
    const path = a.find((x) => x.startsWith('repos/')) ?? '';
    const lines = (items: unknown[]) => items.map((item) => `${JSON.stringify(item)}\n`).join('');
    if (method === 'GET' && path === REPO) {
      if (gh.adminRefused) fail(gh.adminRefused);
      return `${gh.admin}\n`;
    }
    if (path === ENV_PATH && method === 'PUT') {
      if (gh.environmentRefused) fail(gh.environmentRefused);
      expect(JSON.parse(input ?? '')).toEqual({
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      });
      return 'true\n';
    }
    if (path === `${ENV_PATH}/deployment-branch-policies`) {
      if (method === 'GET') return lines(gh.policies);
      const name = a[a.indexOf('-f') + 1].replace(/^name=/, '');
      const type = a[a.lastIndexOf('-f') + 1].replace(/^type=/, '');
      gh.policies.push({ id: gh.nextId, name, type });
      return `${gh.nextId++}\n`;
    }
    if (path.startsWith(`${ENV_PATH}/deployment-branch-policies/`) && method === 'DELETE') {
      const id = Number(path.split('/').at(-1));
      gh.policies = gh.policies.filter((policy) => policy.id !== id);
      return '';
    }
    if (path === `${REPO}/rulesets`) {
      if (method === 'GET') return lines(gh.rulesets);
      if (gh.rulesetRefused) fail(gh.rulesetRefused);
      gh.rulesetBodies.push(JSON.parse(input ?? ''));
      gh.rulesets.push({ id: gh.nextId, name: DEPLOY_BRANCH_RULESET, source_type: 'Repository' });
      return `${gh.nextId++}\n`;
    }
    if (path.startsWith(`${REPO}/rulesets/`) && method === 'PUT') {
      if (gh.rulesetRefused) fail(gh.rulesetRefused);
      gh.rulesetBodies.push(JSON.parse(input ?? ''));
      return `${path.split('/').at(-1)}\n`;
    }
    if (path === `${REPO}/keys`) {
      if (method === 'GET') return lines(gh.keys);
      if (gh.failKeyAdd) fail(gh.failKeyAdd);
      const title = a[a.indexOf('-f') + 1].replace(/^title=/, '');
      const readOnly = a[a.indexOf('-F') + 1] === 'read_only=true';
      gh.keys.push({ id: gh.nextId, title, read_only: readOnly });
      return `${gh.nextId++}\n`;
    }
    if (path.startsWith(`${REPO}/keys/`) && method === 'DELETE') {
      if (gh.failKeyDelete) fail(gh.failKeyDelete);
      const id = Number(path.split('/').at(-1));
      gh.keys = gh.keys.filter((key) => key.id !== id);
      return '';
    }
    if (path === `${REPO}/branches/main`) {
      if (gh.classic === '404') fail('gh: Branch not found (HTTP 404)');
      return `${gh.classic}\n`;
    }
    if (path === `${REPO}/rules/branches/main`) {
      if (typeof gh.mainRules === 'string') fail(gh.mainRules);
      return (gh.mainRules as string[]).map((type) => `${type}\n`).join('');
    }
    throw new Error(`unexpected gh ${a.join(' ')}`);
  };
}

/** One line per gh call: its method and what it named. */
const steps = () =>
  h.calls.map(({ argv }) => {
    const a = argv.slice(1);
    if (a[0] === 'secret') return `secret ${a[1]} ${a.includes('--env') ? 'environment' : 'repo'}`;
    const method = a.includes('-X') ? a[a.indexOf('-X') + 1] : 'GET';
    const path = (a.find((x) => x.startsWith('repos/')) ?? '').replace(`${REPO}`, '');
    return `${method} ${path.replace(`/environments/${DEPLOY_BRANCH_ENVIRONMENT}`, '/environment') || '/'}`;
  });

/**
 * Whether `privateKey` is an unencrypted OpenSSH ed25519 key whose public
 * half is `publicKey`: the format's fields, then the seed's own public key.
 * A yes or no, so a failing check prints no key.
 */
function isOpenSshKeyFor(privateKey: string | null, publicKey: string): boolean {
  const m =
    /^-----BEGIN OPENSSH PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END OPENSSH PRIVATE KEY-----\n$/.exec(
      privateKey ?? '',
    );
  if (!m || m[1].split('\n').some((line) => line.length > 70)) return false;
  const body = Buffer.from(m[1].replace(/\n/g, ''), 'base64');
  let at = 0;
  const take = (buf: Buffer, n: number) => {
    const out = buf.subarray(at, at + n);
    at += n;
    return out;
  };
  function readField(buf: Buffer) {
    const n = buf.readUInt32BE(at);
    at += 4;
    return take(buf, n);
  }
  const magic = 'openssh-key-v1\0';
  if (take(body, magic.length).toString('binary') !== magic) return false;
  if (readField(body).toString() !== 'none' || readField(body).toString() !== 'none') return false;
  if (readField(body).length !== 0 || body.readUInt32BE(at) !== 1) return false;
  at += 4;
  const publicBlob = readField(body);
  if (publicBlob.toString('base64') !== publicKey.split(' ')[1]) return false;
  const section = readField(body);
  if (at !== body.length || section.length % 8 !== 0) return false;
  at = 0;
  const check = take(section, 8);
  if (!check.subarray(0, 4).equals(check.subarray(4))) return false;
  if (readField(section).toString() !== 'ssh-ed25519') return false;
  const pub = readField(section);
  const both = readField(section);
  if (pub.length !== 32 || both.length !== 64 || !both.subarray(32).equals(pub)) return false;
  if (readField(section).toString() !== DEPLOY_BRANCH_KEY_TITLE) return false;
  const padding = section.subarray(at);
  if (!padding.equals(Buffer.from(Array.from({ length: padding.length }, (_, i) => i + 1)))) {
    return false;
  }
  // The public blob is the type and the key, as the private section has them.
  if (!publicBlob.equals(section.subarray(8, 59))) return false;
  const seed = both.subarray(0, 32);
  let derived: string | undefined;
  try {
    const key = createPrivateKey({
      key: {
        kty: 'OKP',
        crv: 'Ed25519',
        d: seed.toString('base64url'),
        x: pub.toString('base64url'),
      },
      format: 'jwk',
    });
    derived = createPublicKey(key).export({ format: 'jwk' }).x;
  } catch {
    return false;
  }
  return derived === pub.toString('base64url');
}

const hasSshKeygen = (() => {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
    return true;
  } catch (err) {
    // `-?` exits 1 with its usage; only a missing binary is ENOENT.
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
})();

/** The guard, with what it said collected. */
async function guard(gh: GitHub) {
  h.gh = fake(gh);
  const infos: string[] = [];
  const warns: string[] = [];
  const result = await guardDeployBranch({
    owner: 'acme',
    repo: 'shop',
    environment: 'prod',
    info: (line: string) => infos.push(line),
    warn: (line: string) => warns.push(line),
  }).then(
    (value) => ({ value, error: null as Error | null }),
    (error: Error) => ({ value: null, error }),
  );
  return { ...result, infos, warns };
}

/** The ruleset as it was proven on github.com on 2026-12-01, spelled out. */
const VERIFIED_RULESET = {
  name: 'vibecarbon deploy branch',
  target: 'branch',
  enforcement: 'active',
  conditions: { ref_name: { include: ['refs/heads/vibecarbon/deploy'], exclude: [] } },
  rules: [
    { type: 'creation' },
    { type: 'update' },
    { type: 'deletion' },
    { type: 'non_fast_forward' },
  ],
  bypass_actors: [{ actor_id: null, actor_type: 'DeployKey', bypass_mode: 'always' }],
};

beforeEach(() => {
  h.calls.length = 0;
  h.gh = () => '';
});

describe('generateDeployBranchKeyPair', () => {
  it('makes an OpenSSH ed25519 pair, fresh every call', () => {
    const { privateKey, publicKey } = generateDeployBranchKeyPair();
    expect(publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    expect(isOpenSshKeyFor(privateKey, publicKey)).toBe(true);
    const again = generateDeployBranchKeyPair();
    expect(again.publicKey).not.toBe(publicKey);
    expect(again.privateKey === privateKey).toBe(false);
  });

  it.runIf(hasSshKeygen)(
    "ssh reads it: this machine's ssh-keygen gives back its public half",
    () => {
      // The runner's ssh refuses a PKCS8 ed25519 key, which is why this one is
      // OpenSSH's own format.
      const { privateKey, publicKey } = generateDeployBranchKeyPair();
      const dir = createTempDir('vc-deploy-branch-key-');
      const file = join(dir, 'key');
      try {
        writeFileSync(file, privateKey, { mode: 0o600 });
        let read = '';
        try {
          read = execFileSync('ssh-keygen', ['-y', '-f', file], {
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
          });
        } catch {
          read = '';
        }
        expect(read.trim().split(' ').slice(0, 2).join(' ') === publicKey).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('guardDeployBranch: a first setup', () => {
  it('makes the environment, its main-only policy and the ruleset, then the key and its secret', async () => {
    const gh = newGitHub({
      keys: [{ id: 3, title: 'vibecarbon flux prod', read_only: true }],
    });
    const { value, error, infos, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(steps()).toEqual([
      'GET /',
      'PUT /environment',
      'GET /environment/deployment-branch-policies',
      'POST /environment/deployment-branch-policies',
      'GET /rulesets',
      'POST /rulesets',
      'POST /keys',
      'secret set environment',
      'secret delete repo',
      'GET /keys',
    ]);
    expect(gh.policies).toEqual([{ id: 500, name: 'main', type: 'branch' }]);
    expect(gh.rulesetBodies).toEqual([VERIFIED_RULESET]);
    expect(deployBranchRuleset()).toEqual(VERIFIED_RULESET);
    // One write key, ours, beside Flux's read-only one; its private half in
    // the environment's secret only.
    const ours = gh.keys.filter((key) => key.title === DEPLOY_BRANCH_KEY_TITLE);
    expect(ours).toEqual([{ id: 502, title: 'vibecarbon deploy branch', read_only: false }]);
    expect([...gh.secrets]).toEqual(['environment']);
    const added = h.calls.find(
      ({ argv }) => argv.includes('POST') && argv.includes(`${REPO}/keys`),
    );
    const publicKey = (added?.argv.find((x) => x.startsWith('key=')) ?? '').slice(4);
    expect(isOpenSshKeyFor(gh.lastSecret, publicKey)).toBe(true);
    // The private half reaches gh on stdin only, never argv.
    const secretBody = gh.lastSecret ?? '';
    expect(h.calls.some(({ argv }) => argv.some((x) => x.includes(secretBody.slice(40, 80))))).toBe(
      false,
    );
    expect(value).toEqual({ locked: true, store: 'environment', keyId: 502, removed: [] });
    expect(infos).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('the names match: ours apart from Flux, the environment and the secret the job reads', () => {
    expect(DEPLOY_BRANCH_ENVIRONMENT).toBe('vibecarbon-deploy');
    expect(DEPLOY_BRANCH_KEY_SECRET).toBe('VIBECARBON_DEPLOY_KEY');
    expect(DEPLOY_BRANCH_KEY_TITLE).toBe('vibecarbon deploy branch');
    expect(DEPLOY_BRANCH_KEY_TITLE).not.toMatch(/^vibecarbon flux /);
  });

  it('someone who is not an admin is stopped before anything is written', async () => {
    const { error } = await guard(newGitHub({ admin: 'false' }));
    expect(error?.message).toBe(
      "keeping vibecarbon/deploy to main's builds needs admin rights on acme/shop: it adds a " +
        'deploy key, an environment and a ruleset there. ask an admin to give you admin, or to ' +
        'run vibecarbon configure cicd prod',
    );
    expect(steps()).toEqual(['GET /']);
    h.calls.length = 0;
    const unread = await guard(newGitHub({ adminRefused: 'gh: Server Error (HTTP 502)' }));
    expect(unread.error?.message).toBe(
      'github would not say what you may change on acme/shop (gh: Server Error (HTTP 502)), so ' +
        'nothing was changed there or handed to flux. try again in a minute: vibecarbon ' +
        'configure cicd prod',
    );
    expect(steps()).toEqual(['GET /']);
  });

  it('a key github would not add stops the run, and no secret is written', async () => {
    const forbidden = await guard(newGitHub({ failKeyAdd: 'gh: Not Found (HTTP 404)' }));
    expect(forbidden.error?.message).toBe(
      'adding a deploy key to acme/shop needs admin rights on the repo. ask an admin to give ' +
        'you admin, or to run vibecarbon configure cicd prod',
    );
    h.calls.length = 0;
    const gh = newGitHub({ failKeyAdd: 'gh: Validation Failed (HTTP 422)' });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'github would not add the "vibecarbon deploy branch" deploy key to acme/shop (gh: ' +
        'Validation Failed (HTTP 422)), so vibecarbon/deploy still moves with the key it had, ' +
        'if any, and nothing was handed to flux. run this again: vibecarbon configure cicd prod',
    );
    expect(steps().at(-1)).toBe('POST /keys');
    expect(gh.secrets.size).toBe(0);
  });
});

describe('guardDeployBranch: a rerun', () => {
  it('rotates the key, updates the ruleset in place and puts the policy back to main alone', async () => {
    const gh = newGitHub({
      rulesets: [
        { id: 7, name: 'vibecarbon deploy branch', source_type: 'Organization' },
        { id: 8, name: 'vibecarbon deploy branch', source_type: 'Repository' },
        { id: 9, name: 'protect main', source_type: 'Repository' },
      ],
      policies: [
        { id: 20, name: 'main', type: 'branch' },
        { id: 21, name: 'dev/*', type: 'branch' },
        { id: 22, name: 'main', type: 'tag' },
      ],
      keys: [
        { id: 5, title: 'vibecarbon deploy branch', read_only: false },
        { id: 6, title: 'vibecarbon deploy branch', read_only: false },
        { id: 3, title: 'vibecarbon flux prod', read_only: true },
      ],
      secrets: new Set(['environment']),
    });
    const { value, error, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(steps()).toEqual([
      'GET /',
      'PUT /environment',
      'GET /environment/deployment-branch-policies',
      'DELETE /environment/deployment-branch-policies/21',
      'DELETE /environment/deployment-branch-policies/22',
      'GET /rulesets',
      'PUT /rulesets/8',
      'POST /keys',
      'secret set environment',
      'secret delete repo',
      'GET /keys',
      'DELETE /keys/5',
      'DELETE /keys/6',
    ]);
    // Updated in place, never made twice; the organization's is left alone.
    expect(gh.rulesets.filter((r) => r.name === DEPLOY_BRANCH_RULESET)).toHaveLength(2);
    expect(gh.rulesetBodies).toEqual([VERIFIED_RULESET]);
    expect(gh.policies).toEqual([{ id: 20, name: 'main', type: 'branch' }]);
    expect(gh.keys.map((key) => key.id)).toEqual([3, 500]);
    expect(value).toEqual({ locked: true, store: 'environment', keyId: 500, removed: [5, 6] });
    expect(warns).toEqual([]);
  });

  it('a lock that now holds moves the key out of a repo secret an earlier run used', async () => {
    const gh = newGitHub({ secrets: new Set(['repository']) });
    const { value, error } = await guard(gh);
    expect(error).toBeNull();
    expect([...gh.secrets]).toEqual(['environment']);
    expect(value?.store).toBe('environment');
  });

  it('a secret github would not take stops the run, and the old key stays', async () => {
    const gh = newGitHub({
      keys: [{ id: 5, title: 'vibecarbon deploy branch', read_only: false }],
      failSecretSet: 'gh: Server Error (HTTP 502)',
    });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'github took the new "vibecarbon deploy branch" deploy key on acme/shop but not the ' +
        'secret that holds it (gh: Server Error (HTTP 502)), so vibecarbon/deploy still moves ' +
        'with the key it had, if any. the next run replaces both: vibecarbon configure cicd prod',
    );
    expect(steps().at(-1)).toBe('secret set environment');
    expect(gh.keys.map((key) => key.id)).toEqual([5, 502]);
  });

  it('an old key it could not remove is said once, and the run goes on', async () => {
    const gh = newGitHub({
      keys: [{ id: 5, title: 'vibecarbon deploy branch', read_only: false }],
      failKeyDelete: 'gh: Server Error (HTTP 500)',
    });
    const { value, error, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(value?.removed).toEqual([]);
    expect(warns).toEqual([
      'the build has its new deploy key, but an old "vibecarbon deploy branch" key on acme/shop ' +
        'was not removed (gh: Server Error (HTTP 500)). it opens nothing now that the secret ' +
        'holds the new one, and the next configure cicd removes it. to remove it now, find its ' +
        'id with gh repo deploy-key list',
    ]);
  });
});

describe("guardDeployBranch: where github can't lock the branch", () => {
  const PLAN =
    'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)';

  it('main unprotected too: goes on with one line, the key in a repo secret', async () => {
    const gh = newGitHub({
      environmentRefused: PLAN,
      rulesetRefused: PLAN,
      secrets: new Set(['environment']),
    });
    const { value, error, infos, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(steps()).toEqual([
      'GET /',
      'PUT /environment',
      'GET /rulesets',
      'POST /rulesets',
      'GET /branches/main',
      'GET /rules/branches/main',
      'POST /keys',
      'secret set repo',
      'secret delete environment',
      'GET /keys',
    ]);
    expect(infos).toEqual([
      "vibecarbon/deploy is not locked to main's builds on acme/shop: github would not set up " +
        `the vibecarbon-deploy environment (${PLAN}) or the ruleset on vibecarbon/deploy ` +
        `(${PLAN}). main is not protected either, so anyone who can push to main can already ` +
        'change what flux runs, and nothing is lost. the build keeps its key in a repo secret ' +
        'here. a private repo gets rulesets and environments on github pro, team or ' +
        'enterprise, and a public one on any plan. to lock both, protect main there, then run ' +
        'vibecarbon configure cicd prod',
    ]);
    // The same deploy key and the same workflow: the job reads the secret by
    // name, and only one copy of it exists.
    expect(gh.keys).toEqual([{ id: 500, title: 'vibecarbon deploy branch', read_only: false }]);
    expect([...gh.secrets]).toEqual(['repository']);
    expect(value).toEqual({ locked: false, store: 'repository', keyId: 500, removed: [] });
    expect(warns).toEqual([]);
  });

  it('a main that does not exist yet counts as unprotected unless a ruleset covers it', async () => {
    const free = await guard(newGitHub({ rulesetRefused: PLAN, classic: '404' }));
    expect(free.error).toBeNull();
    expect(free.value?.locked).toBe(false);
    h.calls.length = 0;
    const ruled = await guard(
      newGitHub({ rulesetRefused: PLAN, classic: '404', mainRules: ['pull_request'] }),
    );
    expect(ruled.error?.message).toMatch(/^main is protected on acme\/shop/);
  });

  it('environments where github refuses them leave no copy to remove, and say nothing of it', async () => {
    const gh = newGitHub({ rulesetRefused: PLAN, failSecretDelete: 'gh: Forbidden (HTTP 403)' });
    const { error, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(warns).toEqual([]);
  });

  it('main protected: stops before any key exists, saying what github said', async () => {
    for (const protection of [{ classic: 'true' as const }, { mainRules: ['pull_request'] }]) {
      h.calls.length = 0;
      const gh = newGitHub({
        rulesetRefused: 'gh: Resource not accessible (HTTP 403)',
        ...protection,
      });
      const { error, infos } = await guard(gh);
      expect(error?.message).toBe(
        'main is protected on acme/shop, but github would not set up the ruleset on ' +
          'vibecarbon/deploy (gh: Resource not accessible (HTTP 403)), which keeps ' +
          "vibecarbon/deploy to main's builds. without it anyone who can push a branch could " +
          "change what flux runs and skip main's review, so nothing was handed to flux. fix " +
          'what github said, then run this again: vibecarbon configure cicd prod',
      );
      expect(steps().some((step) => step === 'POST /keys' || step.startsWith('secret'))).toBe(
        false,
      );
      expect(gh.keys).toEqual([]);
      expect(infos).toEqual([]);
    }
  });

  it("main's protection unreadable: stops, rather than leave the branch open", async () => {
    const gh = newGitHub({
      environmentRefused: 'gh: Server Error (HTTP 502)',
      mainRules: 'gh: Server Error (HTTP 502)',
    });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'github would not set up the vibecarbon-deploy environment (gh: Server Error (HTTP 502)), ' +
        "which keeps vibecarbon/deploy to main's builds, and could not say whether main is " +
        'protected on acme/shop (gh: Server Error (HTTP 502)). so nothing was handed to flux, ' +
        'rather than leave that branch open. try again in a minute: vibecarbon configure cicd prod',
    );
    expect(gh.keys).toEqual([]);
  });
});

describe('guardDeployBranch: other deploy keys that can write', () => {
  it('are named once, since the ruleset lets every write key through', async () => {
    const gh = newGitHub({
      keys: [
        { id: 3, title: 'vibecarbon flux prod', read_only: true },
        { id: 11, title: 'ci "bot"', read_only: false },
        { id: 12, title: 'release', read_only: false },
      ],
    });
    const { error, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(warns).toEqual([
      'github lets every deploy key with write access move vibecarbon/deploy, and acme/shop has ' +
        '2 more: "ci \\"bot\\"" (id 11), "release" (id 12). each can change what flux runs ' +
        'without a build of main, so remove any you do not need: gh repo deploy-key delete <id>',
    ]);
    // Never removed: they are not ours.
    expect(gh.keys.map((key) => key.id)).toEqual([3, 11, 12, 502]);
  });

  it('one more is "it"; and with the branch unlocked there is nothing to say', async () => {
    const one = await guard(newGitHub({ keys: [{ id: 11, title: 'ci', read_only: false }] }));
    expect(one.warns).toEqual([
      expect.stringContaining('has one more: "ci" (id 11). it can change'),
    ]);
    h.calls.length = 0;
    const unlocked = await guard(
      newGitHub({
        rulesetRefused: 'gh: Upgrade (HTTP 403)',
        keys: [{ id: 11, title: 'ci', read_only: false }],
      }),
    );
    expect(unlocked.warns).toEqual([]);
  });
});
