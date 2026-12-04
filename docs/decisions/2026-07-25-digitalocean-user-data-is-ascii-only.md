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

## Also recorded as "2026-08-22: DigitalOcean compose user data is pure ASCII"

`loadDoComposeUserData()` transliterates its output to ASCII
(`ASCII_TRANSLITERATION_MAP`).

**Why:** a d1 e2e run. A live droplet received user data whose em dashes were
double-encoded (`E2 80 94` arriving as `C3 A2 C2 80 C2 94`), which decodes to
U+0080, a C1 control character YAML forbids everywhere, comments included.
DigitalOcean's cloud-init (PyYAML) rejected the whole `#cloud-config` part
with SCHEMA_ERROR, dropping the Docker install and the ready marker, and the
deploy timed out at `cloudInitReady`. The double-encoding could not be
reproduced inside this repo (b257af8): the file read, the splice and the
builder all produce clean UTF-8. The mangling happens downstream (the
vendored @pulumi/digitalocean bridge or DigitalOcean's ingestion), so ASCII
output is correct whichever layer is responsible.

**Do not undo:** do not let non-ASCII bytes back into this user data. js-yaml
tolerates C1 characters, so a structural YAML test alone cannot catch it.

**Guard:** `tests/unit/iac/digitalocean-compose.test.ts` (the YAML-legality pin).
