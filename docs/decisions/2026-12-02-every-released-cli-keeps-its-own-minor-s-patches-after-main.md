# 2026-12-02: Every released CLI keeps its own minor's patches after main moves a minor (#651)

The version channel publishes two lists. `channel.json` keeps the one shape v0.51.0 to v0.55.2 read and stays on the lines v0.55.2 bundles, so only patches move in it. `lines.json` holds one set per line set a release bundles, and every CLI from the next release on reads only the set on its own minors. The job finds the lines from the release tags, reading each tag's `src/lib/images.js` as text without running it, and never drops one.

**Why:** the channel held one line per key, the minor main bundles. Once main bundled Traefik 3.8 (#651), the next run would have moved the list to 3.8: v0.55.2 would have fallen back to its bundled v3.7.19 and lost three advisory fixes, and v0.51.0 to v0.54.1, whose reader takes any minor on its major, would have run Traefik 3.8, a minor their templates were never tested with. A k3s minor move would have done the same to the Kubernetes set.

**Do not undo:** do not fold the lists back into one, or plan only main's set. Do not let the job drop a line upstream stopped patching: its CLIs would go back to their bundled copy, which is never newer. Do not change `channel.json`'s shape: v0.55.2 rejects anything else.

**Guard:** `tests/unit/lib/version-channel-lines.test.ts` runs the planner on a Traefik and a k3s minor move and reads the result with v0.55.2's and v0.54.1's own parsers, imported from the tags into `tests/fixtures/` and checked by blob hash. `tests/unit/lib/version-channel.test.ts` and `tests/unit/lib/version-channel-plan.test.ts` cover the reader and the job.
