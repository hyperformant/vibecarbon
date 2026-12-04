# Vibecarbon Technical Documentation

Complete technical reference for developing with Vibecarbon.

---

## Tech Stack

### Core Stack (100% Self-hosted)

| Layer | Technologies | Description |
|-------|--------------|-------------|
| **Frontend** | React 19 + Vite + Shadcn UI | Ultra-fast development with modern styling |
| **Backend** | Hono 4 + Node.js | Lightweight API framework (~13KB) with full type safety |
| **Auth** | Better Auth (in the Hono app) | Email + password, magic links, Google/Microsoft OAuth, MFA; sessions are HttpOnly cookies |
| **Database** | PostgreSQL 17 (pg_cron, WAL-G) + Drizzle ORM | Your own Postgres; the API server queries it directly; Row Level Security on every table |
| **Storage** | Any S3-compatible bucket | Uploads go straight to the bucket through presigned URLs (Garage locally) |
| **Orchestration** | Docker Compose + Kubernetes | Container orchestration with auto-scaling |
| **Proxy** | Traefik | Reverse proxy with automatic HTTPS |
| **Tooling** | Biome + TypeScript | Fast linting/formatting with full type safety |

### Optional Components

| Layer | Technologies | Description |
|-------|--------------|-------------|
| **HA/Failover** | Postgres streaming replication | Manual failover, two regions. k8s-ha: pilot-light standby (2-node idle floor, cold app tier, IaC worker provisioning at failover, convergent role reconciliation via deploy). compose-ha: always-warm two-VPS standby, its own failover path |
| **Observability** | Prometheus + Grafana + Loki | Metrics, dashboards, and log aggregation (`vibecarbon add observability`) |
| **Cache** | Redis | Shared rate-limit counters across app replicas, plus a cache or queue you build on it (`vibecarbon add redis`) |

---

## Architecture

### Generated Project Structure

```
my-app/
├── src/
│   ├── client/                  # React 19 SPA (Vite)
│   │   ├── components/ui/       # 52+ Shadcn UI components
│   │   ├── components/auth/     # AuthProvider (session, sign-in, MFA)
│   │   ├── pages/               # Route pages (Home, Login, Dashboard)
│   │   ├── hooks/               # Custom React hooks
│   │   └── lib/                 # api.ts, auth-client.ts, utils.ts
│   ├── server/                  # Hono API (Node.js)
│   │   ├── auth/                # Better Auth instance, mounted at /api/auth
│   │   ├── db/                  # client.ts (withUserDb, adminDb), schema.ts, migrate.ts
│   │   ├── routes/              # API routes (health, v1/, api/)
│   │   └── lib/                 # env.ts, logger.ts, rate-limiter.ts, storage.ts
│   └── shared/                  # Shared TypeScript types
├── db/
│   └── migrations/              # Drizzle migrations with RLS, applied by the migrate step
├── k8s/                         # Kubernetes manifests with Kustomize overlays
├── volumes/                     # Docker volume mounts
│   ├── traefik/                 # Traefik routing and ForwardAuth middlewares
│   ├── s3/                      # Local S3 (Garage) config
│   └── db/                      # Database initialization and WAL archiving
├── docker-compose.yml           # Postgres, the app and Traefik
├── docker-compose.prod.yml      # Production overlay
├── Dockerfile                   # Production-optimized container
└── .github/workflows/           # CI/CD pipelines
```

### CLI Flow

`src/create.js` uses `@clack/prompts` for interactive CLI. It:
1. Parses CLI arguments (`-pm`, `-y`, `-admin-email`, etc.)
2. Prompts for admin email and password (required for dashboard access)
3. Generates secure secrets (`BETTER_AUTH_SECRET`, the database and replication passwords)
4. Copies template files from `carbon/` directory
5. Replaces placeholders (e.g., `{{PROJECT_NAME}}`, `{{ADMIN_EMAIL}}`)
6. Writes `ADMIN_EMAIL`/`ADMIN_PASSWORD` to `.env.local`; the app creates the super admin from them at startup
7. Installs dependencies and initializes git

### Host reporter

Every server runs a small reporter that says whether it needs a restart to finish its security updates. It is what `vibecarbon status`, the Super Admin notice and the daily email read. Nothing restarts because of it; `vibecarbon update` does the restarting.

- **Source:** one POSIX `sh` snippet, `carbon/cloud-init/k3s/_host-reporter.sh`. It installs `/usr/local/lib/vibecarbon/host-reporter.sh` and two systemd units: `vibecarbon-host-reporter.path`, which fires when `/var/run/reboot-required` or `/var/run/reboot-required.pkgs` changes, and `vibecarbon-host-reporter.service`, a oneshot that also runs at boot and retries on failure. The installer only runs as root, and installing it again is harmless. The CLI loads the snippet through `src/lib/host-reporter.js`.
- **State:** one JSON line, `{"v":1,"host":...,"rebootRequired":...,"since":...,"packages":[...]}`, with at most 20 packages. `src/lib/host-state.js` (CLI) and `carbon/src/server/lib/host-maintenance.ts` (app) parse it with the same strict rules and must stay in step.
- **Where it goes:** on k8s, the node's own annotation `vibecarbon.dev/host-state`, written with the kubelet's credential, which can annotate only its own Node. On compose, `/run/vibecarbon-host/state.json`, replaced atomically, in a directory the app container mounts read-only at `/host-status` (`carbon/docker-compose.prod.yml`). The app reads k8s nodes through the read-only `nodes` ClusterRole in `carbon/k8s/base/app/rbac.yaml`.
- **How it reaches a server:**
  - k8s: `prePullImages` (`src/lib/deploy/k8s/k3s.js`) installs it over the SSH session that already reaches the master, the database node and the workers on every deploy. The three worker cloud-init scripts (`worker-init.sh`, `do-worker-init.sh`, `linode-worker-init.sh`) carry it too, because that is the only path for nodes the autoscaler creates.
  - compose and compose-ha: `setupComposeBackupCron` (`src/lib/deploy/compose/index.js`) installs it on every compose deploy and scale.
  - Any server: `vibecarbon update` installs it on each server it reaches.
