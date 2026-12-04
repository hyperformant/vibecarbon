# 2026-12-01: The template lifts every esbuild below 0.25.0 (#644)

The template's `overrides` and `pnpm.overrides` both carry `"esbuild@<0.25.0": ">=0.25.0"`, and `carbon/package-lock.json` no longer holds esbuild 0.18.20. That copy sat under `@esbuild-kit/core-utils`, which `drizzle-kit` 0.31.x still depends on.

**Why:** Dependabot alert #1 flagged esbuild 0.24.2 and older (any website can send requests to esbuild's dev server). The `serve` API is never called there, so the exposure was close to nil, but every new project copies this lockfile, so it shipped a flagged version. `drizzle-kit generate`, `check`, `migrate` and `pull` still work on esbuild 0.28.2.

**Do not undo:** do not pin an exact version. The range lets security fixes arrive without a CLI release. Do not drop the pnpm copy, since the two blocks must agree.

**Guard:** `tests/unit/template/package-overrides-parity.test.ts` and `tests/unit/template/shipped-lockfile.test.ts`.
