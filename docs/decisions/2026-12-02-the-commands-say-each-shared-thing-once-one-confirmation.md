# 2026-12-02: The commands say each shared thing once: one confirmation, the registry's tier predicates, one apex record write (#678)

Three things the commands each wrote out by hand now have one definition. `confirmOrExit` in `src/lib/cli/exit-guard.js` is the yes/no question of `backup`, `restore`, `failover` (all three forms) and the compose `scale`. The CLI and the e2e harness ask `isHATier`, `isComposeTier` and `isK8sTier` from `src/lib/deploy/tier-registry.js` instead of comparing mode strings, in 42 places. `writeApexRecord` in `src/lib/deploy/dns-result.js` is the gated apex record write that compose and single-cluster k8s both make. No behavior changed: the exit codes, the printed lines, the step names on disk (`compose-dns-update`, `k8s-dns-update`) and the perf markers are the same.

**Why:** a similarity survey found twelve copies of the confirmation block, 45 hand-written tier tests and two copies of the record write. Each tier test was proven equal to the registry's on every tier id, the hidden compose-ha included, before it was replaced, so a tier that is added or renamed now changes one file.

**Do not undo:** do not write a new `mode === 'k8s' || mode === 'k8s-ha'` or `mode.startsWith('compose')`: the census fails on one it does not list. Six confirmations keep their own block because each names its own default answer (`reset`, `access`, `update`, `destroy` twice and the deploy's "Proceed?"). `src/lib/walg/post-promote-backup.js` keeps its comparison: it checks an argument, and `isHATier` would let a value that is no tier id through.

**Guard:** `tests/unit/lib/cli/confirm-prompt-exits.test.ts`, `tests/unit/lib/deploy/tier-predicate-census.test.ts`, `tests/unit/deploy/apex-record-write.test.ts`.
