# 2026-12-08: `carbon8 up` never stops a running dev session

When a project port is held by the project's own processes, `carbon8 up`
looks for the `scripts/dev.js` they descend from (`findLiveDevSession` in
`src/lib/orphan.js`). With none, they are orphans and it reclaims the port as
before. With one, a dev session is running: it prints the session's PID and
how to stop it, and exits 1.

**Why:** the reclaim killed every listener whose working directory was the
project, and reported an "orphaned dev session". A second `carbon8 up`, from
another terminal or from a coding agent, therefore killed the session the
user was working in. An orphan is what `dev.js` leaves behind when its
terminal closes: it starts Vite and the API in their own process groups, so
they outlive it. A holder whose `dev.js` still runs is not that.

**Do not undo:** do not fall through to the port offset for a running
session. The offset moves the database port too, so compose would recreate
the containers the first session is using.

**Guard:** `tests/unit/lib/orphan.test.ts`,
`tests/unit/cli/up-live-dev-session.test.ts`.
