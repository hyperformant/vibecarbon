# Vibecarbon: DigitalOcean Deployment

Deploying to DigitalOcean is fully automated by the CLI. You do not create Droplets, configure Cloud Firewalls, edit compose files, or set up replication by hand. One command provisions the infrastructure, deploys the app, and wires DNS + TLS:

```bash
vibecarbon deploy -mode compose  # or -mode k8s / k8s-ha
```

This guide covers setup prerequisites, cloud resource handling, and operational procedures for DigitalOcean deployments.

---

## Why DigitalOcean?

| Feature | Benefit |
|---------|---------|
| **Developer Experience** | High-performance Droplets, simple UI, straightforward API |
| **Global Regions** | NYC1, NYC3, SFO3, AMS3, FRA1, LON1, SGP1, SYD1 |
| **Spaces Object Storage** | S3-compatible Object Storage for backups and Pulumi state |
| **DO Block Storage & CSI** | Dynamic volume provisioning for Kubernetes stateful workloads |
| **Cloud Firewalls** | Scoped network ingress/egress filtering |

---

## Prerequisites

1. **A DigitalOcean account**: [sign up](https://cloud.digitalocean.com/registrations/new)
2. **A DigitalOcean Personal Access Token**: Control Panel → API → Tokens/Keys (Read & Write). The deploy reads it as `DIGITALOCEAN_API_TOKEN`, from the project's `.env.local` or your shell (the shell wins), and asks for it on first run if neither has it.
3. **Spaces Access Key & Secret Key**: Control Panel → API → Spaces Access Keys. Used for the dedicated Pulumi state bucket and `wal-g` S3 database backups.
4. **A domain** you control, for the application URL and Let's Encrypt TLS certificates.
5. **Docker running locally**: images are built on your machine and pushed over SSH (`local` build mode).

Vibecarbon does not install DigitalOcean's Droplet Console agent, which keeps first boot about a minute faster per node. The in-browser Droplet Console is unavailable on new Droplets; SSH and DigitalOcean's Recovery Console still work.

---

## Deployment Modes

| Mode | What it provisions on DigitalOcean |
|------|------------------------------------|
| `compose` | Single Droplet running the full stack under Docker Compose |
| `k8s` | k3s cluster (master Droplet + worker Droplets + dedicated database Droplet) with DO CSI volumes |
| `k8s-ha` | Two k3s clusters in two regions (primary + pilot-light standby with a zeroed app tier), WireGuard replication transport, Postgres streaming replication, one-command failover |

> `k8s-ha` (pilot-light standby cluster) is fully supported: the standby is the same k8s stack provisioned in a second region (`-standby-region`), with failover as a DNS flip between the two clusters' master Droplets. A DigitalOcean cluster has no reserved IP: its domain points at the master Droplet's own address, as `compose` does (a resize keeps that address). A cluster made by an older version keeps its reserved IP assigned and serving until a deploy sees, at your domain's own nameservers, that DNS no longer answers with it (and, when vibecarbon manages your DNS, that no A record in the zone still has it), and only then releases it. A release counts only once DigitalOcean stops listing the address: one it still lists stays on record, and the next deploy or `vibecarbon destroy` tries again. `vibecarbon destroy` never releases an address that is assigned to a droplet, because by then the cluster's own droplets are gone and the address is likely someone else's. If you keep DNS by hand, that deploy prints the old and the new address so you can move your A records first. Anything those checks cannot see has to move first too: a record in another zone, or the origin of a proxy or CDN in front of your domain (Cloudflare's orange cloud, say). The dormant standby serves a self-signed certificate by design (single-issuer policy: only the primary-role cluster holds an active Let's Encrypt certificate); promotion re-points it automatically.

Server sizes can be selected interactively during deploy or pre-configured in `.vibecarbon/state.json`:
- Standard Droplets: `s-2vcpu-4gb` (minimum for compose/k3s nodes: the 4 GB floor is enforced by the size picker)
- Larger workloads: `s-4vcpu-8gb` for PostgreSQL / Database nodes

---

## Architecture & Storage Notes

### S3 & NetworkPolicy Egress (DO Spaces)
On DigitalOcean, same-region Spaces endpoints resolve internally to a VPC gateway IP address (e.g. `nyc3.digitaloceanspaces.com` → `10.10.15.254`). Vibecarbon's `DigitalOceanProvider` automatically injects the DO VPC CIDR into the cluster's Kubernetes NetworkPolicies (`s3-egress-vpc.yaml`), allowing continuous WAL-G backups to reach Spaces without breaching network isolation.

### The app's own storage key
Every deploy gives the environment's app a Spaces key of its own, minted through the DigitalOcean API with a `readwrite` grant on that environment's bucket only (never `fullaccess`). The Spaces keys you configured stay with the infrastructure: bucket setup, CORS, the Pulumi state and `wal-g` backups. `vibecarbon status` shows the result as `storage access: isolated`.

- **What the app can reach:** its own environment's bucket. Not the backups, not the Pulumi state, not another environment's uploads.
- **Lifecycle:** the key's id (never its secret) is recorded in `.vibecarbon/state.json`; the secret stays in `.env.local` on the machine that deployed. Git ignores both files. A deploy from another checkout that has the project's `.vibecarbon/` folder but not that `.env.local` mints a new key and revokes the old one once the deploy succeeds. A checkout without `.vibecarbon/` has no record of the old key: the deploy mints a new one and the old one keeps working until you delete it in the DigitalOcean console. So copy `.vibecarbon/` from the checkout you last deployed from before you deploy from another one. Every `vibecarbon destroy`, with or without `-purge`, revokes the key on record.
- **Token scopes:** a custom-scoped Personal Access Token needs the `spaces_key` create and delete scopes (plus read for the redeploy check). Without them the deploy stops before anything is provisioned; it never falls back to the account-wide key.

### StorageClass
For Kubernetes stateful workloads (`k8s`), PVCs target DigitalOcean's Block Storage CSI driver using the StorageClass `do-block-storage`.

---

## Deploying

```bash
# Interactive mode picker — select DigitalOcean as provider
vibecarbon deploy

# Scripted deployment
vibecarbon deploy prod -mode compose -region nyc3 -y
```

A deployment executes the following steps:
1. Provisions Droplets, Cloud Firewalls, and Private Networks via Pulumi
2. Configures S3 state buckets and continuous WAL-G backup buckets in Spaces
3. Creates DNS records and issues Let's Encrypt TLS certificates
4. Sends only your app's own image layers over SSH; servers pull the shared runtime base
5. Starts application services, applies database migrations, seeds admin user, and runs health probes

---

## Operations & Troubleshooting

| Task | Command |
|------|---------|
| Check health & replication | `vibecarbon status <env>` |
| Scale worker nodes | `vibecarbon scale <env>` |
| Database backup / restore | `vibecarbon backup <env>` / `vibecarbon restore <env>` |
| Failover HA standby (k8s-ha) | `vibecarbon failover <env>` |
| Manage operator IP allowlist | `vibecarbon access` |
| Teardown resources | `vibecarbon destroy <env>` |

### Certificates
Your certificate is issued once and then reused: it is saved to the environment's Spaces backup bucket, and a restore, a scale onto new Droplets, or a failover puts it back instead of ordering a new one. A deploy whose certificate is not trusted yet finishes with TLS pending and the server keeps retrying; the TLS row of `vibecarbon status <env>` shows the live state, and the command to run if the retries gave up. On a GitOps environment too, the certificate and its snapshot settings come from `vibecarbon deploy <env>`, never from GitHub. The full story is in [Certificates](./deploy-hetzner.md#certificates); it is the same on every provider.

For security details, firewall locking, and process isolation, refer to [docs/security.md](./security.md).
