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
