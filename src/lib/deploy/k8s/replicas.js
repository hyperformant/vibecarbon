/**
 * The app tier's replica counts, and the one way the CLI writes them.
 *
 * The app Deployment and the add-ons k8s/base runs (redis, metabase, n8n)
 * declare no `replicas:` (carbon/k8s/base/app/deployment.yaml). On a cluster
 * handed to Flux (`vibecarbon configure cicd <env>`), whatever the manifests
 * declare is Flux's, and Flux puts it back on every reconcile: it fought the
 * HPA, undid a k8s-ha standby's zero and undid restore's scale-down. So the
 * count belongs to the HPA (hpa.yaml) and to the CLI, which writes it here.
 *
 * Every write is a merge patch of `spec.replicas` under the field manager
 * FLUX_KEPT_FIELD_MANAGER. Flux's server-side apply takes over every field a
 * manager whose name starts with `kubectl` wrote (`kubectl scale` and a
 * plain `kubectl patch` included) and removes what its manifests leave out,
 * so a count written that way would go back to 1 on the next reconcile. A
 * field written under `flux-client-side-apply` that the manifests leave out
 * stays (Flux FAQ, "Why are kubectl edits rolled back by Flux?"). A patch of
 * `spec.replicas` changes no pod template, so it rolls nothing. On a cluster
 * without Flux the manager changes nothing.
 *
 * tests/unit/deploy/flux-owned-writers-census.test.ts holds every writer of
 * an app tier count or image to this, or to its recorded reason.
 */

/** The field manager whose fields Flux leaves alone when its manifests leave them out. */
export const FLUX_KEPT_FIELD_MANAGER = 'flux-client-side-apply';

/** The app's floor: the HPA's minReplicas (carbon/k8s/base/app/hpa.yaml). */
export const APP_REPLICAS = 2;

/** An add-on's count: one pod. */
export const ADDON_REPLICAS = 1;

/**
 * kubectl argv that sets a workload's replica count under
 * FLUX_KEPT_FIELD_MANAGER. The same argv goes to a local kubectl and,
 * through sshKubectl, to the master's.
 *
 * @param {{ namespace?: string, kind?: string, name: string, replicas: number }} args
 * @returns {string[]}
 */
export function replicasPatchArgv({
  namespace = 'vibecarbon',
  kind = 'deployment',
  name,
  replicas,
}) {
  if (!Number.isSafeInteger(replicas) || replicas < 0) {
    throw new Error(`replicasPatchArgv: ${kind}/${name} needs a whole count, got ${replicas}`);
  }
  return [
    '-n',
    namespace,
    'patch',
    `${kind.toLowerCase()}/${name}`,
    '--type=merge',
    '-p',
    JSON.stringify({ spec: { replicas } }),
    `--field-manager=${FLUX_KEPT_FIELD_MANAGER}`,
  ];
}

/**
 * The same write as one shell command, for a line that tells the operator
 * what to run by hand.
 *
 * @param {{ namespace?: string, kind?: string, name: string, replicas: number }} args
 * @returns {string}
 */
export function replicasCommand({ namespace = 'vibecarbon', kind = 'deployment', name, replicas }) {
  const [, , , target, , , patch, manager] = replicasPatchArgv({ namespace, kind, name, replicas });
  return `kubectl -n ${namespace} patch ${target} --type=merge -p '${patch}' ${manager}`;
}

/**
 * Raise each workload that exists to at least its count, and leave one that
 * already runs that many or more alone: the HPA may have scaled the app up,
 * and a deploy is no reason to scale it down. One read for every workload
 * in a namespace, then a patch (replicasPatchArgv) for each one below its
 * count. A workload that does not exist (an add-on not on this cluster) is
 * skipped.
 *
 * Why a deploy writes it at all: the manifests declare no count, so a new
 * Deployment starts with one pod, and one a standby's zero or an
 * interrupted restore left at 0 would stay there.
 *
 * @param {{ env: NodeJS.ProcessEnv,
 *   workloads: Array<{ namespace?: string, name: string, replicas: number }>,
 *   kubectl: (argv: string[], opts: object) => Promise<string | undefined> }} args
 * @returns {Promise<string[]>} the workloads it raised, as `namespace/name`
 */
export async function raiseReplicasTo({ env, workloads, kubectl }) {
  const raised = [];
  const namespaces = [...new Set(workloads.map((w) => w.namespace ?? 'vibecarbon'))];
  for (const namespace of namespaces) {
    const out = await kubectl(
      [
        '-n',
        namespace,
        'get',
        'deployments',
        '-o',
        'jsonpath={range .items[*]}{.metadata.name}={.spec.replicas}{"\\n"}{end}',
      ],
      { env, captureStdout: true, description: `read the replica counts in ${namespace}` },
    );
    const live = new Map(
      String(out ?? '')
        .split('\n')
        .map((line) => line.trim().split('='))
        .filter(([name, count]) => name && /^\d+$/.test(count ?? ''))
        .map(([name, count]) => [name, Number(count)]),
    );
    for (const w of workloads.filter((x) => (x.namespace ?? 'vibecarbon') === namespace)) {
      const current = live.get(w.name);
      if (current === undefined || current >= w.replicas) continue;
      await kubectl(replicasPatchArgv({ namespace, name: w.name, replicas: w.replicas }), {
        env,
        description: `raise ${namespace}/${w.name} from ${current} to ${w.replicas} replicas`,
      });
      raised.push(`${namespace}/${w.name}`);
    }
  }
  return raised;
}
