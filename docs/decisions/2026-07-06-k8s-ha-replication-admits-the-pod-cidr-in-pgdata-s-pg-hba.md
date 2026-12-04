# 2026-07-06: k8s-ha replication admits the pod CIDR, in PGDATA's pg_hba

The primary's pg_hba admits replication from the WireGuard tunnel subnet and
the whole k3s pod CIDR, as plain `host` lines with scram-sha-256
(`buildReplicationHbaLines`, `src/lib/deploy/k8s/ha/index.js`). The rules go
into the file `SHOW hba_file` names, which on our db image is
PGDATA/pg_hba.conf on the volume; the script refuses (exit 1) when that path
is not under PGDATA. This predates the first public commit (2026-08-22); the
incident is from a live rig then.

**Why:** the replication connection is relayed (standby db, local gateway,
wg0, primary gateway, the 127.0.0.1:5433 hostPort, NAT into the pod
network), so the primary's postgres sees the node's CNI gateway as the
source: `FATAL: no pg_hba.conf entry for replication connection from host
"10.42.2.1"`. Each node's cni0 gateway is a /24 carved from the pod CIDR. The
pg_isready probe passed anyway, since it never authenticates. A file in
PGDATA survives restarts, rides wal-g base backups and reaches the standby
through pg_basebackup, so both lines hold from either side after a failover.

**Do not undo:** do not narrow the rule to a tunnel IP, a /32 or one node's
/24: a replaced node gets another gateway. Do not write the rules to a file
outside PGDATA: the next restart reverts it and replication fails much later
and much less clearly. Both CIDRs are cluster-internal; the only cross-host
path in is the peer-scoped WireGuard port, and auth stays scram-sha-256 with
the per-deploy REPL_PASSWORD.

**Guard:** `tests/unit/deploy/k8s-ha-repl-gateway.test.ts` (the script reads
`SHOW hba_file` and never sets it).
