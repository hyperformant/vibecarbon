/**
 * Census: every CLI write that could fight Flux decides how it does not.
 *
 * On a cluster handed over with `vibecarbon configure cicd <env>`, Flux
 * applies k8s/base from the vibecarbon/deploy branch and puts back whatever
 * its manifests say on every reconcile: the app's image (the build workflow
 * pins it), and any field a `kubectl`-named manager wrote that its manifests
 * leave out it removes. Before this census the CLI's image patch, its
 * `replicas: 2`, a standby's zero and restore's scale-down were all silently
 * undone within minutes.
 *
 * So each place in src/ that writes a replica count, a workload's image or
 * env, a rollout restart or undo, an app Deployment patch or edit, a label or
 * annotation in the vibecarbon namespace, the shared vibecarbon-config
 * ConfigMap, or applies a kustomization tree, is listed here with why it is
 * safe. Not read: a plain `apply -f` of a whole object (applyVibecarbonSecrets
 * re-applies the vibecarbon Namespace that k8s/base also carries, which is
 * annotation churn only). Two answers are the usual ones:
 *
 *   - it writes through replicas.js (replicasPatchArgv / replicasCommand /
 *     raiseReplicasTo): a patch of the count alone under
 *     `flux-client-side-apply`, the field manager Flux leaves alone; those
 *     calls carry none of the shapes below, so they need no entry;
 *   - it touches nothing Flux applies: the db StatefulSet, the registry and
 *     Traefik Deployments and the claims are stripped from Flux's build
 *     (cliOwnedManifests), and kube-system and the observability namespace
 *     are in no Flux tree.
 *
 * A new writer fails here until it is given one of those, or a reason of its
 * own. An entry whose code is gone fails too.
 *
 * Read with vite's parseAst over every `.js` file under src/, so a comment
 * never counts; each hit is keyed by its file and enclosing function.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { isFunctionNode, type AstNode as Node, walkAst } from '../../_shared/ast-walk.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

type Kind =
  | 'scale'
  | 'set image'
  | 'set env'
  | 'rollout restart'
  | 'rollout undo'
  | 'replicas patch'
  | 'app patch'
  | 'metadata write'
  | 'config write'
  | 'apply kustomization';

/** A Deployment named `name`, in any of the forms kubectl reads. */
const DEPLOYMENT_REF = /^(?:deployments?|deploy)(?:\.apps)?\/(.+)$/;
const DEPLOYMENT_KIND = /^(?:deployments?|deploy)(?:\.apps)?$/;

/** Flux owns none of it: in no tree Flux applies, or stripped from its build. */
const NOT_FLUX = 'not an object Flux applies';

