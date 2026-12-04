# 2026-11-20: E2E opens SSH only to the runner's own address (#561)

E2E deploys now admit SSH (22) and the Kubernetes API (6443) only from the
address of the machine running the test, as a customer's firewall admits only
theirs. The runner and `scripts/iter-step.js` detect it once with the
product's `detectOperatorIp` and pass it as `ALLOWED_SSH_IPS`, and
`e2eCliEnv` refuses to build a CLI environment without one host address.
Before, e2e opened both ports to `0.0.0.0/0,::/0`.

**Why:** e2e run 44653733007, Linode k8s-ha. `update`'s final recheck got
`kex_exchange_identification: read: Connection reset by peer` from the standby
db server, which Linode's account events show was up the whole time. Linode
had handed that address (172.238.166.230) to our servers before: in run
44623637422 it belonged to a compose-ha standby and then a k8s-ha standby db,
and it reset key exchanges at 23:26:55 and 00:00:52, outside any restart.
Across both runs every other reset came 5 to 30 s after that server's
"restarting" line, while its sshd shut down. Something on the internet keeps
hitting that address, and it reached sshd only because e2e opened port 22 to
everyone. A customer never meets it.

**Do not undo:** do not widen `ALLOWED_SSH_IPS` in e2e to make a run pass. A
world-open port lets failures in that customers never see, and hides any
traffic that needs a wider firewall than a customer has.

**Guard:** `tests/unit/e2e/runner-cidr.test.ts` requires one detected host
address, never `0.0.0.0/0` or `::/0`, even from an inherited environment.
