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
  DEPLOY_BRANCH_GATE_VARIABLE,
  DEPLOY_BRANCH_KEY_SECRET,
  DEPLOY_BRANCH_KEY_TITLE,
  DEPLOY_BRANCH_RULESET,
  deployBranchRuleset,
  GUARD_UNKNOWN,
  generateDeployBranchKeyPair,
  guardDeployBranch,
  NOT_ADMIN,
  readDeployBranchGuard,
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
  /** stderr for a refused read of the rulesets, or null when it answers. */
  rulesetsListRefused: string | null;
  rulesets: Array<{ id: number; name: string; source_type: string }>;
  /** The bodies of every ruleset write, parsed. */
  rulesetBodies: unknown[];
  keys: Key[];
  /** Which secret stores hold the key's secret. */
  secrets: Set<'environment' | 'repository'>;
  /** The last secret value set, kept here to be checked, never printed. */
  lastSecret: string | null;
  /** classic protection on main, a 404 for a main that doesn't exist, or a plan refusal. */
  classic: 'true' | 'false' | '404' | 'plan';
  /** Whether vibecarbon/deploy exists. */
  branch: boolean;
  /** A write deploy key pushes vibecarbon/deploy while the ruleset is made. */
  branchRaced: boolean;
  /** The repo's Actions variables. */
  variables: Record<string, string>;
  failVariable: string | null;
  /** stderr for a refused delete of a ruleset, or null when it takes it. */
  failRulesetDelete: string | null;
  /** stderr for a failed read of vibecarbon/deploy, or null when it answers. */
  refReadFails: string | null;
  /** The ruleset POST answers with no id (it is made all the same). */
  postNoId: boolean;
  /** the active rules on main, or stderr for a read that fails */
  mainRules: string[] | string;
  failSecretSet: string | null;
  failKeyDelete: string | null;
  failKeyAdd: string | null;
  failSecretDelete: string | null;
  /** stderr for each GET the guard's read makes, or null when it answers. */
  readFails: Partial<Record<'gate' | 'environment' | 'repository' | 'keys', string>>;
  /** How many of the next lists of the deploy keys fail. */
  keyListFails: number;
  nextId: number;
};

const REPO = 'repos/acme/shop';
const ENV_PATH = `${REPO}/environments/${DEPLOY_BRANCH_ENVIRONMENT}`;
/** GitHub's answer, through gh, to a feature this repo's plan lacks (probed 2026-12-01). */
const PLAN =
  'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)';

