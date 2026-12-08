# 2026-12-08: The lock file git tracks names the package manager

`detectPackageManager` (`src/lib/project.js`) still reads a project's lock
file first. When lock files of two package managers are present, the one git
tracks decides. Without one answer from git (no git tree, both tracked,
neither tracked) probe order decides as before: pnpm, bun, npm.

**Why:** pnpm 11 runs an install before any `pnpm <script>`, so one stray
pnpm command in an npm project writes a `pnpm-lock.yaml`. Probe order then
made every dev command pnpm: `carbon8 down` ran `pnpm dev:stop`, pnpm's
install exited 1 (`ERR_PNPM_IGNORED_BUILDS`, because an npm project keeps its
build approvals in `package.json`, which pnpm 11 does not read), and the
stack was never stopped. The committed `package-lock.json` was there the
whole time.

**Do not undo:** do not record the package manager in `.carbon8.json`
instead. Someone who moves a project to another package manager commits the
new lock file and deletes the old one; a recorded name would keep running the
tool they left.

**Guard:** `tests/unit/lib/project-package-manager.test.ts`.
