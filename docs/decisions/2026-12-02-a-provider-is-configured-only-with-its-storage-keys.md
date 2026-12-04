# 2026-12-02: A provider is configured only with its storage keys (#690)

`vibecarbon configure` counted Hetzner, Linode and Vultr as configured with
the API token alone, and called their storage keys "needed for backups &
uploads". Every deploy keeps its Pulumi state in the provider's object
storage, and since #683 every command syncs the project's state there, so a
token alone got no further than `create`. Every provider is now configured
only with its token, its companions and its storage keys, as DigitalOcean
already was, and the storage prompt says the keys hold the project's state.

**Do not undo:** do not count a provider as configured on its token alone
while state lives in its object storage.

**Guard:** `tests/unit/configure/providers-menu.test.ts`.
