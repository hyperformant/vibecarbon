# Kubernetes everywhere: the three gaps, then k8s and k8s-ha on Vultr and Scaleway

Status: approved by Brandon, 2026-11-26.

## Intent

Every provider vibecarbon offers should run every offered tier: compose, k8s
and k8s-ha. Hetzner, DigitalOcean and Linode do. Vultr and Scaleway only run
compose, and the product says "soon" for the rest. The k8s tiers also carry
three known gaps that apply to every provider. Fix those first so the two new
providers inherit a sound base, then bring Vultr and Scaleway up to the same
bar the other three meet: the default e2e scenarios green on GitHub and the
perf table filled.

## Goals

1. The three k8s gaps are closed on every provider (Part A).
2. Vultr runs k8s and k8s-ha (Part B).
3. Scaleway runs k8s and k8s-ha (Part C).
4. `tests/config.ts` gives both providers `defaultSelection: ['compose', 'k8s', 'k8s-ha']`. The default matrix grows from 11 to 15 scenarios. All 15 are green in `e2e-us-perf.yml` runs on main, and the perf table carries rows for both providers' new tiers.
5. User docs, the vendor matrix and the provider guides say "yes" where they say "soon" today.

## Non-goals

- compose-ha anywhere: it is not offered (OFFERED_TIERS) and stays that way.
- Changing how Hetzner, DigitalOcean or Linode clusters work, beyond Part A.
- A release. Releases stay Brandon's call. Main may carry the new tiers before they are proven, because nothing reaches users without a release.
- Traefik 3.8, image bumps, Dependabot work.

## Anti-goals (would make this a failure even if it works)

- Managed Kubernetes (Vultr VKE, Scaleway Kapsule). Every provider runs the same thing: k3s on VMs, provisioned by Pulumi. One approach for all providers.
- `if (provider === 'vultr')` in shared deploy, HA, failover or destroy code. Every difference goes through provider class members, as Linode's did (the survey found no provider-id branch in shared code today).
- A provider token at GitHub, or 22 or 6443 opened wider than the operator CIDRs.
- Retry ladders for provider flakiness. A failure gets a root cause; see the no-retry-ladders rule in AGENTS.md and memory.
- E2E shortcuts a customer cannot use: pre-baked images, rig-scoped caches, pinned server types.

## Constraints

