# 2026-12-08: Telemetry reports only commands the CLI has

`src/cli.js` sends a usage event or a crash report only when the first word
is in `KNOWN_COMMANDS` (`reportsTelemetry`).

**Why:** the event was sent before the command was looked up, so
`carbon8 <anything>` posted its first word: a typo, a project name, a pasted
value. The telemetry page promises "the command name only, never arguments".
The site refuses such a value, but by then it has left the machine.

**Guard:** `tests/unit/cli/telemetry-known-commands.test.ts`.
