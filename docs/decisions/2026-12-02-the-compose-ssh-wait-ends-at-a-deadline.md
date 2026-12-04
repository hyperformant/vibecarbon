# 2026-12-02: The compose SSH wait ends at a deadline (#668)

`waitForSSH` probes until a deadline: the time its attempt count was worth when
every probe timed out, 410 s for 30 attempts and 560 s for scale's 40.

**Why:** it made a fixed number of probes. A probe of a port that times out
runs 10 s and one of a port that refuses is back at once, so thirty refusals
were over in about 113 s, and a server whose sshd started later than that was
given up on.

**Do not undo:** do not count probes again, and do not lower the budget to the
265 s that the probe's `ConnectTimeout=5` suggests. ssh takes the first
`ConnectTimeout` it is given, which is the shared options' 10 s, so 410 s is
what a dead address already took.

**Guard:** `tests/unit/deploy/wait-for-ssh-deadline.test.ts`.
