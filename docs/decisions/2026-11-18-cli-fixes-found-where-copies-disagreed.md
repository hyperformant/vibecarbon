# 2026-11-18: CLI fixes found where copies disagreed

- `diagnose` on k8s checks host keys against the environment's own
  `.vibecarbon/known_hosts_<env>`, not the operator's `~/.ssh/known_hosts`.
- The compose-HA streaming check rejects a replication state it cannot
  recognise, as the k8s check did, so an ssh banner is never recorded as a
  state.
- A provider refusal whose body is not JSON still names what failed (it used
  to raise a SyntaxError), Hetzner's `renameServer` throws on a refusal, and
  `getServer` on Vultr and Scaleway keeps the HTTP status.
- Hetzner's failover upsert writes its own `HA_TTL`, not a literal 60.

**Guard:** the test added with each fix.
