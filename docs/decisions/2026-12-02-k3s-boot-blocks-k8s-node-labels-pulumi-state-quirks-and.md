# 2026-12-02: k3s boot blocks, k8s node labels, Pulumi state quirks and provider error reads are written once (#692)

A refactor. Each of these had a copy per provider or per role, and each is
now written once:

- The k3s boot scripts' five-attempt install loop, their registries.yaml
  and Hetzner's node-address wait are includes (`_k3s-install.sh`'s
  `k3s_install`, `_k3s-registries.sh` from `REGISTRY_IP`,
  `_hetzner-node-ips.sh`). Every role's install flags and registries.yaml
  render the same; the install log lines no longer name the role, so
  boot-timing's `k3s install attempt` grep sees worker and db retries too.
- `k8sNode` (`src/lib/iac/k8s-node.js`) gives every k8s program's node its
  labels and user data. Hetzner's static nodes now carry `cluster`, as the
  other providers' nodes and Hetzner's autoscaler workers already did.
- `lib/iac/index.js` names no provider: Vultr's gone-resource probes and
  firewall rule repair and DigitalOcean's size-refusal message are provider
  hooks (`STATE_GONE_PROBES`, `repairRefreshedState`, `upFailureExplainer`,
  null on `BaseProvider`).
- `loadCatalog` is DigitalOcean's, Linode's and Vultr's `fetchServerTypes`;
  `refusalReason` with each provider's `errorReason` reads every API error
  body. The lazy-loader statics stay one literal `import()` each: a helper
  would remove nothing, and knip, vite and `vi.mock` need the literal.

**Why:** a fix to one copy missed the others. Hetzner's nodes lacked the
`cluster` label for that reason, four error messages said "unknown error"
in lower case, and DigitalOcean's droplet create threw a JSON parse error on
a non-JSON refusal where every other read said "Unknown error".

**Do not undo:** do not copy the install loop or the registries.yaml heredoc
back into a boot script, and do not branch on a provider id in
`lib/iac/index.js`: give the provider class a hook.

**Guard:** `tests/unit/iac/cloud-init-include.test.ts` (every script takes
the includes), `tests/unit/deploy/k3s-install-snippet.test.ts`,
`tests/unit/iac/k8s-node.test.ts` (every program's nodes carry `cluster`),
`tests/unit/iac/iac-names-no-provider.test.ts`,
`tests/unit/providers/base-template-helpers.test.ts`.
