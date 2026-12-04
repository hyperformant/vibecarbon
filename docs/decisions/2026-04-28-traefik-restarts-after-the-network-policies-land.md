# 2026-04-28: Traefik restarts after the NetworkPolicies land

`applyK3sManifests` (`src/lib/deploy/k8s/k3s.js`, step 10) force-deletes the
Traefik pod once the base apply, the Certificates and the app rollout are
done, and waits for its rollout; a failure there only warns. The Hetzner CCM
runs without `HCLOUD_NETWORK`. This predates the first public commit
(2026-08-22); the incidents are from deploy runs then.

**Why:** when Traefik starts during the kustomize apply, kube-router may not
have installed the iptables rules for the new NetworkPolicies yet. Traefik's
first connection to the apiserver (10.43.0.1:443) races the rule install, it
loops on `connect: connection refused`, never loads its IngressRoutes, and
serves its default 404 on every request (k8s-hetzner deploy, 2026-04-28).
Restarting Traefik by hand fixed every observed case (a k8s-ha verify and a
k8s-hetzner restore probe); the restart in the deploy closes the race. The fix
also widened NetworkPolicy egress in `carbon/k8s/base/{traefik,app}/network-policy.yaml`.

Setting `HCLOUD_NETWORK` on the Hetzner CCM, so it fills each Node's
InternalIP from the private network, was tried for the same loop and
reverted: k3s installs with `--node-ip=<public>`, so the kubelet's TLS
certificate names only the public IP, and `kubectl logs` and `exec` then fail
with `x509: certificate is valid for 127.0.0.1, <public>, not 10.0.1.x`,
which breaks every diagnostic the deploy relies on.

**Do not undo:** do not drop the post-apply Traefik restart, and do not set
`HCLOUD_NETWORK` on the Hetzner CCM while k3s runs on the public node IP. The
restart waits for live ACME challenges first (#413).

**Guard:** `tests/unit/deploy/traefik-restart-challenge-census.test.ts` (the
restart is the only one, and it waits for challenges).
