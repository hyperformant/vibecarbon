# 2026-08-20: Every apt-get waits for the dpkg lock

Every apt-get the CLI emits carries `-o DPkg::Lock::Timeout=N`
(`src/lib/deploy/apt.js`), so apt blocks on the frontend and inner dpkg locks
instead of exiting 100. It replaced three per-site dodges: `python3` instead of
`jq` in compose/index.js, a `fuser` poll loop in the k3s init scripts, and
nothing at all in wireguard.js and the cloud-init `runcmd` programs.

**Why:** Ubuntu cloud images run `unattended-upgrades` on first boot and it
holds /var/lib/dpkg/lock-frontend for seconds to minutes. Every apt-get we run
lands in that window, so a deploy was a coin flip. A live Vultr compose-ha run
lost it at configure-replication with "Could not get lock
/var/lib/dpkg/lock-frontend. It is held by process 10401 (unattended-upgr)".
Verified on Vultr Ubuntu 24.04, apt 2.8.3, with a real fcntl holder: no option
exits 100 at once; `Lock::Timeout=60` waited out a 15 s hold and exited 0 in
22 s. `flock(1)` does not reproduce the race: dpkg uses fcntl record locks.
The option does not cover apt's own list lock (lists/lock): post-boot refreshes
and unattended-upgrade call `aptWaitForDailyUnits()` first.

**Do not undo:** do not bring back a `fuser` poll. It polled the wrong locks
(never lock-frontend) and, as a pre-check, it raced the lock it checked.

**Guard:** `tests/unit/deploy/apt-lock-timeout-census.test.ts`,
`tests/unit/deploy/apt-daily-wait-census.test.ts`.
