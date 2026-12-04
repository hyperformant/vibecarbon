# 2026-08-22: A DigitalOcean droplet joins its firewalls at create

Decided before the first public commit. `DigitalOceanProvider.createServer`
honors `config.firewalls`: DigitalOcean has no create-time firewall field, so
it adds the droplet to each firewall in a second call after the create, and
deletes the droplet if that call fails, never leaving it unfirewalled.

**Why:** the field used to be accepted and ignored, on the reasoning that
DigitalOcean firewalls attach by tag. That holds for the k8s program
(`Firewall({tags: [clusterTag]})`, which covers autoscaled workers), not for
the compose program, which scopes its firewall by `dropletIds`. Scale's
blue-green replacement droplet, made outside Pulumi, was covered by no
firewall at all. Honoring the field gives every provider one call site
(scale's `buildReplacementServerArgs`, the autoscaler's `createConfig`).

**Do not undo:** do not ignore `firewalls` on DigitalOcean because the k8s
firewall goes by tag.
