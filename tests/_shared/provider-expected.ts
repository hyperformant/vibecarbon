/**
 * Which providers are implemented, with their pinned identity and credential
 * statics: the customer-visible contract (TOKEN_ENV is the variable a project's
 * .env.local holds and must never be renamed). provider-contract.test.ts
 * asserts every provider class matches; registry.test.ts derives its provider
 * count from `Object.keys(EXPECTED)`. It lives outside a `*.test.ts` file
 * because biome's noExportsInTest forbids exports there. A new provider needs
 * a row here.
 */
export const EXPECTED: Record<
  string,
  {
    name: string;
    tokenEnv: string;
    cliTokenEnv: string;
    providerIdPrefix: string;
    defaultRegion: string;
    pricingUrl: string;
    s3RegionEnv: string;
    defaultComposeType: string;
    defaultK8sNodeType: string;
    k8sAssets: {
      csiNodeDaemonSet: string;
      csiControllerSelector: string;
      ccmDeployment: string;
      ccmSelector: string;
      networkEnvVar: string;
    };
    k8sStorageClass: string;
    osImage: string;
  }
> = {
  hetzner: {
    name: 'Hetzner Cloud',
    tokenEnv: 'HETZNER_API_TOKEN',
    cliTokenEnv: 'HCLOUD_TOKEN',
    // CA's providerID join key — must match what the hcloud CCM stamps on
    // nodes (dossier: Instance.id === node .spec.providerID).
    providerIdPrefix: 'hcloud://',
    defaultRegion: 'nbg1',
    pricingUrl: 'https://www.hetzner.com/cloud/',
    s3RegionEnv: 'HETZNER_STORAGE_REGION',
    // cpx22, not cx23: the whole cx*3 line reads available:false across
    // fsn1/nbg1/hel1, and nbg1 is defaultRegion above — these seeded headless
    // deploys with a SKU the API refuses to place.
    defaultComposeType: 'cpx22',
    defaultK8sNodeType: 'cpx22',
    // C7c — hoisted verbatim from scale.js's csi-node rollout wait,
    // diagnose.js's CCM/CSI label selectors + CCM-deployment env-var probe,
    // and shell.js's network env export + banner.
    k8sAssets: {
      csiNodeDaemonSet: 'daemonset/hcloud-csi-node',
      csiControllerSelector:
        'app.kubernetes.io/component=controller,app.kubernetes.io/name=hcloud-csi',
      ccmDeployment: 'hcloud-cloud-controller-manager',
      ccmSelector: 'app=hcloud-cloud-controller-manager',
      networkEnvVar: 'HCLOUD_NETWORK',
    },
    k8sStorageClass: 'hcloud-volumes',
    // M3 Task 2 — matches hetzner-k8s.js's `image: 'ubuntu-26.04'` literal.
    osImage: 'ubuntu-26.04',
  },
  linode: {
    name: 'Linode',
    tokenEnv: 'LINODE_API_TOKEN',
    cliTokenEnv: 'LINODE_TOKEN',
    providerIdPrefix: 'linode://',
    defaultRegion: 'us-iad',
    pricingUrl: 'https://www.linode.com/pricing/',
    // Endpoint-slug form (us-iad-1, not us-iad) — see
    // linode-objectstorage.js's REGIONS doc for the compute→cluster split.
    s3RegionEnv: 'LINODE_STORAGE_REGION',
    defaultComposeType: 'g6-standard-2',
    defaultK8sNodeType: 'g6-standard-2',
    // k8s runs the Linode block storage CSI driver (a StatefulSet controller
    // and a DaemonSet node plugin). No CCM is deployed, so its fields are
    // deliberately empty; the storage-class literal is the Delete-reclaim
    // class the master boot script creates.
    k8sAssets: {
      csiNodeDaemonSet: 'daemonset/csi-linode-node',
      csiControllerSelector: 'app=csi-linode-controller',
      ccmDeployment: '',
      ccmSelector: '',
      networkEnvVar: '',
    },
    k8sStorageClass: 'linode-block-storage-vibecarbon',
    osImage: 'linode/ubuntu26.04',
  },
  vultr: {
    name: 'Vultr',
    tokenEnv: 'VULTR_API_TOKEN',
    // What @ediri/vultr reads — distinct from tokenEnv by the uniqueness
    // contract, and genuinely a different var on this provider.
    cliTokenEnv: 'VULTR_API_KEY',
    providerIdPrefix: 'vultr://',
    defaultRegion: 'ewr',
    pricingUrl: 'https://www.vultr.com/pricing/',
    // Cluster slug of the operator's per-subscription keys (e.g. ewr1) —
    // effectively REQUIRED config on Vultr; see vultr-objectstorage.js.
    s3RegionEnv: 'VULTR_STORAGE_REGION',
    defaultComposeType: 'vc2-2c-4gb',
    defaultK8sNodeType: 'vc2-2c-4gb',
    // vultr-csi v0.19.1's workloads; no CCM (k3s's embedded cloud
    // controller). The Delete-reclaim class the master's boot script makes.
    k8sAssets: {
      csiNodeDaemonSet: 'daemonset/csi-vultr-node',
      csiControllerSelector: 'app=csi-vultr-controller',
      ccmDeployment: '',
      ccmSelector: '',
      networkEnvVar: '',
    },
    k8sStorageClass: 'vultr-block-storage-vibecarbon',
    // Ubuntu 26.04 LTS x64, the compose image (vultr-k8s.js osId).
    osImage: '2760',
  },
  scaleway: {
    name: 'Scaleway',
    // Operator-facing SPELLED-OUT name vs the plugin's native one — same
    // split as every sibling (HETZNER_API_TOKEN→HCLOUD_TOKEN,
    // VULTR_API_TOKEN→VULTR_API_KEY). TOKEN_ENV is what the operator sets
    // (and the REST X-Auth-Token value); CLI_TOKEN_ENV is what the Pulumi
    // Scaleway provider reads (SCW_SECRET_KEY). The provider additionally
    // needs SCW_ACCESS_KEY + SCW_DEFAULT_PROJECT_ID, EMITTED (translated
    // from the operator's SCALEWAY_* triple) by buildIacEnv — the
    // multi-credential seam — not via a second token static.
    tokenEnv: 'SCALEWAY_SECRET_KEY',
    cliTokenEnv: 'SCW_SECRET_KEY',
    // No Scaleway CCM runs: k3s takes the provider id `scaleway://<server
    // uuid>` from the boot script's --kubelet-arg, the prefix plus the
    // server id, as the shared parsers read it.
    providerIdPrefix: 'scaleway://',
    // A ZONE (3-part), not a region — Scaleway's Instance API is
    // zone-scoped and ScalewayProvider.REGIONS is keyed on zones.
    defaultRegion: 'fr-par-1',
    pricingUrl: 'https://www.scaleway.com/en/pricing/',
    // Object-storage REGION (fr-par / nl-ams) — normally DERIVED by
    // stripping the zone's trailing `-N` (zoneToS3Region); optional
    // override for parity with the sibling providers.
    s3RegionEnv: 'SCALEWAY_STORAGE_REGION',
    defaultComposeType: 'BASIC3-X2C-4G',
    defaultK8sNodeType: 'BASIC3-X2C-4G',
    // scaleway-csi v0.3.6, rendered from its Helm chart: a Deployment
    // controller and a DaemonSet node plugin, each labelled with a bare
    // `app=` key. No CCM: k3s's embedded cloud controller runs instead. The
    // StorageClass is our own, which the master's boot script writes.
    k8sAssets: {
      csiNodeDaemonSet: 'daemonset/scaleway-csi-node',
      csiControllerSelector: 'app=scaleway-csi-controller',
      ccmDeployment: '',
      ccmSelector: '',
      networkEnvVar: '',
    },
    k8sStorageClass: 'scaleway-block-vibecarbon',
    osImage: 'ubuntu_resolute',
  },
  digitalocean: {
    name: 'DigitalOcean',
    tokenEnv: 'DIGITALOCEAN_API_TOKEN',
    cliTokenEnv: 'DIGITALOCEAN_TOKEN',
    providerIdPrefix: 'digitalocean://',
    defaultRegion: 'nyc3',
    pricingUrl: 'https://www.digitalocean.com/pricing/droplets',
    s3RegionEnv: 'DIGITALOCEAN_STORAGE_REGION',
    defaultComposeType: 's-2vcpu-4gb',
    // M3 Task 1 — real k8s-facing statics; SUPPORTED_TIERS gained `k8s`
    // in Task 6 (k8s-ha remains Hetzner-only).
    defaultK8sNodeType: 's-2vcpu-4gb',
    k8sAssets: {
      csiNodeDaemonSet: 'daemonset/csi-do-node',
      csiControllerSelector: 'app=csi-do-controller',
      ccmDeployment: 'digitalocean-cloud-controller-manager',
      ccmSelector: 'app=digitalocean-cloud-controller-manager',
      networkEnvVar: '',
    },
    k8sStorageClass: 'do-block-storage',
    osImage: 'ubuntu-26-04-x64',
  },
};
