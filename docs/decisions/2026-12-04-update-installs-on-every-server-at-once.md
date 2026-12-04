# 2026-12-04: `update` installs on every server at once (#TBD)

**What:** `vibecarbon update` runs in two parts (`executeUpdatePlan` in
`src/lib/update/execute.js`). The host reporter and Ubuntu's security updates
install on every server of the environment at the same time. Then, one server
at a time in the plan's order, come the parts that take a server out of
service: the Docker update on compose, and the restart. A failed install stops
the run before anything restarts.

**Why:** installs ran one server after another, so the step took the sum of
every server's install. A new server starts with its provider image's backlog
of security updates: 4 on Vultr, 34 on Hetzner, 63 on DigitalOcean, 73 on
Linode and 69 on Scaleway on 2026-12-04. On scaleway/k8s-ha the five installs
took 26 min 33 s of a 41 min 57 s `update`, and the slowest single server took
8 min 50 s. Installing on every server at once is not a new risk: the daily
unattended-upgrades job already does it on all of them with no coordination.
Only a restart or a Docker update takes a server out of service, and those
keep their order and their one-at-a-time rule.

**Do not undo:** do not move the Docker update or the restart into the first
part: on compose-ha that would take both sides down together. Do not restart
any server after a failed install; a fleet that is only partly updated is the
state to read first. The installs' time counts once in the measured downtime,
on the first server, because the per-server times are summed.

**Guard:** `tests/unit/update/execute.test.ts`, "installs on every server at
once" (the run takes as long as the slowest install and checks no server
before the last one ends; two failed installs; a log line that throws).
