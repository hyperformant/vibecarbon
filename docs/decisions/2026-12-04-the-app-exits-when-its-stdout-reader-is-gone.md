# 2026-12-04: The app exits when its stdout reader is gone (#739)

**What:** `carbon/package.json` overrides `sonic-boom` to `^5.0.2` (both
override maps and the lockfile). pino 10.4.0, the newest, still asks for
`^4.0.1`.

**Why:** a k8s master that ran the app took about 90 s longer to restart. k3s
stops with `KillMode=process`, so its containers outlive it and get their
SIGTERM from systemd's last broadcast, together with the containerd shims
that read their stdout. The shims exit first. The app logs its two shutdown
lines and calls `process.exit`; pino flushes on exit, and sonic-boom 4.2.1's
`flushSync` treats every write error that is not `EAGAIN` as "sleep 100 ms
and try again", so `EPIPE` looped on the main thread and the app's own 10 s
exit timer could never fire. systemd waited its 90 s, then sent SIGKILL. On
a kept Linode rig the system call trace showed `write(1, ...) = -1 EPIPE`
every 100 ms, and the network console showed `Waiting for process: (MainThread)`
then `Sending SIGKILL` 90 s after the SIGTERM. It needs two log lines pending
at exit, which is why it hit some restarts and not others, and never a db
node, a worker with no app pod, or a standby master.

**Do not undo:** drop the override only when pino itself depends on
sonic-boom 5.0.2 or later; the test below then still passes without it.
`sync: true` on the logger would also avoid the exit flush, at the cost of a
blocking write per request.

**Guard:** `carbon/tests/unit/server/logger-exit-dead-stdout.test.ts` (a child
process logs to a closed pipe and must exit; it fails on sonic-boom 4.2.1),
`tests/unit/template/package-overrides-parity.test.ts` (the lockfile resolves
the override).