- **Why the master's cloud-init does not carry it:** Hetzner rejects user data over 32 KiB, and a unit test (`tests/unit/deploy/private-net-guard.test.ts`) trips every Hetzner render at 28 KiB so nobody hits that cap in the middle of a deploy. The master's user data is already close to that 28 KiB tripwire, so the master leaves the reporter out, and `tests/unit/deploy/host-reporter-census.test.ts` asserts the master carries none. The SSH sessions above reach the master anyway.
- **Existing clusters** show "not reporting yet" until the next `deploy` or `update` installs the reporter.

---

## Getting Started

### 1. Configure Environment

The bootstrap process creates a `.env.local` file with secure, randomly generated secrets. Add your OAuth credentials:

```bash
# .env.local

# Generated at create time
BETTER_AUTH_SECRET="..."
DB_HOST=localhost
DB_PASSWORD="..."

# Add your OAuth credentials
GOOGLE_ENABLED=true
GOOGLE_CLIENT_ID="your-client-id"
GOOGLE_CLIENT_SECRET="your-client-secret"

MICROSOFT_ENABLED=true
MICROSOFT_CLIENT_ID="your-client-id"
MICROSOFT_CLIENT_SECRET="your-client-secret"
MICROSOFT_TENANT_ID="your-tenant-id"
```

### 2. Start Development Environment

```bash
npm run dev:start
```

This single command:
1. Starts the Docker containers
2. Runs database migrations
3. Launches development servers

**Services started:**
- PostgreSQL 17 database (pg_cron, WAL-G)
- Traefik reverse proxy
- Local S3 (Garage) for uploads

**Development servers:**
- **API server**: http://localhost:3000
- **Vite dev server**: http://localhost:5173

> **Note:** If containers are already running, use `npm run dev` to just start the dev servers.

---

## Available Scripts

### Development
| Command | Description |
|---------|-------------|
| `npm run dev:start` | **Recommended** - Full cold start: Docker + migrations + dev servers |
| `npm run dev` | Start dev servers only (use when Docker is already running) |
| `npm run dev:server` | Start Hono API server only |
| `npm run dev:client` | Start Vite dev server only |
| `npm run build` | Build for production |
| `npm start` | Run production build |
| `npm run lint` | Check code with Biome |
| `npm run lint:fix` | Fix code issues |
| `npm run typecheck` | TypeScript type checking |

### Docker
| Command | Description |
|---------|-------------|
| `npm run docker:up` | Start all services in background |
| `npm run docker:down` | Stop all services |
| `npm run docker:logs` | View service logs |
| `npm run docker:reset` | Remove containers, volumes, and built images |

### Database
| Command | Description |
|---------|-------------|
| `npm run db:migrate` | Run migrations |
| `npm run db:reset` | Reset database (removes volumes, restarts Docker) |

---

## Code Examples

### Authentication (Server-side)

```typescript
// In any Hono route - user is set by middleware
app.get('/api/protected', (c) => {
  const user = c.get('user');

  if (!user) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  return c.json({ user });
});

// Query as the signed-in user: RLS scopes every statement to their rows
import { withUserDb } from '../db/client';
import { organizations } from '../db/schema';

app.get('/api/v1/organizations', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ error: 'Unauthorized' }, 401);

  const orgs = await withUserDb(user.id, (tx) => tx.select().from(organizations));
  return c.json({ organizations: orgs });
});
```

### Authentication (Client-side)

```typescript
import { useAuth } from './components/auth/AuthProvider';

function MyComponent() {
  const { user, isLoading, signIn, signOut } = useAuth();

  if (isLoading) return <div>Loading...</div>;

  if (!user) {
    return <button onClick={() => signIn.google()}>Sign in with Google</button>;
  }

  return <button onClick={() => signOut()}>Sign out</button>;
}
```

The session is an HttpOnly cookie Better Auth sets on the app's own origin. Page code never sees a token: calls through `apiJson` / `apiFetch` (`src/client/lib/api.ts`) ride the cookie.

### Database & Row Level Security

The browser never queries Postgres. It calls the Hono API (`/api/v1/...`), and the API server queries Postgres directly with Drizzle through `src/server/db/client.ts`, which exports two handles:

- **`withUserDb(userId, fn)`** opens a transaction, switches to the `app_user` role, and sets `app.user_id` for that transaction in one parameterized statement (`select set_config('role', 'app_user', true), set_config('app.user_id', $1, true)`). Every statement `fn` runs is filtered by RLS. `userId = null` is an anonymous request: `app.user_id()` reads `NULL`, so user-scoped policies match nothing. This is the default for anything done on behalf of a user.
- **`adminDb`** runs as the connection role (`DB_USER`, `app_service`), which bypasses RLS but is no superuser and owns nothing. It is reserved for the server acting for itself (webhooks, admin tools, background jobs); `tests/structural/db-access-census.test.ts` lists the files allowed to import it.

