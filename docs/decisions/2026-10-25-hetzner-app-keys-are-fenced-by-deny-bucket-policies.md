# 2026-10-25: Hetzner app keys are fenced by Deny bucket policies (#234)

Hetzner keys can only be made in the console, and every key reaches every
bucket in the project. When the operator pastes an environment's app key, the
deploy puts a policy on every bucket vibecarbon manages for the project (the
state bucket, every backups bucket that holds backups, each environment's app
bucket, and the app bucket a destroyed environment kept) that denies every
other environment's pasted key (`src/lib/deploy/hetzner-app-key-fence.js`). A
replaced key, or the key of a destroyed environment, is retired
(`retiredAppKeys`) and denied everywhere until the operator runs `vibecarbon
configure storage -forget <id>`: the CLI cannot revoke a Hetzner key.

**Why:** each key is its own principal,
`arn:aws:iam:::user/<ownerId>:<accessKeyId>`, and a Deny on it is enforced
(real-account spike, 2026-10-20, in
`docs/research/2026-10-object-storage-key-scoping.md`). A policy cannot stop
the app key from listing bucket names, creating buckets, using a bucket made
outside vibecarbon, or deleting an empty fenced bucket.

**Do not undo:** a NoSuchBucket is never taken at its word: a Hetzner store
asked about a bucket of another region answers NoSuchBucket, so the bucket is
looked for in every region and fenced where it is (since #421, a project can
have buckets in two regions). A policy reaches Hetzner's gateways over 30 to
60 s, so each fence is written once and verified by a run of denied probes
inside a fixed budget; it is never a retry of the write, and an exhausted
budget fails the deploy naming the bucket.

**Guard:** `tests/unit/deploy/hetzner-app-key-fence.test.ts`,
`tests/unit/deploy/fence-bucket-record.test.ts`.
