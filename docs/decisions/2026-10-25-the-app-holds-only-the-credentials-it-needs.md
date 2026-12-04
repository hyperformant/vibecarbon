# 2026-10-25: The app holds only the credentials it needs (#234)

The app container gets one allowlisted environment file instead of the
server's whole `.env`. On k8s the Secret is split into app and infrastructure
secrets.

**Why:** the app held the cloud API token and the add-ons' database passwords.

**Known limit, stated on purpose:** where the provider cannot scope an
object-storage key (Hetzner by default, Scaleway, Vultr), a compromised app can
still read and delete uploads, backups and state. See
`docs/research/2026-10-object-storage-key-scoping.md`.

**Do not undo:** a key the app reads must be in `APP_RUNTIME_KEYS`. The app
process never holds the database owner password or runs migrations.
