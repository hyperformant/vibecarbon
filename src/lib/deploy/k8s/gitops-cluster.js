/**
 * Whether Flux runs a cluster's app, read from the cluster itself.
 *
 * `vibecarbon configure cicd <env>` hands a k8s cluster to Flux: it applies
 * the root GitRepository and the `vibecarbon-base` Kustomization
 * (k8s/flux/clusters/primary/vibecarbon.yaml) in flux-system. From then on
 * Flux applies k8s/base from the vibecarbon/deploy branch, where the build
 * workflow pins the app image to the digest of each green build of main.
 * A `vibecarbon deploy` there must not build, sideload or patch in an image
 * of its own, or apply what Flux applies: Flux would put its own back within
 * minutes, and the deploy would have reported a success that silently came
 * undone.
 *
 * The cluster is the record, not the project config: it is right from any
 * checkout and any machine, and for a cluster handed over by someone else.
 * The live Kustomization also says which objects of k8s/base Flux leaves to
 * the CLI (the ones its patches strip with `$patch: delete`: the db
 * StatefulSet, the backup CronJob, the TLS Certificate, the registry and
 * Traefik Deployments, every volume claim), which is what the deploy still
 * applies there.
 */

/** The Kustomization `configure cicd` applies: its presence is the record. */
export const FLUX_BASE_KUSTOMIZATION = { namespace: 'flux-system', name: 'vibecarbon-base' };

const KUSTOMIZATION_CRD = 'kustomizations.kustomize.toolkit.fluxcd.io';

/**
 * The objects a Kustomization's patches strip from its build: a patch that
 * deletes (`$patch: delete`) and names its target by kind, and by name or
 * not at all (every object of that kind). A target that also selects by
 * label or annotation is left out, so the CLI may apply less than Flux
 * leaves it, never more.
 *
 * @param {Array<{ patch?: string, target?: { kind?: string, name?: string,
 *   labelSelector?: string, annotationSelector?: string } }>} patches
 * @returns {Array<{ kind: string, name: string | null }>}
 */
export function strippedByPatches(patches) {
  return (patches ?? [])
    .filter((p) => /^\s*\$patch:\s*delete\s*$/m.test(String(p?.patch ?? '')))
    .map((p) => p.target ?? {})
    .filter((t) => t.kind && !t.labelSelector && !t.annotationSelector)
    .map((t) => ({ kind: t.kind, name: t.name || null }));
}

/**
 * Read whether Flux runs this cluster's app. No Kustomization CRD, or no
 * `vibecarbon-base`, is a cluster the CLI deploys as always: null. Otherwise
 * what Flux leaves to the CLI. A cluster that cannot be read stops the
 * deploy (the kubectl error): applying on a guess could undo Flux's work or
 * leave the app without what the CLI owns.
 *
 * @param {{ env: NodeJS.ProcessEnv,
 *   kubectl: (argv: string[], opts: object) => Promise<string | undefined> }} args
 * @returns {Promise<{ strips: Array<{ kind: string, name: string | null }> } | null>}
 */
export async function readGitOps({ env, kubectl }) {
  const crd = await kubectl(['get', 'crd', KUSTOMIZATION_CRD, '--ignore-not-found', '-o', 'name'], {
    env,
    captureStdout: true,
    description: 'gitops: look for the flux Kustomization CRD',
  });
  if (!String(crd ?? '').trim()) return null;
  const { namespace, name } = FLUX_BASE_KUSTOMIZATION;
  const out = String(
    (await kubectl(
      ['-n', namespace, 'get', KUSTOMIZATION_CRD, name, '--ignore-not-found', '-o', 'json'],
      { env, captureStdout: true, description: `gitops: look for ${namespace}/${name}` },
    )) ?? '',
  ).trim();
  if (!out) return null;
  let kustomization;
  try {
    kustomization = JSON.parse(out);
  } catch {
    // A stop, not a bug: no SyntaxError as its cause, which would print in
    // place of these words and carry a piece of kubectl's answer into a
    // crash report (isGitopsStop).
    throw new Error(
      `kubectl answered with something other than json when asked for ${namespace}/${name}, so ` +
        'this deploy cannot tell what flux runs on the cluster. run it again in a minute.',
    );
  }
  return { strips: strippedByPatches(kustomization?.spec?.patches) };
}

