# 2026-08-22: DigitalOcean compose user data is pure ASCII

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
