# 2026-07-25: DigitalOcean user data is ASCII-only

The DigitalOcean programs hand a droplet only ASCII user data. Known
typography in the shared cloud-init template is transliterated (the map in
`src/lib/providers/cloud-init-ascii.js`, shared with Scaleway), and any other
non-ASCII character becomes `?`. Hetzner's user data is sent unchanged.

**Why:** a rendered em dash (UTF-8 `E2 80 94`) arrived on a droplet as
`C3 A2 C2 80 C2 94`: decoded as Latin-1 and encoded to UTF-8 a second time.
The result holds U+0080, a C1 control character YAML forbids even in
comments, so DigitalOcean's cloud-init rejected the whole `#cloud-config`
part with SCHEMA_ERROR and silently skipped the Docker install and the ready
marker. A byte-fidelity pin (b257af8) proved our read, splice and
`userData` input emit clean single-encoded UTF-8, so the mangling happens
downstream (the Pulumi bridge or DigitalOcean's ingestion), out of our reach.

**Do not undo:** do not send DigitalOcean user data a non-ASCII byte.

**Guard:** `tests/unit/providers/digitalocean.test.ts` and
`tests/unit/providers/digitalocean-k8s-user-data.test.ts` check every
rendered character is ASCII.
