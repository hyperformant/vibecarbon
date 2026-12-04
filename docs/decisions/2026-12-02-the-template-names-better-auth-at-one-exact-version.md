# 2026-12-02: The template names Better Auth at one exact version (#666)

`carbon/package.json` and the root entry of `carbon/package-lock.json` name `"better-auth": "1.7.29"` with no range, and `carbon/tests/structural/auth-session-paths.test.ts` fails a project whose `package.json` names anything else.

**Why:** the template's auth code is reviewed against one Better Auth version, and that test already fails on any other installed version. An npm project replays the template lockfile, but `create` resolves the tree fresh for pnpm and bun, so under `^1.7.29` the first Better Auth patch after a release would have handed every new pnpm or bun project a version nobody had reviewed, and a failing `test:prepush` on a project its owner had not touched. A project has a lockfile after `create` either way, so the range only ever acted at create time. Better Auth names its own `@better-auth/*` packages and `better-call` at exact versions, so the one pin holds the whole reviewed set. This is the case the rule against version pins allows. Dependabot still proposes each new version, and its pull request stays red until `src/server/auth/` is re-reviewed.

**Do not undo:** do not loosen it to a range. To upgrade, re-review `src/server/auth/` against the new version, then move the version in `package.json`, the lockfile and `PINNED_VERSION` together.

**Guard:** `carbon/tests/structural/auth-session-paths.test.ts` (the spec in `package.json` and the installed version) and `tests/unit/template/shipped-lockfile.test.ts` (the lockfile's root entry names the same spec).
