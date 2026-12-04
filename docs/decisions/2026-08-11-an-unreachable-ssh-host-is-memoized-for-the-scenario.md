# 2026-08-11: An unreachable SSH host is memoized for the scenario

Decided before the first public commit (2026-08-22). The e2e harness keeps a
per-scenario memo of hosts whose port 22 gave a connect timeout
(`tests/e2e/utils/ssh-reachability.ts`). Once a host is in it, every later
SSH-gated check against that host fails fast with the first error.
`resetSshReachability()` clears it at the start of each scenario.

**Why:** on 2026-08-11 the d2 (DigitalOcean compose-ha) verify-failover step
took 1034 s. The operator's public address changed mid-scenario, and the
firewall opens 22 only to the address captured at deploy. A cloud firewall
drops rather than rejects, so every SSH attempt waited out a full connect
timeout, serially, across three checks, while all 18 HTTP checks against the
same deployment passed. Since #561 the harness opens 22 only to the address it
detected at run start, so the same applies to every run, CI included.

**Do not undo:** do not memoize a banner exchange timeout: sshd answered and
dropped the session under a MaxStartups penalty, and those keep their retries.
Do not add a TTL: re-probing on a timer is the serial timeout burn this stops,
and a black-holed port does not come back on its own within a scenario. A
caller that needs recovery within a scenario adds an explicit un-condemn, for
example after re-asserting the operator address.