const GITREPOSITORY_CRD = 'gitrepositories.source.toolkit.fluxcd.io';

/**
 * The branch Flux follows for the app on a cluster it runs: the
 * GitRepository `vibecarbon-base` takes its source from, and that
 * GitRepository's `spec.ref.branch`. vibecarbon/deploy on a cluster
 * `configure cicd` handed over; `main` on one an older vibecarbon's deploy
 * workflow handed over. Only what a refusal says rests on it, so a read that
 * fails, or a source that is not a GitRepository, is null rather than a stop.
 *
 * @param {{ env: NodeJS.ProcessEnv,
 *   kubectl: (argv: string[], opts: object) => Promise<string | undefined> }} args
 * @returns {Promise<string | null>}
 */
export async function readFollowedBranch({ env, kubectl }) {
  const { namespace, name } = FLUX_BASE_KUSTOMIZATION;
  try {
    const ref = String(
      (await kubectl(
        [
          '-n',
          namespace,
          'get',
          KUSTOMIZATION_CRD,
          name,
          '--ignore-not-found',
          '-o',
          'jsonpath={.spec.sourceRef.kind}/{.spec.sourceRef.namespace}/{.spec.sourceRef.name}',
        ],
        { env, captureStdout: true, description: `gitops: the source ${namespace}/${name} reads` },
      )) ?? '',
    ).trim();
    const [kind, sourceNamespace, source] = ref.split('/');
    if (kind !== 'GitRepository' || !source) return null;
    const branch = String(
      (await kubectl(
        [
          '-n',
          sourceNamespace || namespace,
          'get',
          GITREPOSITORY_CRD,
          source,
          '--ignore-not-found',
          '-o',
          'jsonpath={.spec.ref.branch}',
        ],
        { env, captureStdout: true, description: `gitops: the branch ${source} follows` },
      )) ?? '',
    ).trim();
    return branch || null;
  } catch {
    return null;
  }
}

/** Documents of a multi-document YAML stream, split on `---` lines. */
const documents = (text) => text.split(/^---[ \t]*$/m);

