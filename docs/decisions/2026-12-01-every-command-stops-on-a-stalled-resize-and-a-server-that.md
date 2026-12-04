# 2026-12-01: Every command stops on a stalled resize, and a server that stops answering counts (#635)

The stall watch (#631) moved into runUp, the one place a Pulumi update
runs (`src/lib/iac/index.js`), and arms on the provider alone: a deploy, a
`deploy -restore` and a failover's converge are watched as the scale was,
and each stop names its own command and the line that runs it again. A
server still on its old plan is down when it is powered off, as before, or
when Vultr reports it running and it no longer answers on its SSH port from
the operator's machine after answering earlier in the same up. 20 minutes
of either, without a break, stops the up. A failover's stop says how many
workers it left on the standby, read from the standby stack's state, and
names the deploy that takes the standby back to 0 workers if the operator
calls the failover off. When the failover's journal is set (a resumed
failover), a deploy refuses, so the stop names
`vibecarbon failover <env> -abort` first. A compose server's stop says the
app may be down, since the app runs on it.

**Why:** #631 watched only the scale, through a rerun command only the
scale passed, and the other commands resize Vultr servers through the same
update. Vultr run 46515843791 (2026-11-30, vultr/k8s scale in lax) showed a
third shape: the database server stopped answering about 16 minutes into
the scale's up (`ssh: connect to host 140.82.17.173 port 22: Connection
timed out`, NodeNotReady from about 21:59Z) while Vultr reported `status
ok, power running, subscription active, plan vc2-1c-2gb` for the rest of
the hour, so the power-only watch never fired. The healthy numbers behind
the 20 minutes (about 7.0 and 9.2 minutes down on the old plan) came from
Postgres's log gaps, which is the guest's downtime, so they bound a quiet
spell as well as a powered-off one. 20 minutes is about twice the longest;
the stall stayed quiet for 44 minutes or more.

**Do not undo:** do not count a running server as down on silence alone.
It counts only after it answered earlier in the same up, so a machine the
firewall does not let through (an operator off the operator CIDRs) never
stops a resize. A probe that could not run (no address, no route, the
network down, an ICMP unreachable) is no news, never silence, and one
answered attempt clears the clock. Each read makes three attempts 2 s
apart, because a home router drops SYNs in bursts. Probe the SSH port, not
the Kubernetes API: the master may be the server resizing. A failover's
stop does not take the standby back to 0 workers: that converge would
reach the stuck server through the same stack again. It counts the workers
it left from the state, not the stack's outputs, which a stopped up never
registers (they still show the last finished up's). It forgets the
standby's `k3s-infra` ledger step: that step's inputs (0 workers) are
unchanged, so without it the deploy it names would skip the standby's up
and leave the workers. Its hint offers no start during the resize: Vultr
documents none, and the rerun asks for the same resize anyway. The deploy's
rerun line leaves out `-full`, and the failover's leaves out `-confirm`,
which production asks for each time. Still no retry, no start and no
replacement.

**Guard:** `tests/unit/iac/resize-stall-every-up-census.test.ts` (the
engine update in runUp alone, counting every call of a member named `up`
whatever its arguments; every upStack caller naming its command, and
upStack never bound under another name; no CLI up and no REST resize on
any provider),
`tests/unit/iac/up-stack-resize-stall-armed.test.ts` (armed with no caller
context, not on the other four providers, a provider that cannot be built
is a failed read), `tests/unit/iac/resize-stall-every-command.test.ts`
(under each command: the healthy 9.2- and 18-minute resizes not stopped, a
stall stopped at 22.0 minutes in that command's words, an hour of failed
reads, a create in flight; run 46515843791's timeline stopped at 35.5
minutes, quiet healthy resizes, one answer clearing the clock, a probe
that could not run),
`tests/integration/iac/resize-stall-every-command.test.ts` (the real
engine: a failover's converge never terminated while a create is in
flight, and its rerun resizing in place and creating nothing; a deploy's
quiet stall and its rerun; the failover's workers counted from the
state, its outputs still the last finished up's),
`tests/unit/lib/tcp-answers.test.ts`, and the failover and deploy wiring in
`tests/unit/failover/pilot-flow.test.ts` (the workers left, the ledger step
forgotten, the deploy line) and
`tests/unit/deploy/deploy-rerun-command.test.ts`.

## Running, and not answering

Moved from the `src/lib/iac/resize-stall.js` header.

Run 46515843791 (2026-11-30, lax, k8s scale) stalled a database resize
with the server never `stopped`: from about 16 minutes in, its node went
NotReady and its SSH port timed out, while Vultr reported `status ok,
power running, subscription active, plan vc2-1c-2gb` until the e2e gave
up an hour in. So a down server is one still on its old plan that is
either powered off or, powered on, does not answer: the provider's read
reports `reachable` (Vultr: a TCP connect to the instance's SSH port from
this machine, a few attempts, any of which answers; providers/vultr.js).
The same 20 minutes hold: the healthy numbers above are Postgres's clean
shutdown to the node's boot, so they time the guest down, and a guest
that is down cannot answer either. Unreachable counts only for a server
that answered from this machine earlier in the same up: one this machine
was never let through to (an operator address the firewall does not
allow) is not a server gone quiet. A running server that answers clears
the clock; a running server whose probe could not run (no address, a
local network error) is no news, like a failed read.

## A failover's hint waits on the provider

A failover's rerun asks for the same resize again (its converge pins the
standby's recorded types), so its hint waits on the provider: the server
is stuck on the provider's side, its support finishes or reverts the
resize, and only then does the same failover run again. It names no start
during the resize: the provider documents a start of a stopped instance and
nothing about one mid-resize (Vultr: POST /instances/{id}/start, 204, or
400), so nothing says what a start there would do.

@param {StallDetails} details
@returns {{ message: string, hint: string }}
