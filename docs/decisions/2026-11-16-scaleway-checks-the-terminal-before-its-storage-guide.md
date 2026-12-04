# 2026-11-16: Scaleway checks the terminal before its storage guide (#515)

Scaleway's `getS3Credentials` now calls `assertInteractiveStdin` before it
prints the Object Storage guide, as the other four providers do. Off a
terminal it fails with `SCALEWAY_ACCESS_KEY/SCALEWAY_SECRET_KEY` and prints no
guide.

**Why:** Scaleway's storage keys are its compute keys, so `getS3Credentials`
opens no prompt of its own and hands off to `getApiToken`. The only terminal
check was the one in `getApiToken`, which runs after the guide, so a script or
CI run got setup steps for a prompt that could not open, and then the error.
The prompt census only looks at functions that open a prompt, so it never
looked at this one.

**Do not undo:** in a guided setup the terminal check comes before anything is
printed for the prompt, in the function that prints it. A check further down
the call does not count.

**Guard:** `tests/unit/lib/cli/interactive-prompt-guard.test.ts` walks every
guided setup for a guide call with no check before it, and runs each
provider's `getS3Credentials` off a terminal expecting a rejection and no guide.
