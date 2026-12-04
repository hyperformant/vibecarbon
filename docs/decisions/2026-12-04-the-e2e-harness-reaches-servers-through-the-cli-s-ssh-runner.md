# 2026-12-04: The e2e harness reaches servers through the CLI's ssh runner (#731)

Every ssh call the e2e harness makes (the checks, the resource metrics, the
failure diagnostics, verify-autoscale's kubectl) goes through `sshOutput` or
`sshExecOnce` in `tests/e2e/utils/ssh.ts`, which call the CLI's own `sshRun`
(`src/lib/ssh.js`). The harness no longer spawns ssh: its own option list
(`e2eSshOpts`), its six spawn sites, and the two retry ladders with their
classifier in `tests/e2e/checks/replication.ts` and
`tests/e2e/checks/pilot-light.ts` are gone, and the `ssh-transport-blips`
class in `docs/mitigations.yml` dropped from seven sites to five. A caller
that polls on its own bound, or only collects diagnostics, passes
`ONE_ATTEMPT`.

The failure bundle grew in the same change. A failed `update` step collects,
from every node of every mode and provider, the newest of
`/var/log/apt/history.log` and `/var/log/dpkg.log`, the load and pressure
averages, and the system journal since the step began; on compose and
compose-ha also `docker compose ps` and the Traefik and app logs for the same
window (`collectUpdateDiagnostics` in `tests/e2e/utils/host-diagnostics.ts`).
Every k8s failure bundle now carries what sshd logged since boot.

`runCommandAsync` (`src/lib/command.js`) now listens for an error on the
stdin it writes. A child that exits before it has read its input fails with
its own exit status; before, the write's EPIPE was an uncaught exception
that ended the CLI. The move surfaced it: the harness's ssh calls end their
stdin, and a unit run on a loaded machine ended on the EPIPE of a stand-in
ssh that exits at once.

**Why:** two failures of CI run 47266814350. On vultr/k8s, `scale` passed and
two seconds later verify-scale's WAL probe failed with "Connection timed out
during banner exchange" on the resized master; the failure bundle, which
already used `sshRun`, reached the same server one second after that. The
harness had its own ssh, a new connection per call with one attempt, so it
read an sshd that had not started answering as a verdict, where the CLI's
next command on that server would have gone through. `scale` itself was
right: its k8s tail proves the API, the node Leases, the CSI rollout and the
pods through the kubeconfig and never needs ssh. Why the banner took over
10 s a minute after boot is not known; the sshd journal section is there to
name it. On digitalocean/compose-ha the harness sign-in stalled in its TLS
handshake right after `update` returned, although `update` had waited for the
app, every compose healthcheck and a fresh verified HTTPS answer on the
domain. That cause is not known either, and the bundle held neither the load
nor the app's log, so the fix there is evidence, not a wait.

**Do not undo:** do not spawn ssh, scp or rsync from `tests/e2e`, and do not
give the harness an ssh option list or a retry of its own: two ssh behaviors
is how a scenario fails where a customer's command passes. Do not add a retry
around the sign-in in `tests/e2e/checks/host-restart.ts`; read the update
sections of the next failure first. A harness call that now passes on the
runner's second attempt logs `[ssh] transport failure`; that line is the
banner stall still happening, not proof that it is understood.

**Guard:** `tests/unit/e2e/harness-ssh-census.test.ts` (no spawn, no own
options), `tests/unit/e2e/harness-ssh-first-call-after-restart.test.ts` (the
WAL probe through the real runner), `tests/unit/e2e/checks-ssh-exec.test.ts`
(each check's call), `tests/unit/e2e/host-diagnostics.test.ts` (the update
sections, their bounds and redaction),
`tests/unit/lib/command-stdin-epipe.test.ts`.
