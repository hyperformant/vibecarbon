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
  } catch (err) {
    throw new Error(
      `kubectl answered with something other than json when asked for ${namespace}/${name}, so ` +
        'this deploy cannot tell what flux runs on the cluster. run it again in a minute.',
      { cause: err },
    );
  }
  return { strips: strippedByPatches(kustomization?.spec?.patches) };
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
 * The Deployments in the vibecarbon namespace the CLI applies itself: the
 * cluster files strip them from Flux's build (`$patch: delete`), so a count
 * on them is never Flux's to remove. Pinned to both cluster files' strips in
 * gitops-cluster.test.ts.
 */
export const CLI_APPLIED_DEPLOYMENTS = ['local-registry', 'traefik'];

/** The one blocker that is not an older deploy: no app deployed at all. */
const NO_APP_YET = 'it has no app deployment yet';

/** A Deployment's count when Flux removes the field: the API's default. */
const DEFAULT_REPLICAS = 1;

/**
 * The managers whose fields Flux takes over and then removes when its
 * manifests leave them out (Flux FAQ, "Why are kubectl edits rolled back by
 * Flux?"): kubectl's own (`kubectl-client-side-apply` for an apply,
 * `kubectl-patch`, a plain `kubectl scale`). Not `flux-client-side-apply`,
 * the one Flux leaves alone and replicas.js writes under.
 */
const FLUX_TAKES_OVER = /^kubectl(?:-|$)/;

/**
 * Why a cluster is not ready to be handed to Flux, read from the cluster:
 * the last deploy there was by a vibecarbon from before this one, which
 * kept the app's address in the shared vibecarbon-config ConfigMap and
 * wrote pod counts as kubectl. Flux applies k8s/base from the branch, whose
 * app reads SITE_URL from the app Secret, and takes over and removes every
 * count kubectl owns. Handed over as it is, the app would start on whatever
 * address an old deploy copied from .env.local (often http://localhost:5173,
 * which breaks sign-in, OAuth and every form), and a k8s-ha standby's app
 * and add-ons would go from 0 to 1 pod. A deploy with this version writes
 * `https://<domain>` into the Secret, applies the app that reads it there,
 * and writes every count under the manager Flux leaves alone, so afterwards
 * this finds nothing.
 *
 * A count kubectl still owns at the default (1) is left out: Flux removing
 * it changes nothing. An add-on's count that sat at 1 through the first new
 * deploy stays kubectl's that way, since the deploy only writes a count it
 * changes.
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
  const read = async (argv, what) => {
    const out = String(
      (await kubectl(argv, { env, captureStdout: true, description: `handover: read ${what}` })) ??
        '',
    ).trim();
    if (!out) return null;
    try {
      return JSON.parse(out);
    } catch (err) {
      throw new Error(
        `kubectl answered with something other than json when asked for ${what}, so this run ` +
          'cannot tell whether the cluster is ready for flux. run it again in a minute.',
        { cause: err },
      );
    }
  };
  const blockers = [];
  const deployments =
    (await read(
      ['-n', 'vibecarbon', 'get', 'deployments', '-o', 'json', '--show-managed-fields'],
      'the deployments in vibecarbon',
    )) ?? {};
  const items = Array.isArray(deployments.items) ? deployments.items : [];
  const app = items.find((d) => d?.metadata?.name === 'app');
  if (!app) {
    return [NO_APP_YET];
  }

  const siteUrl = (app.spec?.template?.spec?.containers ?? [])
    .flatMap((ct) => ct?.env ?? [])
    .find((e) => e?.name === 'SITE_URL');
  const fromSecret = siteUrl?.valueFrom?.secretKeyRef;
  if (fromSecret?.name !== 'vibecarbon-app-secrets' || fromSecret?.key !== 'SITE_URL') {
    blockers.push(
      'its app reads its address from the shared vibecarbon-config config map, not the app secret',
    );
  } else {
    // The one key, not the Secret: its other values stay off this machine,
    // and secret: true keeps even this one out of a failure's echo.
    const encoded = String(
      (await kubectl(
        [
          '-n',
          'vibecarbon',
          'get',
          'secret',
          'vibecarbon-app-secrets',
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
    if (want ? value !== want : !/^https:\/\//.test(value)) {
      blockers.push(
        `its app secret has ${value ? `${value} as the app's address` : 'no app address'}, not ${want ?? 'an https address'}`,
      );
    }
  }

  const kubectlCounts = items
    .filter((d) => !CLI_APPLIED_DEPLOYMENTS.includes(d?.metadata?.name))
    .filter((d) => (d?.spec?.replicas ?? DEFAULT_REPLICAS) !== DEFAULT_REPLICAS)
    .filter((d) =>
      (d?.metadata?.managedFields ?? []).some(
        (m) =>
          FLUX_TAKES_OVER.test(String(m?.manager ?? '')) && m?.fieldsV1?.['f:spec']?.['f:replicas'],
      ),
    )
    .map((d) => `${d.metadata.name} (${d.spec.replicas})`);
  if (kubectlCounts.length > 0) {
    blockers.push(
      `kubectl owns the pod count of ${kubectlCounts.join(' and ')}, which flux would remove`,
    );
  }
  return blockers;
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
  if (blockers.includes(NO_APP_YET)) {
    return (
      `${cluster} has no app on it yet, so there is nothing for flux to take over. deploy it ` +
      `first: vibecarbon deploy ${environment}`
    );
  }
  return (
    `${cluster} was last deployed by an older vibecarbon: ${blockers.join('; ')}. handed to flux ` +
    'like this, the app would start on the wrong address or with the wrong number of pods. deploy ' +
    "once with this version first, so flux finds the app's address and pod counts where it leaves " +
    `them: vibecarbon deploy ${environment}`
  );
}