/** A document's top-level `kind`. */
const kindOf = (doc) => doc.match(/^kind:[ \t]*["']?([^"'\s#]+)/m)?.[1] ?? null;

/**
 * A document's `metadata.name`: the first `name:` one level under the
 * top-level `metadata:`.
 */
function nameOf(doc) {
  const lines = doc.split('\n');
  const start = lines.findIndex((l) => /^metadata:\s*$/.test(l));
  if (start === -1) return null;
  let indent = null;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const lead = line.match(/^[ \t]*/)[0].length;
    if (lead === 0) return null;
    indent ??= lead;
    if (lead !== indent) continue;
    const m = line.match(/^[ \t]*name:[ \t]*["']?([^"'\s#]+)/);
    if (m) return m[1];
  }
  return null;
}

/**
 * The part of a rendered k8s/base (`kubectl kustomize` output) Flux leaves
 * to the CLI: the documents whose kind and name are in `strips`.
 *
 * @param {string} manifests
 * @param {Array<{ kind: string, name: string | null }>} strips
 * @returns {string}
 */
export function cliOwnedManifests(manifests, strips) {
  const owned = (doc) => {
    const kind = kindOf(doc);
    if (!kind) return false;
    const name = nameOf(doc);
    return strips.some((s) => s.kind === kind && (s.name === null || s.name === name));
  };
  return documents(manifests)
    .filter((doc) => doc.trim() && owned(doc))
    .map((doc) => doc.replace(/^\n+/, ''))
    .join('---\n');
}

/**
 * The one line a deploy prints on a cluster Flux runs.
 *
 * @param {string} environment - as the operator names it
 * @returns {string}
 */
export function gitopsDeployNotice(environment) {
  return (
    `CI/CD rolls out your code on ${environment}: a push to main deploys it once its build is ` +
    'green, so this deploy builds no image and applies only infrastructure, secrets and config'
  );
}

/**
 * A k8s-ha environment where Flux runs one side's app and not the other's:
 * a `configure cicd` that stopped partway. The side Flux runs takes its app
 * image from ghcr, the other from a laptop build, so a failover could swap
 * the running code, and the standby copy has no image to copy.
 *
 * @param {{ environment: string, fluxSide: 'primary' | 'standby' }} args
 * @returns {string}
 */
export function mixedGitOpsMessage({ environment, fluxSide }) {
  const other = fluxSide === 'primary' ? 'standby' : 'primary';
  return (
    `flux runs the app on the ${fluxSide} cluster of ${environment} but not on the ${other}, so ` +
    'the two would run different builds. hand both to flux with: ' +
    `vibecarbon configure cicd ${environment}`
  );
}

/**
 * Why a cluster is not ready to be handed to Flux, read from the cluster:
 * its app Secret (vibecarbon-app-secrets) does not hold the address
 * `https://<domain>`. Flux applies k8s/base from the branch, whose app reads
 * SITE_URL from that Secret (refuseUnreadyGitopsProject keeps the local
 * base current, and configure cicd pushes it before the handover). Only a
 * deploy with this version writes the address there; an older one copied
 * .env.local's (often http://localhost:5173, which breaks sign-in, OAuth and
 * every form). A deploy writes the Secret whether Flux runs the cluster or
 * not, so one deploy clears this on a cluster no Flux runs and on one an
 * older `configure cicd` handed to Flux following main alike.
 *
 * Only the Secret is read: what the live app reads SITE_URL from does not
 * matter, since Flux replaces the app with the branch's, and the pod counts
 * are put back after Flux's first apply (settleCountsAfterHandover).
 *
 * @param {{ env: NodeJS.ProcessEnv,
 *   kubectl: (argv: string[], opts: object) => Promise<string | undefined>,
 *   domain?: string | null }} args - domain is the environment's
 *   (`https://<domain>` is the address the app must have); without one, any
 *   https address passes
 * @returns {Promise<string[]>} what is wrong, one phrase each; empty when the
 *   cluster is ready
 */
export async function readFluxHandoverBlockers({ env, kubectl, domain = null }) {
  // The one key: kubectl's jsonpath printer hands this process nothing else
  // of the Secret, and secret: true keeps even this one out of a failure's
  // echo. A cluster never deployed has no Secret, which reads as no address.
  const encoded = String(
    (await kubectl(
      [
        '-n',
        'vibecarbon',
        'get',
        'secret',
        'vibecarbon-app-secrets',
        '--ignore-not-found',
        '-o',
        'jsonpath={.data.SITE_URL}',
      ],
      {
        env,
        captureStdout: true,
        secret: true,
        description: "handover: read the app secret's address",
      },
    )) ?? '',
  ).trim();
  const value = encoded ? Buffer.from(encoded, 'base64').toString() : '';
  const want = domain ? `https://${domain}` : null;
  if (want ? value === want : /^https:\/\//.test(value)) return [];
  return [
    `its app secret has ${value ? `${value} as the app's address` : 'no app address'}, not ${want ?? 'an https address'}`,
  ];
}

/**
 * The refusal for a cluster readFluxHandoverBlockers found not ready.
 *
 * @param {{ cluster: string, environment: string, blockers: string[] }} args -
 *   cluster as the operator reads it (`prod-standby`), environment as they
 *   deploy it (`prod`)
 * @returns {string}
 */
export function fluxHandoverRefusal({ cluster, environment, blockers }) {
  return (
    `${cluster} is not ready for flux: ${blockers.join('; ')}. the app flux runs reads its ` +
    'address from that secret, and a deploy with this version is what writes it there, so ' +
    'handed over now the app would start on the wrong address. deploy once with this version, ' +
    `then run configure cicd again: vibecarbon deploy ${environment}`
  );
}