The migrate step (`src/server/db/migrate-cli.ts`: the compose `app-migrate` one-shot, the k8s `migrate` init container, `npm run db:migrate` locally) applies pending migrations from `db/migrations/` as the owner, `postgres` (drizzle-orm's migrator under a Postgres advisory lock, ledger in `drizzle.__drizzle_migrations`), then creates or updates `app_service` with `APP_DB_PASSWORD`. The server never migrates: at startup it waits until the ledger is current (every route but `/api/health` answers 503 until then), then checks that the connection role bypasses RLS and is a member of `app_user`, and in production that it is no superuser and owns no table, and exits if not, so `adminDb` can never silently become RLS-scoped or hold the owner's powers. The connection comes from discrete env vars (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`), never a URL, so passwords need no URL-encoding.

Policies target `app_user` and read the caller from `app.user_id()`:

```sql
-- The shape of what db/migrations/0001_baseline_schema.sql (generated by
-- drizzle-kit from src/server/db/schema.ts) creates

-- Organizations table
CREATE TABLE organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Enable RLS
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;

-- Policy: Users can only see orgs they belong to.
-- get_user_org_ids() is a SECURITY DEFINER helper that reads
-- memberships for (SELECT app.user_id()).
CREATE POLICY "Users can view their organizations"
  ON organizations FOR SELECT
  TO app_user
  USING (id IN (SELECT get_user_org_ids()));
```

### Querying with Drizzle

```typescript
import { adminDb, withUserDb } from '../db/client';
import { organizations } from '../db/schema';

// On behalf of a user: RLS returns only their organizations
const orgs = await withUserDb(user.id, (tx) => tx.select().from(organizations));

// As the server itself (webhook, admin tool, job): bypasses RLS, so check
// the caller's authorization yourself before passing in any user-supplied id
const allOrgs = await adminDb.select().from(organizations);
```

The client reads through TanStack Query and `apiJson('/api/v1/organizations')` from `src/client/lib/api.ts`. Drizzle binds every value as a query parameter; never build SQL text from input. The real-Postgres `db` test tier (`carbon/tests/db/`, `npm run test:db`) proves the policies against the engine that enforces them.

### File Storage

Uploads go from the browser straight to your S3 bucket. The API signs the request, so the file never passes through the app server:

1. The client asks `POST /api/v1/files/presign` for an upload URL (`presignUpload` in `src/server/lib/storage.ts` checks the user, the kind and the content type, and builds a per-user object key).
2. The browser `PUT`s the file to the presigned URL.
3. Reads go through the app (`/api/files/<key>`), which checks access and redirects to a short-lived presigned read URL.

Locally the bucket is Garage on `localhost`; deployed, it is the S3-compatible object storage of your provider.

---

## API Routes & Patterns

### Data and Auth Clients
- **Data (server only)**: `src/server/db/client.ts` - `withUserDb` (RLS as `app_user`, the default) and `adminDb` (bypasses RLS, census-listed files only)
- **Auth, client-side**: `src/client/lib/auth-client.ts` and `useAuth()` - sign-in, sign-up, MFA, sign-out; the session is a cookie, never a token in page JS
- **Auth, server-side**: `src/server/auth/` - the Better Auth instance (mounted at `/api/auth`) and its plugins: lockout, MFA assurance, impersonation, the super-admin bootstrap

### Route Conventions
| Route | Purpose |
|-------|---------|
| `/api/health` | Liveness probe (no DB check) |
| `/api/health/ready` | Readiness probe (checks DB connectivity) |
| `/api/v1/*` | Versioned API endpoints |
| `/api/v1/admin/stats` | Super admin stats |
| `/api/v1/admin/performance` | Service performance/health checks |
| `/api/_internal/*` | Internal routes (role verification) |

---

## Template Placeholders

When modifying template files in `carbon/`, these placeholders are replaced at generation time:

| Placeholder | Description |
|-------------|-------------|
| `{{PROJECT_NAME}}` | User's project name (machine slug) |
| `{{PROJECT_DISPLAY_NAME}}` | Human-facing name (titles, emails, legal copy) |
| `{{GITHUB_OWNER}}` | GitHub owner for GitOps and image names |
| `{{SITE_URL}}` | The app's public origin |
| `{{ADMIN_EMAIL}}` | Admin user email (entered during creation) |
| `{{ADMIN_PASSWORD}}` | Admin user password (entered during creation; never substituted into a checked-in file) |
| `{{DB_PASSWORD}}` | PostgreSQL password (never substituted into a checked-in file) |
| `{{REPL_PASSWORD}}` | Replication password for the HA modes (never substituted into a checked-in file) |

Secret placeholders go to `.env` (and to `.env.local` for local dev) and are patched in at deploy time. Deploy-time placeholders (`{{DOMAIN}}`, `{{DB_IMAGE}}`, `{{WALG_S3_PREFIX_BASE}}`, ...) stay in the scaffold until `vibecarbon deploy` fills them.

---

## Admin Dashboard Access

All admin dashboards are protected by a unified Single Sign-On (SSO) system using Traefik ForwardAuth middleware.

### How It Works

1. **Login via main app** - Sign in at `http://localhost:5173/login` with your admin email/password
2. **Session cookie set** - Better Auth sets an HttpOnly session cookie on the app's origin
3. **Open a dashboard** - The admin panel mints a short-lived, parent-domain `vc-admin-token` cookie (a dedicated ForwardAuth token, never the session) for super admins
4. **ForwardAuth validates** - Traefik forwards requests to `/api/_internal/verify-role?role=super_admin`, which accepts only that token
5. **Access granted** - If valid super admin session, request passes through

### Admin Dashboards

#### External Services

| Dashboard | Local URL | Production URL |
|-----------|-----------|----------------|
| Traefik Dashboard | http://traefik.localhost | https://traefik.yourdomain.com |
| Grafana | http://grafana.localhost | https://grafana.yourdomain.com |

#### Built-in Admin Pages

| Page | Path | Purpose |
|------|------|---------|
| Dashboard | `/admin/dashboard` | Service health overview |
| Users | `/admin/users` | User management and impersonation |
| Organizations | `/admin/organizations` | Organization management |
| Notifications | `/admin/notifications` | Create and manage notifications |
| Logs | `/admin/logs` | Docker log viewer |
| Infrastructure | `/admin/infrastructure` | Service topology and health |
| Theme | `/admin/theme` | Custom theme editor |
| Jobs | `/admin/jobs` | Background job monitoring and manual triggers |
| Contact | `/admin/contact` | Contact form submission management |
| Newsletter | `/admin/newsletter` | Subscriber management, compose, send, export |
| Settings | `/admin/settings` | Security (MFA), email, locked accounts |

### Creating Admin Users

The first admin user is created during project setup:

```bash
# Interactive mode
vibecarbon create
# You'll be prompted for admin email and password

# Non-interactive mode
vibecarbon create my-app -y \
  -admin-email admin@example.com \
  -admin-password yourpassword123
```

Additional super admin users can be added via:
1. Sign up through the app
2. Update their role in the database:
   ```sql
   -- over `vibecarbon shell`, or psql against the local dev db
   UPDATE "user" SET role = 'super_admin' WHERE email = 'newadmin@example.com';
   ```

### Unauthenticated Access

When accessing an admin dashboard without a valid session:
- **Browser requests** → Redirected to `/login?returnTo=<original-url>`
- **API requests** → Returns `401 Unauthorized`

---

## Security

### Application Security
- **Rate limiting** - 100 req/min per IP by default
- **Security headers** - CSP, HSTS, X-Frame-Options, X-Content-Type-Options
- **Request limits** - 10MB max body size, 30s timeout
- **CORS** - Configured for SPA origin with credentials

### Database Security
- **Row Level Security** - Policies enforced at database level; user requests run as `app_user` with `app.user_id` set per transaction
- **Role separation** - `app_user` (user requests, RLS enforced), `app_service` (the API server's connection role, bypasses RLS, used by `adminDb`, owns nothing), `postgres` (owner; migrations and pg_cron only)
- **No public database port** - Postgres listens on the private network only; operators reach it through `vibecarbon shell` (SSH)

### Database Roles

| Role | Used By | Purpose |
|------|---------|---------|
| `postgres` | Migrations (the migrate step), pg_cron | Owner of every table and SECURITY DEFINER function; the app never holds its password |
| `app_service` | API server (`adminDb`) | The app's connection role: LOGIN, BYPASSRLS, member of `app_user`; no superuser, owns nothing, EXECUTE only on the server-only functions it calls |
| `app_user` | API server (`withUserDb`) | NOLOGIN; every user request switches to it, RLS enforced |

### Authentication Security
- **Better Auth, in-process** - Sign-in runs inside the app against your own database; no separate auth service
- **HttpOnly session cookies** - Signed with `BETTER_AUTH_SECRET`; page JS never holds a session or refresh token
- **OAuth providers** - Google, Microsoft with PKCE flow
- **Account lockout and MFA** - Failed-login lockout, TOTP with backup codes, step-up for sensitive actions

### Infrastructure Security
- **One public origin** - Traefik routes every public path to the app; nothing else is reachable from the internet
- **Traefik ForwardAuth** - Admin dashboards protected by a super-admin SSO token
- **Non-root containers** - All services run unprivileged
- **Automatic HTTPS** - Traefik handles TLS certificates
- **Operator Access Lock** - SSH (port 22) and Kubernetes API (port 6443) firewall-locked to authenticated CIDRs

### Operator Access & Firewall Management (`vibecarbon access`)

Interactive operations (`deploy`, `shell`, `diagnose`, `scale`, `failover`, `backup`, `restore`) automatically detect the operator's public IPv4 address and append it to `.vibecarbon/state.json` (`operatorCidrs`), patching the live cloud firewall via the provider API.

#### CIDR Allowlist Management

```bash
# List current operator CIDRs
vibecarbon access

# Manually add an IP or CIDR range (e.g. office IP)
vibecarbon access add 1.2.3.4/32

# Remove a CIDR range from the firewall
vibecarbon access remove 1.2.3.4/32

# Prune inactive CIDRs older than 90 days
vibecarbon access prune
```

#### CI / Ephemeral Runners (`ALLOWED_SSH_IPS`)
In non-interactive CI environments (`-y`), public IP auto-detection is suppressed to prevent polluting the persistent allowlist with ephemeral runner IPs. Set `ALLOWED_SSH_IPS` to pass runner CIDRs dynamically:

```bash
export ALLOWED_SSH_IPS="1.2.3.4/32,5.6.7.8/32"
vibecarbon deploy prod -y
```

### RSC Vulnerability
- **No RSC** - CVE-2025-55182 not applicable (no Flight protocol)
- SPA architecture eliminates entire attack surface

---

## Service Ports Reference

| Service | Port | Access | Purpose |
|---------|------|--------|---------|
| Traefik | 80 | Direct | Reverse proxy (routes to the app and admin tools) |
| App | 3000 | Direct or via Traefik | Your Hono API server |
| Vite | 5173 | Direct | Frontend dev server |
| Traefik Dashboard | - | via Traefik (`traefik.localhost`) | Proxy dashboard |
| PostgreSQL | 5432 | localhost only (dev), private network (deployed) | Database |
| Local S3 (Garage) | 8333 | localhost only (dev) | Upload bucket |

`vibecarbon up` shifts every dev port by `DEV_PORT_OFFSET` when you run more than one project at once.

---

## Resource Requirements

| Component | CPU (max) | RAM (max) |
|-----------|-----------|-----------|
| PostgreSQL | not capped | not capped |
| App (Hono + Better Auth) | not capped | not capped |
| Traefik | not capped | 512 MB |
| App Docker socket proxy | 0.25 | 128 MB |
| Observability Stack (optional) | ~1.0 | ~1.5 GB |

The caps are the `deploy.resources.limits` in `docker-compose.prod.yml`. The database and the app have none, so they share the server. Traefik has no CPU cap because one noisy client would otherwise hang all HTTPS. Its 512 MB is room for a connection flood: it peaks around 56 MB in normal use, and a limit reserves nothing.

### VPS Recommendations

| Scenario | Hetzner Server | Specs |
|----------|----------------|-------|
| Dev, QA | CPX12, CPX11 | 1-2 vCPU, 2 GB RAM |
| Dev, QA with observability | CPX22, CX23, CPX21 | 2 vCPU, 4 GB RAM |
| Prod (Single VPS) | CX33, CPX32 | 4 vCPU, 8 GB RAM |
| Prod HA (2x Standby) | CX33, CPX32 (x2) | 8 vCPU, 16 GB RAM |

*For current monthly costs, see [Hetzner Cloud pricing](https://www.hetzner.com/cloud/). Exact server types are picked per region at deploy time based on availability.*

**x86-64 (amd64) only.** Vibecarbon builds and publishes every image for
`linux/amd64` and provisions only x86 server types. Hetzner's ARM line (`CAX*`)
is not supported and is rejected by `deploy`, `scale`, and `failover`. See
[deploy-hetzner.md](./deploy-hetzner.md#x86-64-only) for the rationale and the
migration path for an environment that predates this.

---

## Deployment

### Deployment Options

The deploy mode sets how many servers an environment runs: one, a primary and a
standby, a cluster, or a cluster plus its standby region. Check your provider's
current pricing for the server types you select at deploy time.

| Option | Goal | Description |
|--------|------|-------------|
| Single VPS | Launch | Docker Compose on a single VPS |
| Single K8s | Supercharge | Single-region k3s cluster |
| Multi-Region K8s HA | Fortify | k3s primary + standby clusters with PG streaming replication + one-command failover |

Compose HA (`compose-ha`, a primary and a standby without Kubernetes) is not offered to new environments since 2026-11-25: the picker, help and user docs leave it out (`OFFERED_TIERS` in `src/lib/deploy/tier-registry.js`). It still works on every provider: `-mode compose-ha` deploys one, and an existing compose-ha environment keeps deploying, scaling, failing over and restoring.

Mode support by provider (same facts as the README architecture diagram):

| Deploy mode | Hetzner | DigitalOcean | Linode | Vultr | Scaleway |
|---|:---:|:---:|:---:|:---:|:---:|
| `compose` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `compose-ha` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `k8s` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `k8s-ha` | ✅ | ✅ | ✅ | ✅ | ✅ |

Every cell runs the same CLI, the same lifecycle commands, and the same e2e gate. The table is each provider class's `SUPPORTED_TIERS`, and today every provider lists all four. A mode a provider does not list would fail at deploy-mode selection with an explicit capability-gate error (`assertTierSupported()` in `src/lib/providers/index.js`).

All deployments include:
- Automatic HTTPS via Traefik
- Docker secrets management
- Health monitoring

Kubernetes deployments additionally include:
- CPU-based pod autoscaling via Kubernetes HPA (2-10 replicas)
- Worker scaling via `vibecarbon scale`

### Deployment Guides

| Provider | Modes | Guide |
|----------|-------|-------|
| Hetzner Cloud | `compose`, `compose-ha`, `k8s`, `k8s-ha` | [deploy-hetzner.md](./deploy-hetzner.md) |
| DigitalOcean | `compose`, `compose-ha`, `k8s`, `k8s-ha` | [deploy-digitalocean.md](./deploy-digitalocean.md) |
| Linode | `compose`, `compose-ha`, `k8s`, `k8s-ha` | No written guide yet |
| Vultr | `compose`, `compose-ha`, `k8s`, `k8s-ha` | No written guide yet |
| Scaleway | `compose`, `compose-ha`, `k8s`, `k8s-ha` | No written guide yet |

You do not need a written guide to deploy on any of the five. `vibecarbon configure` (Providers) and `vibecarbon deploy` both walk you through creating the API token and the object storage keys for the provider you pick, and the `.env.local.example` in your project lists every credential and its format.

### Integration Guides

| Option | Description | Guide |
|--------|-------------|-------|
| Observability | Prometheus, Grafana, Loki | [observability.md](./integrations/observability.md) |

---

## High Availability & Replication

Both `k8s-ha` and `compose-ha` run two regions with Postgres streaming
replication and manual, one-command failover, but their standby
architectures are not the same:

- **`k8s-ha`** uses a cost-optimized **pilot-light standby** (described in
  full below) with a 2-node idle floor, a cold (`replicas: 0`) app tier, and
  failover that provisions app-tier capacity via the IaC layer before
  promoting.
- **`compose-ha`** keeps its existing **always-warm standby**: two always-on
  VPSs, both running the full stack, with continuous streaming replication.
  Its failover path (`failoverComposeHA`) promotes the standby database, moves
  the wal-g write-guard (see below), and repoints DNS. There is no idle floor,
  no worker provisioning, and no `-server-type` step, because nothing on the
  standby is cold.

The rest of this section (Pilot-Light Standby Architecture, Guarantees,
Observability & Operations, Error Handling) describes **k8s-ha**
specifically.

### Pilot-Light Standby Architecture (k8s-ha)

The standby cluster is deployed as a cost-optimized, non-serving replica designed to minimize idle cost while remaining ready for rapid failover:

**Idle State:**
- **2 nodes only:** master (control plane, ingress, cert-manager, replication gateway, in-cluster registry) + dedicated database node (the streaming replica database)
- Same server types as the primary's master and database nodes: cost savings come from eliminating workers and the warm app tier, not from downsizing
- **Cold app tier, declaratively:** All app-tier workloads (the app Deployment and cluster-autoscaler) are set to `replicas: 0`; the only active workloads are the db StatefulSet and replication gateway
- **Reseeded on every deploy:** The deploy's replication step reseeds the standby database from the primary with a staged `pg_basebackup`, swaps it in, and verifies it is streaming. It runs once, serially, after both clusters are up; there is no separate first-boot seed

**Deploy as role reconciler:**
Re-running `vibecarbon deploy` after any failover converges each cluster to its current role:
- The new primary keeps warm app tier and workers
- The recovered ex-primary is converged back to pilot-light (app tier zeroed, workers removed via the IaC layer)

### Guarantees (k8s-ha)

| Scenario | RPO | RTO | Notes |
|---|---|---|---|
| **Planned switchover** | **Zero**: quiesce-before-promote, enforced by a pre-promotion WAL catch-up gate and evidenced per run by the e2e continuity check | Outage-side ≈ **1m 2s** measured¹ + DNS propagation (≤ 60s record TTL); full operation **3m 25s** measured¹ | Provisioning happens before the outage window opens |
| **Unplanned failover** | Replication lag at failure: seconds when healthy, visible live in `vibecarbon status` | Command-side ≈ **3m 25s** measured¹ (provisioning inside the outage) + failure-detection time + DNS propagation | Clean abort + convergent retry on provisioning failure |
| **Idle** | - | - | Standby ≈ 2 small nodes; no warm app tier; no crash-loop fragility |

¹ Single datapoint from the first CI record run (2026-07-18); breakdown and
provenance in the measured-figures block below. These are measured figures,
**not guaranteed Service Level Objectives**. Your times vary with region
capacity, image sizes, and DNS caching.

**Publication gate (house rule):** HA claims stay pinned to the **latest
green e2e matrix**. The measured-figures block is refreshed only from a green
`k8s-ha` run whose `failover` and `verify-failover` steps and
`replication_failover_continuity` check all passed. The renderer
(`pnpm test:e2e:rto-rpo`) refuses anything less, and flags single-scenario
runs so the publisher confirms the latest full matrix before shipping the
claim.

#### Measured figures

<!-- BEGIN:rto-rpo-figures -->
<!-- Auto-generated by `pnpm test:e2e:rto-rpo`. Do not edit by hand. -->
<!-- rto-rpo-provenance: mode=k8s-ha;run=05b98e2;date=2026-07-18;regions=ash→hil;gh-run=29629518169 -->

| Measurement | Measured | Maps to |
| :--- | :---: | :--- |
| `failover` command wall-clock (incl. 0→N worker provisioning) | **3m 25s** | Unplanned-failover RTO, command side; planned-switchover operation time |
| - worker provisioning (IaC, 0→N) | 2m 23s | Before the outage window opens in planned mode; inside it when unplanned |
| - standby database promotion | 8.1s | The point of no return |
| - remainder (quiesce, WAL catch-up gate, wal-g write-guard move, app-tier scale-up, readiness gate, DNS flip) | 54.0s | Not individually instrumented yet (see docs/rto-rpo.md) |
| Planned outage-side upper bound (wall-clock minus provisioning) | **1m 2s** | Planned-switchover RTO before DNS propagation (≤ 60s record TTL) |
| `verify-failover` (DNS propagation gate + full check battery) | 7m 14s | Independent serving + continuity evidence, not part of the outage |
| RPO evidence: `replication_failover_continuity` | **pass** | Pre-failover write survived onto the promoted primary → planned RPO = 0 |

_Provenance: `k8s-ha` scenario, regions ash→hil, e2e run `05b98e2` on 2026-07-18 (GitHub Actions run 29629518169); green single-scenario run: confirm the latest full matrix is still green before publishing HA claims. Methodology: [docs/rto-rpo.md](./rto-rpo.md)._
<!-- END:rto-rpo-figures -->

**Refreshing after the next green record run:** grab that run's `e2e.db`
(the CI artifact, or the local `tests/results/e2e.db`) and run

```bash
pnpm test:e2e:rto-rpo -- --run latest --db <path-to-e2e.db> \
  --regions "<primary→standby>" --gh-run <actions-run-id> --write
```

which re-renders the block above in place. The full metric mapping (which
`steps` / `perf_substep` / `verifications` rows back each figure, with the
equivalent raw SQL) lives in [docs/rto-rpo.md](./rto-rpo.md).

### Observability & Operations (k8s-ha)

**Replication lag visibility:**
`vibecarbon status <env>` includes a replication-lag line for HA environments, showing the primary's `pg_stat_replication` data and the standby's last-replay LSN. This lets you monitor the unplanned RPO risk.

**Failover command:**
```bash
vibecarbon failover <env>
```

Follows the ordering principle **secure capacity first, cross the point of
no return last**: provisions workers via the IaC layer first (0 → N,
capacity secured before anything irreversible happens), then, in planned
mode, quiesces the old primary, reseeds and promotes the standby database,
moves the wal-g write-guard, scales up the app tier, and repoints DNS.
(Unplanned mode skips the quiesce step; the primary is already unreachable.)
The command:
- Is fully convergent: rerunning it resumes instead of duplicating
- Accepts `-server-type <id>` to retry provisioning on different hardware during capacity events
- Fails gracefully: provisioning failures abort cleanly with the primary untouched (convergent re-run is safe)

**One archive folder per database lineage.** The environment's backup prefix (`WALG_S3_PREFIX_BASE`, `backups/<project>/<env>/walg`) holds one folder per database, named by its system identifier. Every wal-g caller in the db container sources `walg-env.sh` (`carbon/volumes/db/walg-env.sh`, copied into the `vibecarbon-wal-archive` ConfigMap on k8s), which exports `WALG_S3_PREFIX=<base>/<system identifier>`, or `<base>/$RESTORE_LINEAGE` during a restore's fetch. A destroyed and redeployed environment is a new database, so it archives beside the old one and never takes over its newest base; `WALG_PREVENT_WAL_OVERWRITE=true` refuses a segment name already archived with other bytes. Each deploy records the database's system identifier as `backup.lineage` in `.vibecarbon/state.json` (a changed one moves the old value to `backup.priorLineages`), and the record survives a destroy. `vibecarbon restore` reads one lineage: `-lineage <id>`, or the recorded one when it covers the restore point and no other lineage holds a newer base. A `-source base_...` name that only one lineage holds picks that lineage, since you named the backup. Otherwise it refuses and lists each lineage with its newest base.

**The wal-g write-guard moves with the role (both HA modes).** The wal-g role
is the backup write-guard: `standby` makes WAL archiving and base backups no-op
so only one node ever writes the environment's archive. It is a one-word file
outside PGDATA, `/var/lib/vibecarbon/role/walg-role` in the db container, read
on every run by every wal-g caller through one parser (`WALG_ROLE_PARSE_SH` in
`src/lib/deploy/walg-role.js`, carried verbatim by `walg-env.sh`). A missing or
unreadable file never archives and never drops a segment: archiving exits 1 and
postgres keeps the segment. On compose the file lives in the host directory
`/opt/<project>/.vibecarbon-role`, bound read-only into the db container. On k8s
it lives on the db volume (a `vibecarbon-role` subPath beside `postgres-data`),
and the CLI also keeps a durable intent in the `vibecarbon-db-role` ConfigMap,
which `db-guard.sh` applies on every container start, so a db the CLI could not
reach comes back with the right role. Nothing about the role is in `.env` or the
StatefulSet env any more. Failover therefore moves it with one write and no
restart: `primary` onto the promoted node before `pg_promote` (while it is still
in recovery, where the write is inert; if the write fails the failover stops
before promotion) and, best-effort, `standby` onto the demoted one. The failover
then re-runs the deploy-time backup audit against the promoted node in
`requirePrimary` mode, where a role still reading `standby` is a failure rather
than the legitimate skip it is at deploy time. If that cannot be proven, the
failover still completes (promotion, DNS and the persisted role swap all stand:
an aborted post-promotion failover would be worse) but the command exits
non-zero with the remediation, so dead backups are
never reported as a clean success.

A k8s deploy writes the role file with a `kubectl exec`, and skips that exec when
the ConfigMap already proves the role: `VC_WALG_ROLE_LIVE` records a deploy's
write that read back, every intent apply clears it, and a restart cannot falsify
it because `db-guard.sh` writes the intent to the file before postgres starts.
Failover always writes. A mounted ConfigMap would need no exec at all, but the
kubelet can take a minute or two to project a change, too slow for a failover.

An exec can hang on a healthy db, so a k8s deploy avoids the ones it does not
need and bounds the rest. A standby skips the backup audit, which would only
read that same role file. A warm deploy that skipped the manifest apply reads
the db pod's `Ready` condition from the API. Every other `kubectl` call that
reaches a pod names its own per-attempt bound, enforced by
`tests/unit/deploy/pod-exec-bound-census.test.ts`.

**Fail-back semantics:**
- **After a completed failover**, running `vibecarbon failover <env>` again performs a **planned switchover in the reverse direction** (the new primary becomes the standby, and the ex-standby becomes primary)
- **After an unplanned failover**, the normal recovery path is running `vibecarbon deploy <env>`, which converges the recovered ex-primary back to a pilot-light standby (cold app tier, workers removed) and re-establishes streaming replication

### Error Handling (k8s-ha)

- **Reseed failure at deploy** (primary unreachable over the tunnel, bad credentials): the replication step fails and the deploy fails loud, unless `-allow-degraded` is set, which finishes with a warm standby. The staged copy is swapped in only once it is complete, so retry `vibecarbon deploy`: no partial states to clean.
- **Provisioning failure at failover:** The provisioning step attempts to converge workers to 0 on abort; if that also fails, the exact resource state is reported. The primary is untouched. Re-run `vibecarbon failover` (optionally with a different `-server-type`) to retry.
- **Promotion failure:** The existing abort-before-anything-moves check stands. If promotion is not confirmed, the failover stops before any other resource moves.
- Every failure path reports what state the world is in and what the operator's next command should be.

#### Deploy after `failover -abort`

`vibecarbon failover <env> -abort` keeps the OLD primary. The failover it
calls off may already have promoted the standby, so the standby can be running
a newer timeline of the same database. A cold deploy refuses such a standby as
"promoted outside vibecarbon", because reseeding it would overwrite writes the
primary never saw. The abort resolves that for its own standby:

- Before it stops the standby, the abort reads the standby's lineage (recovery
  state, system identifier, timeline). If the standby is out of recovery, the
  abort records that exact copy as discardable in `.vibecarbon/state.json`
  (`ha.discardableStandby`: address, system identifier, timeline). The
  operator chose the old primary, so that copy's writes are given up,
  including any writes it takes after the abort.
- The next `vibecarbon deploy <env>` reseeds over that copy, and only that
  copy: the same address, system identifier and timeline. A promotion the
  abort did not record (another timeline, another identifier, another
  standby) still refuses. Both tiers apply the same check (k8s-ha in
  `setupReplication`, compose-ha before `configureStandbyReplication`).
- The record is cleared once the reseed replaced the standby's data
  directory, once a deploy verifies the standby streaming from the primary
  (with or without a reseed), and by any failover's role swap: it never
  outlives a role change. A reseed that failed keeps it for the rerun.
- A standby still in recovery at abort time never promoted and gets no record.
  If the abort could not read the standby at all, it records nothing and
  warns: if that standby had promoted, the next deploy refuses it. Then decide
  by hand which copy to keep. To give up the standby's copy, back it up if in
  doubt, then rebuild the standby's db as in the next sections (k8s-ha or
  compose-ha), and deploy.

#### Rebuilding a k8s-ha standby whose db cannot start

The cold reseed works inside the RUNNING standby db pod: it stages a copy of
the primary next to the standby's data, then restarts postgres in the same
pod. A standby whose postgres cannot start at all (a crash loop, a damaged
data directory) has no running pod to stage into, so the deploy refuses (the
db rollout wait, the self-heal wait or the reseed guard) and names this
procedure. A CLI command for it is a tracked follow-up.

Run it on the **standby** cluster only (`vibecarbon status <env>` names which
cluster is the standby). Its volume holds only a replica of the primary;
never do this on the primary.

```bash
ssh root@<standby master ip>
kubectl scale statefulset/db --replicas=0 -n vibecarbon
kubectl wait --for=delete pod/db-0 --timeout=600s -n vibecarbon
kubectl delete pvc data-db-0 -n vibecarbon
kubectl scale statefulset/db --replicas=1 -n vibecarbon
exit
vibecarbon deploy <env>
```

Why each step, checked against the code:

- The StatefulSet (`carbon/k8s/base/db/statefulset.yaml`, `replicas: 1`) is
  applied by the CLI only, never by Flux, so nothing scales it back behind
  you. Scaling to 0 first releases the claim; deleting `data-db-0` under a
  running pod would leave it Terminating.
- Scaling back to 1 makes the StatefulSet create a fresh `data-db-0` from its
  volumeClaimTemplate. The pod's `db-guard.sh` applies the `standby` role
  intent to the new volume's empty role directory, and the image entrypoint
  runs `initdb`: a new database with its own system identifier. This is the
  state of a brand-new standby cluster.
- Scale back up yourself rather than leaving it to the deploy: a deploy whose
  manifests did not change skips the apply and goes straight to waiting for
  postgres in `db-0`, which would not exist at 0 replicas.
- `vibecarbon deploy <env>` then takes the cold path a new standby takes: the
  standby is not streaming, the reseed guard finds the wrapper and the
  `standby` intent, the lineage check reads another system identifier (a
  fresh initdb, never refused), and the in-place reseed seeds it from the
  primary and verifies streaming. The volume is attached once, at creation.

#### Rebuilding a compose-ha standby whose db cannot start

The compose-ha cold reseed stages inside the running standby db container,
and before that it reads the standby's lineage (after one 60 s wait for the
db to accept connections). A standby whose postgres cannot start fails that
read, so the deploy refuses and names this procedure.

Run it on the **standby** server only (`vibecarbon status <env>` names it).
Its volume holds only a replica of the primary; never do this on the primary.

```bash
ssh root@<standby ip>
docker rm -f <project>-db
docker volume rm <project>_db_data
exit
vibecarbon deploy <env>
```

Why each step, checked against the code and the compose files:

- `<project>-db` is the db service's `container_name`
  (`carbon/docker-compose.yml`). `docker rm -f` stops and removes it whatever
  state its crash loop left it in, which releases the volume.
- The volume is the `db_data` named volume of the compose project. The
  project is the `/opt/<project>` directory, so docker names it
  `<project>_db_data` (`docker volume ls --filter label=com.docker.compose.volume=db_data`
  shows it). The wal-g role file is not on it: it lives in the host
  directory `/opt/<project>/.vibecarbon-role`, which the deploy rewrites.
- The deploy's database-ledger preflight then reads "no db container and no
  db volume", which is a first deploy on that server: nothing to refuse.
- The deploy starts db on the standby (its replication overlay step runs
  `docker compose ... up -d --no-build db` on every deploy), which creates a
  fresh `<project>_db_data`, and the image entrypoint runs `initdb`: a new
  database with its own system identifier, the state of a brand-new standby
  server.
- The cold reseed then finds the standby not streaming, and the lineage
  check reads another system identifier (a fresh initdb, never refused).
  `configureStandbyReplication` stages a copy of the primary into the
  running container and swaps it in, and the deploy verifies streaming.
- Run the deploy right after: anything that runs `docker compose up` on the
  server before it would also create a fresh empty volume, which the deploy
  treats the same way.

---

## External Resources

- [PostgreSQL Documentation](https://www.postgresql.org/docs/17/)
- [Better Auth Documentation](https://www.better-auth.com/docs)
- [Drizzle ORM Documentation](https://orm.drizzle.team/docs/overview)
- [Traefik Documentation](https://doc.traefik.io/traefik/)
- [Hono Documentation](https://hono.dev)
- [Vite Documentation](https://vitejs.dev)
- [React Documentation](https://react.dev)
- [TanStack Query](https://tanstack.com/query)
