# 2026-08-22: create makes npm's lockfile with a real install

When `vibecarbon create` has to generate a `package-lock.json`, it runs a full
`npm install`, never `npm install --package-lock-only`. pnpm uses its
lockfile-only mode; bun installs, and `vibecarbon up` then skips its install.

**Why:** the lock that `--package-lock-only` writes is rejected by `npm ci`
under the same npm that wrote it ("Invalid: lock file's ajv-formats@3.0.1 does
not satisfy ajv-formats@2.1.1"). It is not version skew: the committed
template lock verifies clean under npm 10.9, 11.6 and 11.9, and it was made
by a real `npm install` too. Found before the first public commit.

**Do not undo:** do not switch npm to `--package-lock-only` to save time.
