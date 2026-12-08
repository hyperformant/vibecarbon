# 2026-12-08: A finished command never waits on a connection that is still opening (#778)

While the site did not answer, every command sat for about 10 s after its
last line (0.57.0, `carbon8 down -orphans`: 10.65 s, 0.11 s with telemetry
off). The usage event was aborted after its 250 ms grace, as designed, and the
process still could not exit.

The cause is in undici, which is Node's `fetch`. A request that is aborted
while its connection is still being opened does not close that connection,
and neither does destroying its Agent: the attempt lives until undici's 10 s
connect timeout, and an open socket keeps the process alive. A host that
drops packets (no answer, no refusal) is the case that shows it. Measured on
Node 24.18.1 with undici 8.14.0: global `fetch` aborted at 0.3 s, exit at
10.6 s; the same on an Agent of its own that is then destroyed, 10.6 s; a
`node:https` request destroyed at 0.3 s, exit at 0.3 s.

It was never only telemetry. Any command whose last request timed out on such
a host waited the same way: a 2 s health check, then exit at 10.6 s.

Two changes, one for each kind of request:

1. The two requests every command makes to our own site, the usage event and
   the update check, go through `src/lib/telemetry/request.js`: `node:https`,
   where an abort closes the connection. They do not use the tracked
   dispatcher below because loading undici costs about 45 ms, and these run
   on every command. The update check is now settled at exit with the usage
   event (`settleAtExit`): it held a command for its full 3 s before. A check
   the exit cut short records nothing, so the next command asks again.
2. Every other request stays on `fetch`. Each undici Agent the CLI builds (the
   process-wide one in `fetch-retry.js`, the one per probe in
   `public-domain-probe.js`) connects through `trackOpening`
   (`src/lib/opening-connections.js`), which remembers a socket until it has
   opened, and `cli.js` calls `closeOpeningConnections()` once the command has
   ended. A file that calls the global `fetch` imports `fetch-retry.js`, so
   the dispatcher it uses is the tracked one.

Ending every command with `process.exit()` would also have done it, and was
not chosen: `carbon8 up` returns while its dev server runs, and the guard that
turns a command which never finished into exit 70 reads the event loop
draining on its own.

After: `carbon8 down -orphans` 0.42 s with the site down, with a fresh
`~/.carbon8` too (it was 3.1 s with only the usage event fixed). The 250 ms
grace is what is left, and it is paid only while the site does not answer.

Held by `tests/unit/telemetry/request.test.ts` (the CLI itself, against a host
that never answers) and `tests/unit/lib/opening-connections.test.ts`, whose
census covers every `fetch` and every Agent in `src/`. That test also asserts
that the abort alone leaves the connection open: when undici closes it itself,
the test fails and the tracker can go.