function newGitHub(over: Partial<GitHub> = {}): GitHub {
  return {
    admin: 'true',
    adminRefused: null,
    environmentRefused: null,
    policies: [],
    rulesetRefused: null,
    rulesetsListRefused: null,
    rulesets: [],
    rulesetBodies: [],
    keys: [],
    secrets: new Set(),
    lastSecret: null,
    classic: 'false',
    branch: false,
    branchRaced: false,
    variables: {},
    failVariable: null,
    failRulesetDelete: null,
    refReadFails: null,
    postNoId: false,
    mainRules: [],
    failSecretSet: null,
    failKeyDelete: null,
    failKeyAdd: null,
    failSecretDelete: null,
    readFails: {},
    keyListFails: 0,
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
    if (a[0] === 'variable') {
      expect(a).toEqual([
        'variable',
        'set',
        DEPLOY_BRANCH_GATE_VARIABLE,
        '--body',
        'true',
        '--repo',
        'acme/shop',
      ]);
      if (gh.failVariable) fail(gh.failVariable);
      gh.variables[a[2]] = a[4];
      return '';
    }
    const method = a.includes('-X') ? a[a.indexOf('-X') + 1] : 'GET';
    const path = a.find((x) => x.startsWith('repos/')) ?? '';
    const lines = (items: unknown[]) => items.map((item) => `${JSON.stringify(item)}\n`).join('');
    if (method === 'GET' && path === `${REPO}/actions/variables/${DEPLOY_BRANCH_GATE_VARIABLE}`) {
      if (gh.readFails.gate) fail(gh.readFails.gate);
      const value = gh.variables[DEPLOY_BRANCH_GATE_VARIABLE];
      if (value === undefined) fail('gh: Not Found (HTTP 404)');
      return `${value}\n`;
    }
    if (method === 'GET' && path === `${ENV_PATH}/secrets/${DEPLOY_BRANCH_KEY_SECRET}`) {
      if (gh.readFails.environment) fail(gh.readFails.environment);
      if (gh.environmentRefused) fail(gh.environmentRefused);
      if (!gh.secrets.has('environment')) fail('gh: Not Found (HTTP 404)');
      return `${DEPLOY_BRANCH_KEY_SECRET}\n`;
    }
    if (method === 'GET' && path === `${REPO}/actions/secrets/${DEPLOY_BRANCH_KEY_SECRET}`) {
      if (gh.readFails.repository) fail(gh.readFails.repository);
      if (!gh.secrets.has('repository')) fail('gh: Not Found (HTTP 404)');
      return `${DEPLOY_BRANCH_KEY_SECRET}\n`;
    }
    if (method === 'GET' && path === `${REPO}/keys` && gh.readFails.keys) fail(gh.readFails.keys);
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
      if (method === 'GET') {
        if (gh.rulesetsListRefused) fail(gh.rulesetsListRefused);
        return lines(gh.rulesets);
      }
      if (gh.rulesetRefused) fail(gh.rulesetRefused);
      gh.rulesetBodies.push(JSON.parse(input ?? ''));
      gh.rulesets.push({ id: gh.nextId, name: DEPLOY_BRANCH_RULESET, source_type: 'Repository' });
      if (gh.branchRaced) gh.branch = true;
      const made = gh.nextId++;
      return gh.postNoId ? '\n' : `${made}\n`;
    }
    if (path === `${REPO}/git/refs/heads/vibecarbon/deploy` && method === 'DELETE') {
      if (!gh.branch) fail('gh: Reference does not exist (HTTP 422)');
      gh.branch = false;
      return '';
    }
    if (path === `${REPO}/git/ref/heads/vibecarbon/deploy` && method === 'GET') {
      if (gh.refReadFails) fail(gh.refReadFails);
      if (!gh.branch) fail('gh: Not Found (HTTP 404)');
      return 'refs/heads/vibecarbon/deploy\n';
    }
    if (path.startsWith(`${REPO}/rulesets/`) && method === 'DELETE') {
      if (gh.failRulesetDelete) fail(gh.failRulesetDelete);
      const id = Number(path.split('/').at(-1));
      gh.rulesets = gh.rulesets.filter((ruleset) => ruleset.id !== id);
      return '';
    }
    if (path.startsWith(`${REPO}/rulesets/`) && method === 'PUT') {
      if (gh.rulesetRefused) fail(gh.rulesetRefused);
      gh.rulesetBodies.push(JSON.parse(input ?? ''));
      return `${path.split('/').at(-1)}\n`;
    }
    if (path === `${REPO}/keys`) {
      if (method === 'GET' && gh.keyListFails > 0) {
        gh.keyListFails--;
        fail('gh: Server Error (HTTP 502)');
      }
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
      if (gh.classic === 'plan') fail(PLAN);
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
    if (a[0] === 'variable') return `variable ${a[1]} ${a[2]}`;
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
async function guard(gh: GitHub, keep: { store: 'environment' | 'repository' } | null = null) {
  h.gh = fake(gh);
  const infos: string[] = [];
  const warns: string[] = [];
  const result = await guardDeployBranch({
    owner: 'acme',
    repo: 'shop',
    environment: 'prod',
    keep,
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
      'DELETE /git/refs/heads/vibecarbon/deploy',
      'POST /rulesets',
      'GET /git/ref/heads/vibecarbon/deploy',
      'POST /keys',
      'secret set environment',
      `variable set ${DEPLOY_BRANCH_GATE_VARIABLE}`,
      'secret delete repo',
      'GET /keys',
    ]);
    expect(gh.policies).toEqual([{ id: 500, name: 'main', type: 'branch' }]);
    // The build's deploy-branch job runs only where this is set.
    expect(gh.variables).toEqual({ VIBECARBON_GITOPS: 'true' });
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
    expect(value).toEqual({
      locked: true,
      store: 'environment',
      keyId: 502,
      removed: [],
      kept: false,
    });
    expect(infos).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('a branch already there before the first lock is deleted before the ruleset is made', async () => {
    // No build can make it before the key exists, so a writer pushed it.
    const gh = newGitHub({ branch: true });
    const { error } = await guard(gh);
    expect(error).toBeNull();
    const order = steps();
    const at = (step: string) => order.indexOf(step);
    expect(at('DELETE /git/refs/heads/vibecarbon/deploy')).toBeGreaterThan(at('GET /rulesets'));
    expect(at('POST /rulesets')).toBe(at('DELETE /git/refs/heads/vibecarbon/deploy') + 1);
    expect(at('GET /git/ref/heads/vibecarbon/deploy')).toBe(at('POST /rulesets') + 1);
    expect(gh.branch).toBe(false);
  });

  it('a branch back the moment the lock is made: the ruleset comes off again, and the run stops', async () => {
    const gh = newGitHub({ branch: true, branchRaced: true });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'vibecarbon/deploy came back on acme/shop the moment its lock was made, so something else ' +
        'can push it: another deploy key with write access, or someone pushing at that very ' +
        'moment. nothing was handed to flux, and the lock was taken off again, so the next run ' +
        'starts clean and deletes the branch before it locks it. check the deploy keys on the ' +
        'repo (gh repo deploy-key list), then run this again: vibecarbon configure cicd prod',
    );
    expect(steps().slice(-4)).toEqual([
      'DELETE /git/refs/heads/vibecarbon/deploy',
      'POST /rulesets',
      'GET /git/ref/heads/vibecarbon/deploy',
      'DELETE /rulesets/501',
    ]);
    expect(gh.rulesets).toEqual([]);
    expect(gh.keys).toEqual([]);
    expect(gh.secrets.size).toBe(0);

    // The rerun finds no ruleset, so it deletes the branch before locking it.
    h.calls.length = 0;
    gh.branchRaced = false;
    const rerun = await guard(gh);
    expect(rerun.error).toBeNull();
    expect(steps()).toContain('DELETE /git/refs/heads/vibecarbon/deploy');
    expect(steps()).toContain('POST /rulesets');
    expect(steps().some((step) => step.startsWith('PUT /rulesets'))).toBe(false);
    expect(gh.branch).toBe(false);
    expect(gh.rulesets.map((r) => r.name)).toEqual([DEPLOY_BRANCH_RULESET]);
  });

  it('a ruleset that will not come off again: the stop says to delete it by hand, and why', async () => {
    const gh = newGitHub({
      branch: true,
      branchRaced: true,
      failRulesetDelete: 'gh: Server Error (HTTP 502)',
    });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'vibecarbon/deploy came back on acme/shop the moment its lock was made, so something else ' +
        'can push it: another deploy key with write access, or someone pushing at that very ' +
        'moment. nothing was handed to flux. the lock could not be taken off again (gh: Server ' +
        'Error (HTTP 502)), and while it stays, the next run keeps that branch instead of ' +
        'deleting it first. delete the "vibecarbon deploy branch" ruleset in the repo\'s ' +
        'settings, check the deploy keys on the repo (gh repo deploy-key list), then run this ' +
        'again: vibecarbon configure cicd prod',
    );
    expect(steps().at(-1)).toBe('DELETE /rulesets/501');
    expect(gh.keys).toEqual([]);
  });

  it('a 404 on the read is the one answer that counts as gone, and the lock stays', async () => {
    const gh = newGitHub({ branch: true });
    const { value, error } = await guard(gh);
    expect(error).toBeNull();
    expect(steps()).toContain('GET /git/ref/heads/vibecarbon/deploy');
    expect(steps().some((step) => step.startsWith('DELETE /rulesets'))).toBe(false);
    expect(gh.rulesets.map((r) => r.name)).toEqual([DEPLOY_BRANCH_RULESET]);
    expect(value?.locked).toBe(true);
  });

  it('a read of the branch that fails with anything but a 404 takes the lock off and stops', async () => {
    const gh = newGitHub({ refReadFails: 'gh: Server Error (HTTP 502)' });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'github did not confirm that vibecarbon/deploy was gone on acme/shop once its lock was ' +
        'made (gh: Server Error (HTTP 502)), so nothing was handed to flux. the lock was taken ' +
        'off again, since a branch github did not confirm was gone must not stay behind it, so ' +
        'the next run starts clean and deletes the branch before it locks it. run this again: ' +
        'vibecarbon configure cicd prod',
    );
    expect(steps().slice(-4)).toEqual([
      'DELETE /git/refs/heads/vibecarbon/deploy',
      'POST /rulesets',
      'GET /git/ref/heads/vibecarbon/deploy',
      'DELETE /rulesets/501',
    ]);
    expect(gh.rulesets).toEqual([]);
    expect(gh.keys).toEqual([]);
    // Only a 404 counts as gone: the first setup above goes on after one.
  });

  it('a POST that names no ruleset id: the lock comes off by its name, and the run stops', async () => {
    const gh = newGitHub({
      postNoId: true,
      rulesets: [{ id: 7, name: 'vibecarbon deploy branch', source_type: 'Organization' }],
    });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'github made the lock on vibecarbon/deploy on acme/shop without saying which ruleset it ' +
        'is, so the branch could not be checked, and nothing was handed to flux. the lock was ' +
        'taken off again, since a branch github did not confirm was gone must not stay behind ' +
        'it, so the next run starts clean and deletes the branch before it locks it. run this ' +
        'again: vibecarbon configure cicd prod',
    );
    expect(steps().slice(-4)).toEqual([
      'DELETE /git/refs/heads/vibecarbon/deploy',
      'POST /rulesets',
      'GET /rulesets',
      'DELETE /rulesets/501',
    ]);
    // The organization's ruleset of the same name is not ours, and stays.
    expect(gh.rulesets.map((r) => r.id)).toEqual([7]);
    expect(gh.keys).toEqual([]);
  });

  it('a lock that will not come off after an unchecked read: the by-hand line', async () => {
    const gh = newGitHub({
      refReadFails: 'gh: Server Error (HTTP 502)',
      failRulesetDelete: 'gh: Server Error (HTTP 503)',
    });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'github did not confirm that vibecarbon/deploy was gone on acme/shop once its lock was ' +
        'made (gh: Server Error (HTTP 502)), so nothing was handed to flux. the lock could not ' +
        'be taken off again (gh: Server Error (HTTP 503)), and while it stays, the next run ' +
        'keeps that branch instead of deleting it first. delete the "vibecarbon deploy branch" ' +
        "ruleset in the repo's settings, check the deploy keys on the repo (gh repo deploy-key " +
        'list), then run this again: vibecarbon configure cicd prod',
    );
  });

  it('a gate variable github would not set stops the run before flux gets the cluster', async () => {
    const gh = newGitHub({ failVariable: 'gh: Server Error (HTTP 502)' });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      'github took the new deploy key on acme/shop but not the VIBECARBON_GITOPS variable (gh: ' +
        'Server Error (HTTP 502)), which turns on the build job that moves vibecarbon/deploy, so ' +
        'nothing was handed to flux. try again in a minute: vibecarbon configure cicd prod',
    );
    expect(steps().at(-1)).toBe(`variable set ${DEPLOY_BRANCH_GATE_VARIABLE}`);
  });

  it('the names match: ours apart from Flux, the environment and the secret the job reads', () => {
    expect(DEPLOY_BRANCH_ENVIRONMENT).toBe('vibecarbon-deploy');
    expect(DEPLOY_BRANCH_KEY_SECRET).toBe('VIBECARBON_DEPLOY_KEY');
    expect(DEPLOY_BRANCH_GATE_VARIABLE).toBe('VIBECARBON_GITOPS');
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
      `variable set ${DEPLOY_BRANCH_GATE_VARIABLE}`,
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
    expect(value).toEqual({
      locked: true,
      store: 'environment',
      keyId: 500,
      removed: [5, 6],
      kept: false,
    });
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
    // Named once, by id with its own command, and not again as another writer.
    expect(warns).toEqual([
      'the build has its new deploy key, but an old "vibecarbon deploy branch" key on acme/shop ' +
        'was not removed (gh: Server Error (HTTP 500)). it can still move vibecarbon/deploy, ' +
        'though the secret no longer holds its private half, and the next configure cicd ' +
        'removes it. to remove it now:\ngh repo deploy-key delete 5 --repo acme/shop',
    ]);
  });
});