/** `file:function kind` → why it does not fight Flux. */
const RECORDED: Record<string, string> = {
  // The db StatefulSet is stripped from Flux's build (the cluster file's
  // `$patch: delete`): the CLI owns it on every cluster.
  'failover.js:k8sFailoverAbortBackend scale': `${NOT_FLUX}: a by-hand line stopping the db StatefulSet`,
  'failover.js:stopStandbyDb scale': `${NOT_FLUX}: the db StatefulSet`,
  'lib/deploy/db-workload.js:standbyDbRebuildHint scale': `${NOT_FLUX}: a by-hand line for the db StatefulSet`,
  'lib/deploy/k8s/ha/index.js:setupReplication scale': `${NOT_FLUX}: the db StatefulSet`,
  'lib/deploy/replication.js:constructor scale': `${NOT_FLUX}: an error naming the db StatefulSet`,
  'lib/deploy/k8s/k3s.js:assertDbStorageClass scale': `${NOT_FLUX}: a by-hand line for the db StatefulSet`,
  'restore.js:runK8sRestore rollout restart': `${NOT_FLUX}: bounces the db StatefulSet`,
  // kube-system: the cloud controller, CSI and the cluster autoscaler.
  'lib/deploy/k8s/k3s.js:restartSecretReaders rollout restart': `${NOT_FLUX}: kube-system readers of the cloud Secrets`,
  'lib/deploy/k8s/k3s.js:applyK3sManifests set image': `${NOT_FLUX}: the kube-system CSI sidecars`,
  'lib/deploy/k8s/k3s.js:rollOutClusterAutoscaler set image': `${NOT_FLUX}: the kube-system cluster-autoscaler`,
  'lib/deploy/k8s/k3s.js:rollOutClusterAutoscaler replicas patch': `${NOT_FLUX}: the kube-system cluster-autoscaler held at zero on a standby`,
  'lib/deploy/k8s/k3s.js:rollOutClusterAutoscaler apply kustomization': `${NOT_FLUX}: k8s/base/cluster-autoscaler, which k8s/base/kustomization.yaml does not list`,
  'scale.js:repatchClusterAutoscaler rollout restart': `${NOT_FLUX}: the kube-system cluster-autoscaler`,
  // The replication gateway is applied by the CLI and is in no Flux tree.
  'lib/deploy/k8s/ha/index.js:reestablishReplicationTransport rollout restart': `${NOT_FLUX}: repl-gateway`,
  // The retired fence suspends Flux first, and writes its zero through
  // replicasPatchArgv, so a resumed Flux keeps it.
  // The app's one template patch: the Secret versions always, the image only
  // where Flux does not run (gitops), both under flux-client-side-apply.
  'lib/deploy/k8s/k3s.js:applyK3sManifests app patch':
    'the image only off GitOps; under flux-client-side-apply, so Flux keeps the Secret-version annotation that rolls the app',
  // vibecarbon-config is Flux's. The retired marker is written before the
  // fence suspends Flux, so under the manager Flux leaves alone; clearing it
  // deletes the key, which leaves Flux no field to take over.
  'lib/deploy/retired-fence.js:apply config write':
    'the retired marker, under flux-client-side-apply so a reconcile before the suspend keeps it',
  'lib/deploy/retired-fence.js:clearRetiredFence config write':
    'removes the retired marker (a merge-patch null): nothing is left for Flux to take over',
  // Kustomization trees.
  'lib/deploy/k8s/k3s.js:<module> apply kustomization': 'applyKustomization itself',
  'lib/deploy/k8s/k3s.js:applyK3sManifests apply kustomization':
    'k8s/base through cliOwnedManifests on a GitOps cluster (only what Flux strips); cert-manager, its resources, the Traefik CRDs and observability are in no Flux tree',
};

/** The name of the function `anc` closes over, nearest first. */
function enclosingFunction(anc: Node[]): string {
  for (let i = anc.length - 1; i >= 0; i--) {
    const n = anc[i];
    if (!isFunctionNode(n)) continue;
    if (n.id?.name) return n.id.name;
    const parent = anc[i - 1];
    if (parent?.type === 'VariableDeclarator' && parent.id?.name) return parent.id.name;
    if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition') && parent.key?.name) {
      return parent.key.name;
    }
  }
  return '<module>';
}

/** A string literal's value, or a template's text with `${}` for each hole. */
function text(n: Node): string | null {
  if (n?.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n?.type === 'TemplateLiteral') {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal marker for each hole, not a JS template
    return n.quasis.map((q: Node) => q.value.cooked).join('${}');
  }
  return null;
}