- Follow `docs/adding-a-provider.md`. The Linode lift (#390, commit a0631083, 70 files) is the template; its plan is at `git show a0631083:docs/superpowers/plans/2026-11-07-linode-k8s.md`.
- Boot scripts stay under the census size caps (28 KiB and 31 KiB rendered). Scaleway user data must be ASCII (`assertAsciiCloudInit`).
- CSI and other system images come from our ghcr mirrors (`src/lib/images.js`, `_csi-image-mirror.sh`), never straight from upstream registries on a node. New ghcr packages must be made public by hand; that is a step for Brandon or a token with package admin, and the plan must say when it is needed.
- x86-64 only (`src/lib/deploy/platform.js`).
- Merge first, then real-server tests: the local suite and CI gate each PR; e2e runs on GitHub from main.
- Every census the survey listed (section "Touchpoints") gains entries. A census that would pass vacuously for a new provider is a defect.
- Repo conventions: Conventional Commits, no `!:` or BREAKING CHANGE footers (use a "Compatibility note"), no em dashes in user-facing copy, CLI voice lowercase and friendly.

## Part A: the three gaps (every provider)

### A1. Stale comments about the apiserver address

`src/lib/deploy/k8s/k3s.js:4937-4941` and `carbon/scripts/render-cert-manager.mjs:73` say the in-cluster `kubernetes` Endpoints advertises the master's public IP. It does not: every master installs k3s with `--advertise-address` on its private IP (Hetzner 10.0.1.1 in `carbon/cloud-init/k3s/master-init.sh`; the VPC IP in `do-master-init.sh` and `linode-master-init.sh`), and the private range is open in every cluster firewall.

Decided: rewrite both comments to say what is true now. Keep the cert-manager control-plane pin. Its original reason is history (RCA 2026-07-17, fixed by the private advertise address). Removing it changes scheduling on every cluster for no gain, and would need a real-server run. The comment should say exactly that. The comment at `k3s.js:5447` (Hetzner's `--node-ip` is public) is correct and stays.

### A2. `status` from a new address

`status` reads remote health over SSH, but it is the one SSH-using command that never lets the operator's current IP through the firewall. `shell` and `diagnose` call `ensureOperatorIpAccessWarn` near the top, and `src/lib/operator-ip.js:7` says every command that needs SSH or the k8s API should. From a new address, `status` reports remote health as unavailable with no reason.

Decided: `status` calls `ensureOperatorIpAccessWarn` the same way `diagnose` does, before its remote reads, and only when at least one environment has servers to read. The helper stops early once the IP is saved, so `status` must push the IP to every environment's firewall in one pass, not only the first. With `-json`, stdout stays clean JSON (the helper writes to stderr). Update the comment at `src/status.js:1912-1915` that explains why it did not. A unit test proves the call happens before the first remote read and does not happen when nothing is deployed.

### A3. CI/CD on k8s cannot reach the cluster

`vibecarbon configure cicd <env>` (Stage 2, k8s only) seeds GitHub Environment secrets, uploads the cluster's kubeconfig as `KUBECONFIG_B64`, and dispatches `carbon/.github/workflows/deploy.yml`. Three things stop it from working end to end (none seen live yet; the code makes each certain):
1. The workflow runs kubectl on GitHub-hosted runners against the master's public 6443, which admits only the operator CIDRs, so it cannot connect.
2. Flux's Git credential is the workflow's own `GITHUB_TOKEN` (`deploy.yml`, step "Create flux-system Secret"). GitHub revokes that token when the job ends, so on a private repo Flux stops pulling right after the run that set it up.
3. `carbon/k8s/base/app/rbac.yaml` names a `ghcr-pull-secret` for the app image, and nothing creates it, so a private package's image cannot be pulled.

Options weighed:
- The workflow opens the firewall for its runner: needs a provider token at GitHub. Rejected (anti-goal, and `gitops-deploy.js` deliberately keeps that token off GitHub).
- Allow GitHub's published runner ranges, or open 6443 to everyone: rejected (thousands of ranges, and it undoes the H-2 closeout).
- Pull only. Decided.

The pull model:
- Everything `deploy.yml` applies today moves into the CLI and runs from the operator's machine, which `ensureOperatorIpAccess` already lets in: the `vibecarbon` namespace, the backup CronJob and its settings, `vibecarbon-app-secrets` and `vibecarbon-infra-secrets`, the Flux install, the `flux-system` Git auth Secret, and the root GitRepository and Kustomization.
- After that the cluster pulls: Flux follows the repo's `vibecarbon/deploy` branch (main's newest green build, see the follow-up below), so a push to main stays the deploy verb. Nothing at GitHub ever connects to the cluster.
- Flux reads the repo with a read-only deploy key, one per cluster (a k8s-ha primary and standby each get their own, so either can be revoked alone), created by the CLI with `gh` and named after the environment and side. The private half goes straight into the cluster's `flux-system` Secret and is not kept on disk; rerunning `configure cicd` rotates it. The GitRepository URL becomes `ssh://git@github.com/...` with GitHub's published host keys as known_hosts.
- The app image pull credential (Brandon's call, 2026-11-26): `configure cicd <env>` asks once for a GitHub token with only the `read:packages` scope (a classic token; the prompt links to GitHub's new-token page with that scope preselected). The CLI checks the token's scopes from GitHub's response header and refuses one with more than `read:packages`, saying why: it will live in the cluster. It is stored only as the `ghcr-pull-secret` (dockerconfigjson) in the `vibecarbon` namespace of each cluster (both sides of k8s-ha), never on disk or at GitHub. A rerun does not ask again while that Secret exists; it asks when the Secret is missing or the registry rejects it. When the app package can be pulled anonymously (a public package), the step is skipped. A headless run reads the token from an operator variable registered in `src/lib/config-registry.js` like the others.
- The values already come from the operator's local `.env` (the CLI seeds the GitHub copies from it today), so applying them directly loses nothing. A secret change is applied by `vibecarbon deploy <env>`, as it is on a local-first cluster. The builder confirms `deploy` re-applies both Secrets on a GitOps environment, and makes it so if not.
- `KUBECONFIG_B64` (cluster-admin credentials) is no longer uploaded. That is a security improvement. A copy an earlier CLI put there, and the app secrets copied into GitHub Environments, are named once for the operator to delete, following `noteUnreadTokenSecrets` in `gitops-deploy.js`. The CLI does not delete them by itself.
- `carbon/.github/workflows/deploy.yml` leaves the template, along with whatever only it reads (the GitHub Environment secrets and vars the CLI seeds for it). `refreshGitopsTlsVars` (it updates TLS vars at GitHub after a failover) goes with them. The build workflow gains one job, deploy-branch (follow-up below).
- The help text and docs for `configure cicd` describe the new flow in one or two plain sentences.

This is a user-facing change in how CI/CD works on k8s: secrets are no longer edited at GitHub. My call, flagged for Brandon to check while reading.

Proof: unit and integration tests for the CLI path, plus one real-server run of `configure cicd <env>` on a kept k8s rig against a throwaway GitHub repo, then a push that Flux picks up. Brandon approved it on 2026-11-26; it runs after all three parts are merged, then the repo and servers are deleted.

#### A3 follow-up (2026-11-30): a push to main rolls out, and the CLI stops fighting Flux

What the first cut left broken, found by reading the code (none of it seen on a cluster):
1. A pushed app change never rolled out. The build pushed `ghcr.io/<owner>/<repo>:main`, Flux applied a `k8s/base` whose image line never changed, and with `imagePullPolicy: IfNotPresent` only a node with no cached copy pulled the new build, so pods ran mixed versions.
2. `vibecarbon deploy` on a GitOps environment built, sideloaded and patched in a laptop image, said it succeeded, and Flux put `:main` back within ten minutes without a word.
3. Flux owned `replicas: 2` on the app (and `replicas: 1` on the add-ons it applies): it fought the HPA, undid a k8s-ha standby's zero and undid restore's scale-down.

The design (Brandon's, approved 2026-11-30):
- **A bot branch Flux follows.** Once the tests pass and the image is pushed on a push to main, the build workflow's `deploy-branch` job builds one commit: main's HEAD with every app image line under `k8s/` pinned to the digest just pushed (`ghcr.io/<owner>/<repo>@sha256:...`), the source commit and image recorded as `Vibecarbon-Source:` and `Vibecarbon-Image:` trailers. It force-pushes that commit to `vibecarbon/deploy` with a lease on the commit it read. Flux's GitRepository follows that branch (`ref.branch`, both cluster files). Main never gets a bot commit; tag builds never move the branch; Flux's deploy key stays read-only. The push first used the run's `GITHUB_TOKEN` (`contents: write` on that job only); the follow-up below replaced that with a key only a build of main can read, because a `GITHUB_TOKEN` is not a gate.
- **Ordering.** The job runs one at a time (its own concurrency group, nothing cancelled), and skips when the branch already carries a newer source: the recorded source descends from this run's commit and is still on main. A source no longer on main (a rerun after main was force-pushed) leaves the branch alone, and a deployed commit no longer on main does not count as newer, so resetting main to an older commit deploys it. A tree with no app image line for this repository is a notice, not a failure, so a compose project's build stays green.
- **`configure cicd`** refuses a cluster file whose GitRepository follows any other branch (the https-url refusal's pattern: the fix and `upgrade` named), and its image check now reads the branch through `gh`: no branch yet stops with "push to main, wait for the build to go green, then run this again", one without a pinned image of this repo is refused, and the pinned digest is HEADed at ghcr with the cluster's pull credential (the existing probe flow).
- **`deploy` on a GitOps environment** reads that from the cluster: the Kustomization CRD, then `flux-system/vibecarbon-base` (gitops-cluster.js). The cluster is the record, right from any checkout. There the deploy builds, delivers and patches in no image (the early build started before provisioning is stopped), applies only the part of `k8s/base` the live Kustomization strips with `$patch: delete` (the db, its backup, the TLS Certificate, the registry and Traefik, every claim), still writes both Secrets and everything outside `k8s/base`, and still runs Pulumi. The app patch writes only the Secret versions annotation, so a changed Secret still rolls the app. It prints one line: ci/cd rolls out your code here, a push to main deploys it. A k8s-ha pair where Flux runs one side only says so and names the command.
- **Replica counts are the HPA's and the CLI's.** The app and the add-on Deployments in `k8s/base` declare no `replicas:`. Every CLI write of a count goes through `src/lib/deploy/k8s/replicas.js`: a merge patch of `spec.replicas` alone under the field manager `flux-client-side-apply`. A deploy raises the app to 2 and the add-ons to 1 when lower (never lowers what the HPA raised) and holds a standby at 0; restore, failover and the retired fence use the same patch. `SITE_URL` moved from the shared `vibecarbon-config` ConfigMap into the per-environment app Secret (the app, and each add-on that links back to it, read it there by key), so the CLI no longer patches an object Flux applies; a deploy refuses a `k8s/base` that still reads it from the ConfigMap and names `vibecarbon upgrade`.

Why that field manager (Flux docs, "Why are kubectl edits rolled back by Flux?", checked 2026-11-30): Flux's server-side apply takes over every field written by a manager whose name starts with `kubectl` (`kubectl scale` and a plain `kubectl patch` included) and removes the ones its manifests leave out; a field written under `flux-client-side-apply` that the manifests leave out is kept, and a field the manifests do set is always Flux's. A patch of `spec.replicas` touches no pod template, so it rolls nothing.

What the removal of `replicas:` does to a cluster that exists:
- A fresh cluster: every count is written under `flux-client-side-apply` from the first deploy, so a later `configure cicd` changes nothing.
- A cluster deployed by an earlier CLI, without Flux: its last client-side apply recorded `replicas: 2`, so the first deploy with this version removes the field (the three-way merge deletes what the last apply set and this one does not), the Deployment defaults to one pod, and the raise puts it back to two (on a standby: 0, then 1, then 0). One brief dip, once. That raise is a change of value, so the count moves to `flux-client-side-apply` and a later `configure cicd` leaves it alone. Handing such a cluster to Flux before deploying it once with this version would leave its counts owned by `kubectl` managers, which Flux removes: a standby would run one app pod until the next deploy.
- #591 (the pull model) is in no release (`git tag --contains 1e2bc176` lists none; the newest tag is v0.54.1), so no released cluster runs Flux.

Proof: unit tests (the job's own script run against throwaway git repositories, in every order of three builds; the deploy guard against a fake cluster; the Flux and CLI split checked against real `kubectl kustomize`; a census of every writer that could fight Flux), then a real-server run after merge, which Brandon approves separately.

#### A3 follow-up (2026-12-01): only a build of main can move `vibecarbon/deploy`

The trust boundary. Flux applies whatever `vibecarbon/deploy` holds, so whoever can move that branch decides what runs in production. It must be the same people who decide what reaches `main`: on a repo whose `main` requires review, a branch any writer can push is a way around the review.

Why the run's `GITHUB_TOKEN` can't be the gate (GitHub docs, checked 2026-11-30): anyone with write access can get a `GITHUB_TOKEN` with `contents: write` by pushing a workflow on a branch of their own ("any write-access user can access this token by creating or modifying a workflow file, elevating the permissions of the `GITHUB_TOKEN` if necessary"), and every `GITHUB_TOKEN` push is the same GitHub Actions actor. A ruleset that lets that actor through lets every writer through.

The design (Brandon's, approved 2026-12-01):
- **A write deploy key, held only by main.** `configure cicd <env>` makes an ed25519 key every run and adds its public half to the repo with `read_only: false`, titled `vibecarbon deploy branch` (Flux's keys are `vibecarbon flux <cluster>`, read-only). The private half goes only into the `VIBECARBON_DEPLOY_KEY` secret of the Actions environment `vibecarbon-deploy`, whose deployment branch policy allows `main` alone (custom branch policies, one policy, `main`, of type branch). It reaches `gh` on stdin, never argv or disk. A rerun rotates it: the new key, the secret, then every other key with that title removed, as Flux's rotation does.
- **A ruleset** on `refs/heads/vibecarbon/deploy` with `creation`, `update`, `deletion` and `non_fast_forward`, and `bypass_actors: [{actor_id: null, actor_type: DeployKey, bypass_mode: always}]`, found by its name and updated in place on a rerun. The run that first makes it deletes `vibecarbon/deploy` before it (a 404 or 422 is fine), because no build can make that branch before the key exists, so one already there was pushed by a writer, and the `deletion` rule binds admins too. Then it reads the branch again. If it is back, something else can push it (another write deploy key, or a push at that very moment), so the run deletes the ruleset it just made, by the id the POST returned, and stops: the next run then finds no ruleset and deletes the branch first again, where a ruleset left in place would make it keep the branch. Only a 404 counts as gone: a read that fails otherwise, or a POST that names no ruleset id, takes the ruleset off the same way (by its name when there is no id) and stops, failing closed. If that delete fails, the stop says to delete the ruleset by hand, and why. Verified on github.com on 2026-12-01 against a throwaway public repo: an org admin pushing over https with a token could not create, fast-forward or delete the branch, and a write deploy key over ssh created it and force-pushed a rewrite ("Bypassed rule violations"). `actor_id: null` means every write deploy key on the repo bypasses it, so `configure cicd` names any other write key once.
- **The workflow.** The `deploy-branch` job runs only where `configure cicd` set the repo variable `VIBECARBON_GITOPS` to `true` (in its `if`, beside `main`), so a compose project names no environment, which GitHub would create, records no deployment and pushes no branch. It declares `environment: vibecarbon-deploy`, its `GITHUB_TOKEN` has `contents: read` only, and it pushes over ssh with the environment's key against GitHub's published host keys, pinned in the workflow (StrictHostKeyChecking yes, no global known_hosts). It still runs no project code beside the key. Its concurrency group and source check are unchanged. A job with no key and no branch yet is a notice (a compose project, or a k8s one before `configure cicd <env>`); with a branch a cluster runs, it fails. A refused push says that a `configure cicd` run during the build replaced the key it had read, and that the next push to `main` or a rerun of the job moves the branch. A push with a deploy key starts the workflows that run on that branch, and the build runs only for `main` and `v*` tags, so there is no loop.
- **Order inside `configure cicd`.** The lock is set up once per run, after every check that can refuse the run (the project, each cluster's readiness for Flux, the pull credential), so a refused run changes nothing at GitHub, and before the push to `main`, so the build that push starts can make the branch the handover then waits for. A build that ran before the key existed could not make it; the missing-branch refusal says to run the build workflow on `main` when there is nothing new to push.
- **Where the plan can't.** Probed live on 2026-12-01 on a private repo of an organization on GitHub Free: environments, their custom branch policies and environment secrets work, and a job on another branch that names the environment is refused ("Branch "feature" is not allowed to deploy to vibecarbon-deploy due to environment protection rules"); creating or listing rulesets, reading `rules/branches/main`, and reading or writing classic protection all answer HTTP 403 "Upgrade to GitHub Pro or make this repository public to enable this feature." (GitHub's docs say environments need Pro, Team or Enterprise on a private repo; the probe is what the code follows.) So the key's store follows the environment alone: its secret whenever the environment is there, whether or not a ruleset could be made. That plan refusal, told apart by its 403 and its text, is the only failure that downgrades: a ruleset refused by the plan leaves the branch open and the key in the environment; an environment refused by the plan puts the key in a repo secret of the same name, the one place a job there can read it (the workflow is the same everywhere, since it reads the secret by name and an environment's copy wins over the repo's). On the protection reads, the plan refusal means no protection. With a part refused, `main`'s protection decides: unprotected, nothing is lost, since anyone who can push to `main` can already change what Flux runs, and the run says so in one line and goes on; protected, the run stops before any key exists. Any other failure of the environment, the ruleset or the protection reads stops the run with "try again in a minute", so a busy GitHub never moves the key. One copy only: the run removes the copy in the other store. Admin rights are checked first, since the key, the environment and the ruleset all need them.
- **Refusal of a stale workflow.** `configure cicd` refuses a build workflow whose `deploy-branch` job does not use the environment's key: the ruleset would refuse its `GITHUB_TOKEN` push, and the handover would wait for a branch that never moves.

Not verified on github.com: a private repo of a personal account on the free plan (whether it refuses the environment, and whether a job that names one still runs there). Flux is unchanged.

## Parts B and C: k8s and k8s-ha on Vultr and Scaleway

### Shared decisions

- **Same shape as Linode.** k3s on VMs; a private network for all node-to-node traffic; `--advertise-address` and `--node-ip` on the private address; flannel pinned to the private interface; WireGuard-native flannel as on the others; no cloud controller (k3s's embedded one, as Linode), with the kubelet's `--provider-id` set from instance metadata by the boot script.
- **Firewall.** 22 and 6443 from operator CIDRs only, using the exact port strings `applyOperatorCidrs` rewrites; 80 and 443 from everyone; all TCP, UDP and ICMP inside the private network. k8s-ha adds UDP 51821 from the peer database node's public IP (`effects/k8s-ha.js:578-620`).
- **Storage.** The cloud's own block-storage CSI driver, images mirrored to ghcr, our own StorageClass named per `K8S_STORAGE_CLASS`, volumes named and tagged (or labelled) so destroy can attribute them (`csi-volumes.js` `CSI_DRIVERS` and name regex).
- **Ingress IP.** An address that survives replacing the master, so DNS does not move on scale: Vultr ReservedIp (as Linode); Scaleway the master's flexible IP, which is already its own resource in the compose program. Both `K8S_FLOATING_IP = true`. If a probe shows either cannot be attached at create the way Linode's is, fall back to DigitalOcean's approach (`K8S_FLOATING_IP = false`, records at the master) and say so in the PR.
- **Every node gets a public IPv4** for egress (image pulls, the S3 backups). On Scaleway that is a flexible IP per node (`IPV4_MONTHLY` 3.65, already in the price display). A Scaleway Public Gateway would save the IPs but adds a billed resource and a second egress path that no other provider has. Rejected for simplicity.
- **Autoscaled workers join the private network.** The carbon-autoscaler sidecar creates workers through `createServer({networks, firewalls, userData})`. Both providers' `createServer` ignore `networks` today, and `serverNetworkIds` returns []. Fix both, and bump `CARBON_AUTOSCALER_TAG`, or autoscaled workers never join the cluster.
- **HA pairs** use the existing `HA_REGIONS` and the standby picker (Vultr ewr and ord; Scaleway fr-par-1 and nl-ams-1). Failover is the existing DNS flip; nothing provider-specific.
- **E2E.** New scenarios in `tests/config.ts`: Vultr v3 (k8s) and v4 (k8s-ha), Scaleway s3 and s4, using the existing DNS zones (threvidence.com, yachtbunker.com). `scaleTo` entries for every type the picker can default to on a master. Deploy budgets in `tests/e2e/checks/deploy-budgets.json` are calibrated from the first green runs, per the existing rule.

### Vultr specifics

- Pulumi `@ediri/vultr` has what is needed: `Vpc` (or `Vpc2`, whichever Vultr currently recommends; probe first), `ReservedIp`, `BlockStorage`, `Instance.vpcIds`, `reservedIpId`, `internalIp`.
- No fixed private IPs, so the db and workers wait on the master's assigned private IP, as DigitalOcean's program does.
- Firewall rules are separate Pulumi resources that the REST side rewrites (operator CIDRs, 51821). Compose already reconciles that drift with `repairVultrFirewallRuleInputs`; k8s uses the same mechanism.
- BlockStorage and ReservedIp take a label but no tags. Destroy attributes them by captured ids and by name, never by a region-wide guess.

### Scaleway specifics

- Pulumi `@pulumiverse/scaleway` has `vpc.PrivateNetwork` (regional), `ipam.Ip` for static private addresses, `Server.privateNetworks[].ipamIpIds`, `block.Volume`, `instance.PrivateNic`. Fixed private addresses through IPAM are preferred, because they remove the wait on the master (Hetzner and Linode do this).
- Servers are zonal, private networks regional: the network lives in the zone's region.
- `k8sCloudSecrets` returns the access key, secret key, project id and zone that the CSI driver needs.
- Provider id format `scaleway://instance/<zone>/<uuid>` (`tests/_shared/provider-expected.ts:141`).
- All new scripts are ASCII.

### Verify before coding (task 1 of each provider's plan)

Read-only API calls and docs. No probe servers: the first real e2e run is the probe, and anything a doc cannot settle is found at boot instead of pinned.
1. The private interface: the boot script finds it at boot as the interface that holds the private IP from metadata, so no name is pinned.
2. Whether the Vultr firewall and Scaleway security groups filter private-network traffic at all, and whether the private network is reachable from anything outside the project.
3. How each CSI driver ships. A release manifest with the version in the URL works with `scripts/version-channel.mjs` `DRIVER_URL`. If scaleway-csi ships only as a Helm chart, render it once at a pinned version and commit the rendered manifest; nodes never run helm.
4. The CSI `volumeHandle` format (Scaleway's is probably `<zone>/<uuid>`), which `CSI_DRIVERS.volumeId` must parse.
5. The metadata endpoints for the public IP, private IP and instance id.
6. The user-data size limit on each cloud.
7. Whether a reserved or flexible IP can be attached at server create.

A finding that breaks one of the shared decisions above stops that part and comes back to Brandon with a recommendation.

## Order of work and delivery

1. Part A, one PR per gap (A1 and A2 are small; A3 is medium and needs its kept-rig run).
2. Part B (Vultr), one plan, PRs in Linode's task order: provider class and boot scripts, IaC program, CSI and images, destroy and sweeps, autoscaler, e2e config, docs.
3. Part C (Scaleway), same shape. Vultr goes first because it is closest to Linode and DigitalOcean (VPC, reserved IP, no fixed addresses).
4. When A, B and C are all merged (and not before): the A3 proof run, then `e2e-us-perf.yml` for all 15 default scenarios. RCA every failure, fix on a branch, merge, rerun. Done when each provider's whole default selection is green in one run and the bot perf PRs are merged.

Each part gets its own implementation plan (`docs/plans/`), executed subagent-driven, with a whole-branch review before the PR. Shipped plans fold into `docs/decisions/` as usual.

## Decisions Brandon made

Answered 2026-11-26 (Brandon approved the design the same day):
- App image pull credential: a `read:packages` token, asked once (A3 above).
- Merges: every PR is squash-merged as soon as its required checks are green, without asking.
- Real-server runs: none until all of Parts A, B and C are merged. Then the A3 proof run (approved), then the e2e runs.
- Account limits: not checked; run and see. A quota error is a quota, not a code failure. Peak is one k8s-ha scenario at a time: about 8 servers, the same number of public IPs on Scaleway, a private network in each of two regions, a few block volumes.

## Touchpoints (from the survey)

Provider class statics and methods (`SUPPORTED_TIERS`, `ROLE_CANDIDATES`, `DEFAULT_K8S_NODE_TYPE`, `K8S_IMAGE`, `DEFAULT_VPC_CIDR`, `K8S_STORAGE_CLASS`, `K8S_ASSETS`, `K8S_FLOATING_IP`, `K8S_DESTROY_BACKSTOP`, `k8sRegionProblem`, `K8S_RETIRED_CLOUD_SECRETS`, `getK8s{Master,Worker,Db}UserData`, `getK8sProgram`, `k8sCloudSecrets`, `createServer` with networks, `listNetworks` with name, `serverNetworkIds`, `deleteNetworkByName`, `deleteReservedIpByAddress`, `volumeName`, `labelValue`, `buildReplicationFirewallRules`); `src/lib/iac/programs/<id>-k8s.js`; `carbon/cloud-init/k3s/<id>-{master,worker}-init.sh`; `src/lib/images.js` (CSI version, `CSI_SIDECAR_MIRRORS`, `csiUpstreamImagePins`, `CARBON_AUTOSCALER_TAG`); `src/lib/csi-volumes.js`; destroy backstop and orphan-volume code; e2e sweeps; `tests/config.ts`; `deploy-budgets.json`; every census the survey named (provider-expected, csi-install-rewrite, k3s-server-flags, pulumi-recorder, server-create-timeouts, k8s-image-mirrors, version-channel-plan, k8s-floating-ip-output, floating-ip-backstop, iac-dispatch, supported-tiers, provider-contract, destroy-field-accessors, role-candidates, k8s-storage-class-literal-guard, supported-tiers-scenario-coverage, reference-scenarios, selection-grammar, calibrate-deploy-budgets, sweep-reserved-ip-coverage, k8s-backstop, orphaned-volumes-cleanup, prompt-provider-select, region-for-tier, standby-region-by-price, sizing-k8s-region-guard, readme-provider-coverage, terminology-census); README, FEATURES.md, `vendor-matrix.tsx`, carbon docs, `en.json`, `scripts/cost-grid.js`, `docs/tests.md`, the running-e2e-matrix skill.

## Left to the builder

- Program structure, resource naming within the shared templates, test file layout.
- The exact wording of comments, help text and docs, within the voice rules.
- Which existing helper each piece reuses.
- Splitting a plan task when it turns out larger than expected.