describe("guardDeployBranch: where this repo's plan can't lock the branch", () => {
  // A private repo on GitHub Free, as probed on an organization's repo on
  // 2026-12-01: environments, their branch policies and secrets work;
  // rulesets and branch protection, read or write, answer the plan refusal.
  const freePrivate = (over: Partial<GitHub> = {}) =>
    newGitHub({ rulesetsListRefused: PLAN, rulesetRefused: PLAN, mainRules: PLAN, ...over });
  const LOCKED_HERE =
    "vibecarbon/deploy is not locked to main's builds on acme/shop: this repo's github plan " +
    'offers no rulesets or branch protection, so anyone who can push a branch can push it.';
  const NOTHING_LOST =
    ' main is not protected either, so anyone who can push to main can already change what ' +
    'flux runs, and nothing is lost.';
  const TO_LOCK =
    'github pro, team or enterprise, and a public one on any plan. to lock both, protect main ' +
    'there, then run vibecarbon configure cicd prod';

  it('a free private repo keeps the key in the main-only environment, and says the branch is open', async () => {
    const gh = freePrivate({ branch: true, secrets: new Set(['repository']) });
    const { value, error, infos, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(steps()).toEqual([
      'GET /',
      'PUT /environment',
      'GET /environment/deployment-branch-policies',
      'POST /environment/deployment-branch-policies',
      'GET /rulesets',
      'GET /branches/main',
      'GET /rules/branches/main',
      'POST /keys',
      'secret set environment',
      `variable set ${DEPLOY_BRANCH_GATE_VARIABLE}`,
      'secret delete repo',
      'GET /keys',
    ]);
    expect(infos).toEqual([
      `${LOCKED_HERE} the key the build pushes with is still main's alone, in the ` +
        `vibecarbon-deploy environment.${NOTHING_LOST} a private repo gets rulesets on ${TO_LOCK}`,
    ]);
    // The key never leaves the environment for want of a ruleset, and a
    // repo copy an earlier run left is removed.
    expect([...gh.secrets]).toEqual(['environment']);
    expect(gh.policies).toEqual([{ id: 500, name: 'main', type: 'branch' }]);
    // No ruleset can follow, so the branch is not deleted: any writer could
    // push it again, and deleting it would only cost a build.
    expect(gh.branch).toBe(true);
    expect(gh.variables).toEqual({ VIBECARBON_GITOPS: 'true' });
    expect(value).toEqual({
      locked: false,
      store: 'environment',
      keyId: 501,
      removed: [],
      kept: false,
    });
    expect(warns).toEqual([]);
  });

  it('a plan that refuses the branch read too counts as no protection', async () => {
    const { error, value } = await guard(freePrivate({ classic: 'plan' }));
    expect(error).toBeNull();
    expect(value?.store).toBe('environment');
  });

  it('a plan that refuses the environment too: the key goes to a repo secret, and the line says so', async () => {
    const gh = freePrivate({ environmentRefused: PLAN, secrets: new Set(['environment']) });
    const { value, error, infos } = await guard(gh);
    expect(error).toBeNull();
    expect(steps()).toEqual([
      'GET /',
      'PUT /environment',
      'GET /rulesets',
      'GET /branches/main',
      'GET /rules/branches/main',
      'POST /keys',
      'secret set repo',
      `variable set ${DEPLOY_BRANCH_GATE_VARIABLE}`,
      'secret delete environment',
      'GET /keys',
    ]);
    expect(infos).toEqual([
      `${LOCKED_HERE} it offers no environments either, so the build keeps its key in a repo ` +
        `secret, which a workflow on any branch can read.${NOTHING_LOST} a private repo gets ` +
        `rulesets and environments on ${TO_LOCK}`,
    ]);
    // The same deploy key and the same workflow: the job reads the secret by
    // name, and only one copy of it exists.
    expect([...gh.secrets]).toEqual(['repository']);
    expect(value).toEqual({
      locked: false,
      store: 'repository',
      keyId: 500,
      removed: [],
      kept: false,
    });
  });

  it('an environment refused by the plan alone: a repo secret, under the ruleset', async () => {
    const gh = newGitHub({ environmentRefused: PLAN });
    const { value, error, infos } = await guard(gh);
    expect(error).toBeNull();
    expect(infos).toEqual([
      "vibecarbon/deploy has its ruleset on acme/shop, but this repo's github plan offers no " +
        'environments, so the build keeps its key in a repo secret, which a workflow on any ' +
        `branch can read, and with it move vibecarbon/deploy.${NOTHING_LOST} a private repo ` +
        `gets environments on ${TO_LOCK}`,
    ]);
    expect(value?.store).toBe('repository');
  });

  it('an environment copy the plan will not even read is no copy, and says nothing', async () => {
    const gh = freePrivate({ environmentRefused: PLAN, failSecretDelete: PLAN });
    const { error, warns } = await guard(gh);
    expect(error).toBeNull();
    expect(warns).toEqual([]);
  });

  it('a main that does not exist yet counts as unprotected unless a ruleset covers it', async () => {
    const fresh = await guard(freePrivate({ classic: '404' }));
    expect(fresh.error).toBeNull();
    h.calls.length = 0;
    const ruled = await guard(
      newGitHub({ rulesetRefused: PLAN, classic: '404', mainRules: ['pull_request'] }),
    );
    expect(ruled.error?.message).toMatch(/^main is protected on acme\/shop/);
  });

  it('main protected: stops before any key exists', async () => {
    for (const protection of [{ classic: 'true' as const }, { mainRules: ['pull_request'] }]) {
      h.calls.length = 0;
      const gh = newGitHub({ rulesetRefused: PLAN, ...protection });
      const { error, infos } = await guard(gh);
      expect(error?.message).toBe(
        "main is protected on acme/shop, but this repo's github plan offers no rulesets, which " +
          "keep vibecarbon/deploy to main's builds. without them anyone who can push a branch " +
          "could change what flux runs and skip main's review, so nothing was handed to flux. a " +
          'private repo gets them on github pro, team or enterprise, and a public one on any ' +
          'plan. once it has them, run this again: vibecarbon configure cicd prod',
      );
      expect(steps().some((step) => step === 'POST /keys' || step.startsWith('secret'))).toBe(
        false,
      );
      expect(gh.keys).toEqual([]);
      expect(infos).toEqual([]);
    }
  });

  it("main's protection unreadable: stops, rather than leave the branch open", async () => {
    const gh = freePrivate({ mainRules: 'gh: Server Error (HTTP 502)' });
    const { error } = await guard(gh);
    expect(error?.message).toBe(
      "this repo's github plan offers no rulesets, and github could not say whether main is " +
        'protected on acme/shop (gh: Server Error (HTTP 502)), so nothing was handed to flux, ' +
        'rather than leave vibecarbon/deploy open. try again in a minute: vibecarbon configure ' +
        'cicd prod',
    );
    expect(gh.keys).toEqual([]);
  });
});

describe('guardDeployBranch: any other failure stops, and never moves the key', () => {
  it('a 502 on the ruleset of a public repo stops before any key, the key left where it was', async () => {
    for (const fault of [
      { rulesetRefused: 'gh: Server Error (HTTP 502)' },
      { rulesetsListRefused: 'gh: Server Error (HTTP 502)' },
    ]) {
      h.calls.length = 0;
      const gh = newGitHub({ ...fault, secrets: new Set(['environment']) });
      const { error, infos } = await guard(gh);
      expect(error?.message).toBe(
        'github would not set up the ruleset on vibecarbon/deploy on acme/shop (gh: Server ' +
          'Error (HTTP 502)), which lets only a deploy key move it, so nothing was handed to ' +
          'flux, and the key the build had still works. try again in a minute: vibecarbon ' +
          'configure cicd prod',
      );
      expect(steps().some((step) => step === 'POST /keys' || step.startsWith('secret'))).toBe(
        false,
      );
      expect([...gh.secrets]).toEqual(['environment']);
      expect(infos).toEqual([]);
    }
  });

  it('an environment github fails for any reason but the plan stops before the ruleset and any key', async () => {
    for (const stderr of [
      'gh: Server Error (HTTP 500)',
      'gh: Resource not accessible by integration (HTTP 403)',
    ]) {
      h.calls.length = 0;
      const gh = newGitHub({ environmentRefused: stderr, secrets: new Set(['environment']) });
      const { error } = await guard(gh);
      expect(error?.message).toBe(
        `github would not set up the vibecarbon-deploy environment on acme/shop (${stderr}), ` +
          "which keeps the build's key from every branch but main, so nothing was handed to " +
          'flux, and the key the build had still works. try again in a minute: vibecarbon ' +
          'configure cicd prod',
      );
      expect(steps()).toEqual(['GET /', 'PUT /environment']);
      expect([...gh.secrets]).toEqual(['environment']);
    }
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
        rulesetsListRefused: PLAN,
        mainRules: PLAN,
        keys: [{ id: 11, title: 'ci', read_only: false }],
      }),
    );
    expect(unlocked.warns).toEqual([]);
  });
});