/** What one node writes, if it is one of the shapes the census reads. */
function kindsOf(n: Node, anc: Node[]): Kind[] {
  const kinds: Kind[] = [];
  if (n.type === 'ArrayExpression') {
    const words = n.elements.map((e: Node) => text(e));
    const at = (w: string) => words.indexOf(w);
    if (at('scale') !== -1 && words.some((w: string | null) => w?.startsWith('--replicas'))) {
      kinds.push('scale');
    }
    if (at('set') !== -1 && words[at('set') + 1] === 'image') kinds.push('set image');
    if (at('set') !== -1 && words[at('set') + 1] === 'env') kinds.push('set env');
    if (at('rollout') !== -1 && words[at('rollout') + 1] === 'restart')
      kinds.push('rollout restart');
    if (at('rollout') !== -1 && words[at('rollout') + 1] === 'undo') kinds.push('rollout undo');
    // `deployment/app`, `deploy/app`, `deployments.apps/app`, or the kind and
    // the name as two words.
    const namesApp = words.some(
      (w: string | null, i: number) =>
        w?.match(DEPLOYMENT_REF)?.[1] === 'app' ||
        (w !== null && DEPLOYMENT_KIND.test(w) && words[i + 1] === 'app'),
    );
    if ((at('patch') !== -1 || at('edit') !== -1) && namesApp) kinds.push('app patch');
    // A label or annotation on anything in the vibecarbon namespace, where
    // Flux applies.
    if ((at('annotate') !== -1 || at('label') !== -1) && at('vibecarbon') !== -1) {
      kinds.push('metadata write');
    }
    // The shared ConfigMap is Flux's: any write to it.
    const writes = ['patch', 'apply', 'create', 'replace', 'edit', 'set'].some((v) => at(v) !== -1);
    if (writes && words.some((w: string | null) => /\bvibecarbon-config\b/.test(w ?? ''))) {
      kinds.push('config write');
    }
  }
  // Strings, in an argv or not: a by-hand line is a write too.
  const t = text(n);
  if (t !== null && anc.at(-1)?.type !== 'TemplateLiteral') {
    if (/\bscale\b[^\n]*--replicas/.test(t)) kinds.push('scale');
    if (/\bset image\b/.test(t)) kinds.push('set image');
    if (/\brollout restart\b/.test(t)) kinds.push('rollout restart');
    if (/\brollout undo\b/.test(t)) kinds.push('rollout undo');
    if (/\bset env\b/.test(t)) kinds.push('set env');
    if (/\b(?:patch|edit|apply|create|replace)\b[^\n]*\bvibecarbon-config\b/.test(t)) {
      kinds.push('config write');
    }
  }
  // `{ spec: { replicas } }`
  if (
    n.type === 'ObjectExpression' &&
    n.properties.some(
      (p: Node) =>
        p.key?.name === 'spec' &&
        p.value?.type === 'ObjectExpression' &&
        p.value.properties.some((q: Node) => q.key?.name === 'replicas'),
    )
  ) {
    kinds.push('replicas patch');
  }
  if (
    (n.type === 'CallExpression' && n.callee?.name === 'applyKustomization') ||
    (n.type === 'FunctionDeclaration' && n.id?.name === 'applyKustomization')
  ) {
    kinds.push('apply kustomization');
  }
  return kinds;
}

const SRC = join(REPO_ROOT, 'src');
/** replicas.js is the sanctioned writer; everything else is read. */
const HELPER = 'lib/deploy/k8s/replicas.js';

/** Each scale hit's own source text, to read the workload it names. */
const scaleTexts = new Map<string, string[]>();

function census(files: Array<{ rel: string; code: string }>) {
  const hits = new Map<string, string>();
  for (const { rel, code } of files) {
    if (rel === HELPER) continue;
    walkAst(parseAst(code), (n, anc) => {
      for (const kind of kindsOf(n, anc)) {
        const key = `${rel}:${enclosingFunction(anc)} ${kind}`;
        if (kind === 'scale') {
          scaleTexts.set(key, [...(scaleTexts.get(key) ?? []), code.slice(n.start, n.end)]);
        }
        if (!hits.has(key))
          hits.set(key, `src/${rel}:${code.slice(0, n.start).split('\n').length}`);
      }
    });
  }
  return hits;
}

const hits = census(
  sourceFiles(SRC, { exts: ['.js'] }).map((file) => ({
    rel: relative(SRC, file),
    code: readFileSync(file, 'utf-8'),
  })),
);