describe('readDeployBranchGuard: whether the build already has its key, read only', () => {
  /** The read, against a fake GitHub, and every gh call it made. */
  async function read(gh: GitHub) {
    h.gh = fake(gh);
    h.calls.length = 0;
    const answer = await readDeployBranchGuard({
      owner: 'acme',
      repo: 'shop',
      environment: 'prod',
    }).then(
      (value) => ({ value, error: null as (Error & { code?: string }) | null }),
      (error: Error & { code?: string }) => ({ value: null, error }),
    );
    // Reads only: no method but GET, no secret or variable set.
    for (const { argv } of h.calls) {
      expect(argv, argv.join(' ')).not.toContain('-X');
      expect(argv.slice(1, 3), argv.join(' ')).not.toEqual(['secret', 'set']);
      expect(argv.slice(1, 3), argv.join(' ')).not.toEqual(['variable', 'set']);
    }
    return answer;
  }
  const WRITE_KEY = { id: 5, title: DEPLOY_BRANCH_KEY_TITLE, read_only: false };
  const inPlace = (over: Partial<GitHub> = {}) =>
    newGitHub({
      variables: { [DEPLOY_BRANCH_GATE_VARIABLE]: 'true' },
      secrets: new Set(['environment']),
      keys: [WRITE_KEY],
      ...over,
    });

  it('all there, the key in the environment: in place', async () => {
    expect((await read(inPlace())).value).toEqual({
      inPlace: true,
      store: 'environment',
      keyId: 5,
    });
  });

  it('the environment has none (404) or the plan refuses it (403): the repo secret counts', async () => {
    const missing = inPlace({ secrets: new Set(['repository']) });
    expect((await read(missing)).value).toEqual({ inPlace: true, store: 'repository', keyId: 5 });
    // A plan without environments answers the environment's read with its 403.
    const plan = inPlace({ secrets: new Set(['repository']), environmentRefused: PLAN });
    expect((await read(plan)).value).toEqual({ inPlace: true, store: 'repository', keyId: 5 });
  });

  it('a definite no: no secret, the gate unset or false, no key, only a read-only one, or two', async () => {
    const no = { value: { inPlace: false }, error: null };
    expect(await read(inPlace({ secrets: new Set() }))).toEqual(no);
    expect(await read(inPlace({ variables: {} }))).toEqual(no);
    expect(await read(inPlace({ variables: { [DEPLOY_BRANCH_GATE_VARIABLE]: 'false' } }))).toEqual(
      no,
    );
    expect(await read(inPlace({ keys: [] }))).toEqual(no);
    expect(
      await read(inPlace({ keys: [{ id: 5, title: DEPLOY_BRANCH_KEY_TITLE, read_only: true }] })),
    ).toEqual(no);
    expect(
      await read(inPlace({ keys: [{ id: 6, title: 'someone else', read_only: false }] })),
    ).toEqual(no);
    // Two with the title (one an earlier run left): each can move the branch,
    // and which one the secret holds can't be read, so neither is kept.
    expect(
      await read(
        inPlace({ keys: [WRITE_KEY, { id: 6, title: DEPLOY_BRANCH_KEY_TITLE, read_only: false }] }),
      ),
    ).toEqual(no);
    // A read-only key with the title is one of the two as well: it can't push,
    // but the title is reserved, so only a new key leaves one known key.
    expect(
      await read(
        inPlace({ keys: [WRITE_KEY, { id: 6, title: DEPLOY_BRANCH_KEY_TITLE, read_only: true }] }),
      ),
    ).toEqual(no);
  });

  it('any read github does not answer is no answer: thrown, never counted as missing', async () => {
    const BUSY = 'gh: Server Error (HTTP 502)';
    for (const step of ['gate', 'environment', 'repository', 'keys'] as const) {
      const gh = inPlace({
        readFails: { [step]: BUSY },
        // The repo secret is read only when the environment has none.
        ...(step === 'repository' && { secrets: new Set() }),
      });
      const { value, error } = await read(gh);
      expect(value, step).toBeNull();
      expect(error?.code, step).toBe(GUARD_UNKNOWN);
      expect(error?.message, step).toMatch(
        /^github could not say whether .* on acme\/shop \(gh: Server Error \(HTTP 502\)\)$/,
      );
    }
    // A 403 that is not the plan's is no answer either.
    const denied = await read(inPlace({ readFails: { environment: 'gh: Forbidden (HTTP 403)' } }));
    expect(denied.error?.code).toBe(GUARD_UNKNOWN);
    // Nor is a read of who may manage the repo.
    const busy = await read(inPlace({ adminRefused: BUSY }));
    expect(busy.error?.code).toBe(GUARD_UNKNOWN);
    expect(busy.error?.message).toBe(
      'github could not say whether you have admin rights on acme/shop (gh: Server Error (HTTP 502))',
    );
  });

  it('someone without admin rights is told to ask an admin, before the deploy keys github hides from them', async () => {
    // A teammate with write access on a repo an admin set up: the gate and
    // the secret read fine, and the key list answers 404, so "try again"
    // would never change.
    const { value, error } = await read(inPlace({ admin: 'false' }));
    expect(value).toBeNull();
    expect(error?.code).toBe(NOT_ADMIN);
    expect(error?.message).toBe(
      "keeping vibecarbon/deploy to main's builds needs admin rights on acme/shop: it adds a " +
        'deploy key, an environment and a ruleset there. ask an admin to give you admin, or to ' +
        'run vibecarbon configure cicd prod',
    );
    expect(h.calls.map(({ argv }) => argv.slice(1, 3).join(' '))).toEqual(['api repos/acme/shop']);
    // One whose rights github does not say goes on, as the lock does.
    expect((await read(inPlace({ admin: '' }))).value).toMatchObject({ inPlace: true });
  });
});

describe('guardDeployBranch: a rerun that finds the key in place keeps it', () => {
  const WRITE_KEY = { id: 5, title: DEPLOY_BRANCH_KEY_TITLE, read_only: false };
  const KEEP = { store: 'environment' as const, keyId: 5 };
  const placed = (over: Partial<GitHub> = {}) =>
    newGitHub({
      rulesets: [{ id: 8, name: DEPLOY_BRANCH_RULESET, source_type: 'Repository' }],
      keys: [WRITE_KEY],
      secrets: new Set(['environment']),
      variables: { [DEPLOY_BRANCH_GATE_VARIABLE]: 'true' },
      ...over,
    });

  it('one key with the title: puts the environment, ruleset and variable right, and adds, sets and deletes no key', async () => {
    const gh = placed();
    const { value, error, warns } = await guard(gh, KEEP);
    expect(error).toBeNull();
    expect(steps()).toEqual([
      'GET /',
      'PUT /environment',
      'GET /environment/deployment-branch-policies',
      'POST /environment/deployment-branch-policies',
      'GET /rulesets',
      'PUT /rulesets/8',
      'GET /keys',
      `variable set ${DEPLOY_BRANCH_GATE_VARIABLE}`,
      'secret delete repo',
    ]);
    // A build running now holds the key, so it still moves the branch.
    expect(gh.keys.map((key) => key.id)).toEqual([5]);
    expect(gh.lastSecret).toBeNull();
    expect(value).toEqual({
      locked: true,
      store: 'environment',
      keyId: null,
      removed: [],
      kept: true,
    });
    expect(warns).toEqual([]);
  });

  it('two with the title by now (one raced in): a new key, and every other one with the title removed', async () => {
    const gh = placed({
      keys: [WRITE_KEY, { id: 6, title: DEPLOY_BRANCH_KEY_TITLE, read_only: false }],
    });
    const { value, error, infos, warns } = await guard(gh, KEEP);
    expect(error).toBeNull();
    expect(steps()).toContain('POST /keys');
    expect(gh.lastSecret).not.toBeNull();
    // Exactly one key with the title left: the new one the secret holds.
    const titled = gh.keys.filter((key) => key.title === DEPLOY_BRANCH_KEY_TITLE);
    expect(titled.map((key) => key.id)).toEqual([value?.keyId]);
    expect(value).toMatchObject({ kept: false, removed: [5, 6] });
    // Proof run 3 (D2): the rotation that removed a spare key said only
    // "The build has a new key". It says how many it found and removed, and why.
    expect(infos).toEqual([
      'found 2 older "vibecarbon deploy branch" keys on acme/shop and removed all 2: ' +
        'vibecarbon keeps exactly one key with that title, the new one only the build holds, ' +
        'so no other copy can move vibecarbon/deploy',
    ]);
    expect(warns).toEqual([]);
  });

  it('one older key removed is said in the singular', async () => {
    // The read before any write listed one key; the lock's own list fails.
    const gh = placed({ keyListFails: 1 });
    const { infos } = await guard(gh, KEEP);
    expect(infos).toEqual([
      'found 1 older "vibecarbon deploy branch" key on acme/shop and removed it: ' +
        'vibecarbon keeps exactly one key with that title, the new one only the build holds, ' +
        'so no other copy can move vibecarbon/deploy',
    ]);
  });

  it("a key list github doesn't answer here: a new key, since only that leaves one known key", async () => {
    // The read before any write listed one key; the lock's own list fails.
    const gh = placed({ keyListFails: 1 });
    const { value, error } = await guard(gh, KEEP);
    expect(error).toBeNull();
    expect(steps()).toContain('POST /keys');
    expect(gh.keys.map((key) => key.id)).toEqual([value?.keyId]);
    expect(value).toMatchObject({ kept: false, removed: [5] });
  });

  it('a spare write key with the title that will not go is named as a writer, never counted as ours', async () => {
    const gh = placed({
      keys: [WRITE_KEY, { id: 6, title: DEPLOY_BRANCH_KEY_TITLE, read_only: false }],
      failKeyDelete: 'gh: Server Error (HTTP 500)',
    });
    const { value, infos, warns } = await guard(gh, KEEP);
    expect(value).toMatchObject({ kept: false, removed: [] });
    expect(infos).toEqual([
      'found 2 older "vibecarbon deploy branch" keys on acme/shop and could not remove them ' +
        '(below): vibecarbon keeps exactly one key with that title, the new one only the build ' +
        'holds, so no other copy can move vibecarbon/deploy',
    ]);
    expect(warns).toEqual([
      'the build has its new deploy key, but old "vibecarbon deploy branch" keys on acme/shop ' +
        'were not removed (gh: Server Error (HTTP 500)). each can still move vibecarbon/deploy, ' +
        'though the secret no longer holds their private half, and the next configure cicd ' +
        'removes them. to remove them now:\ngh repo deploy-key delete 5 --repo acme/shop\n' +
        'gh repo deploy-key delete 6 --repo acme/shop',
    ]);
  });

  it('a key kept in a repo secret where the environment now works is moved, with a new key', async () => {
    const gh = placed({ secrets: new Set(['repository']), rulesets: [] });
    const { value, error } = await guard(gh, { store: 'repository', keyId: 5 });
    expect(error).toBeNull();
    // A repo secret is readable from every branch; the only way to move a key is a new one.
    expect(steps()).toContain('POST /keys');
    expect([...gh.secrets]).toEqual(['environment']);
    expect(value).toMatchObject({ store: 'environment', kept: false });
    expect(gh.keys.map((key) => key.id)).toEqual([value?.keyId]);
  });
});