describe('census: every write Flux could undo has decided how it does not', () => {
  it('finds the writers (the scan is not vacuous)', () => {
    expect(hits.size).toBeGreaterThan(10);
  });

  it('every writer is recorded, with its reason', () => {
    const unrecorded = [...hits]
      .filter(([key]) => !RECORDED[key])
      .map(([key, at]) => `${key} (${at})`);
    expect(
      unrecorded,
      'write it through replicas.js, or record why Flux does not own what it writes',
    ).toEqual([]);
  });

  it('every entry still names a writer (no stale entries)', () => {
    expect(Object.keys(RECORDED).filter((key) => !hits.has(key))).toEqual([]);
  });

  it('the app tier counts go through replicas.js: no plain scale or replicas patch of them', () => {
    const appTier = /\b(app|redis|metabase|n8n)\b/;
    // The workload a scale names, as `deployment/app` or two words.
    const scalesAppTier =
      /\b(?:deployments?|deploy)(?:\.apps)?(?:\/|['"`]\s*,\s*['"`]|\s+)(?:app|redis|metabase|n8n)\b/;
    for (const [key, at] of hits) {
      if (!/ (scale|replicas patch)$/.test(key)) continue;
      expect(`${RECORDED[key]}`, `${key} (${at})`).not.toMatch(appTier);
      for (const t of scaleTexts.get(key) ?? [])
        expect(t, `${key} (${at})`).not.toMatch(scalesAppTier);
    }
    // Bite: the read sees both forms.
    expect("['scale', 'deployment', 'app', '--replicas=2']").toMatch(scalesAppTier);
    expect('kubectl scale deployment/redis --replicas=0').toMatch(scalesAppTier);
    expect('kubectl scale statefulset/db --replicas=0').not.toMatch(scalesAppTier);
  });

  it('bite: each shape is caught, and a write through replicas.js is not', () => {
    const one = (code: string) => [...census([{ rel: 'x.js', code }]).keys()];
    expect(
      one(
        "function f() { k(['-n', 'vibecarbon', 'scale', 'deployment', 'app', '--replicas=2']); }",
      ),
    ).toEqual(['x.js:f scale']);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source code under test, not a JS template
    expect(one('const hint = () => `kubectl scale deployment/app --replicas=${n}`;')).toEqual([
      'x.js:hint scale',
    ]);
    expect(one("function f() { k(['set', 'image', 'deployment/app', 'app=x']); }")).toEqual([
      'x.js:f set image',
    ]);
    expect(one("function f() { k(['rollout', 'restart', 'deployment/app']); }")).toEqual([
      'x.js:f rollout restart',
    ]);
    expect(one('function f() { return JSON.stringify({ spec: { replicas: 0 } }); }')).toEqual([
      'x.js:f replicas patch',
    ]);
    expect(
      one("function f() { k(['-n', 'vibecarbon', 'patch', 'deployment/app', '-p', p]); }"),
    ).toEqual(['x.js:f app patch']);
    expect(one("function f() { k(['patch', 'deploy', 'app', '-p', p]); }")).toEqual([
      'x.js:f app patch',
    ]);
    expect(one("function f() { k(['edit', 'deployments.apps/app']); }")).toEqual([
      'x.js:f app patch',
    ]);
    expect(one("function f() { k(['set', 'env', 'deployment/redis', 'A=1']); }")).toEqual([
      'x.js:f set env',
    ]);
    expect(one("function f() { k(['rollout', 'undo', 'deployment/app']); }")).toEqual([
      'x.js:f rollout undo',
    ]);
    expect(one("function f() { k(['-n', 'vibecarbon', 'annotate', 'svc/app', 'a=b']); }")).toEqual([
      'x.js:f metadata write',
    ]);
    expect(
      one("function f() { k(['patch', 'configmap', 'vibecarbon-config', '-p', p]); }"),
    ).toEqual(['x.js:f config write']);
    expect(one('const hint = () => "kubectl edit configmap vibecarbon-config";')).toEqual([
      'x.js:hint config write',
    ]);
    expect(one('async function f() { await applyKustomization(dir, {}); }')).toEqual([
      'x.js:f apply kustomization',
    ]);
    expect(
      one(
        "function f() { k(replicasPatchArgv({ name: 'app', replicas: 0 })); log(replicasCommand({ name: 'app', replicas: 2 })); }",
      ),
    ).toEqual([]);
    // A comment is not code.
    expect(one('// kubectl scale deployment/app --replicas=2\nconst x = 1;')).toEqual([]);
  });
});
