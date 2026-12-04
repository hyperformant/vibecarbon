# 2026-11-30: A project made the default way commits and pushes through its own hooks, and template tests run where a customer runs them (#632)

The traefik access-log check moved from `carbon/tests/structural/` to
`tests/unit/template/traefik-accesslog.test.ts`, assertions unchanged: it
greps the CLI's own `carbon/` and `src/`, so it belongs to the CLI. A census
(`tests/unit/template/template-tests-in-project-census.test.ts`) fails on any
file under `carbon/tests` (and `carbon/vitest.config.ts`) that reaches above
its project root: a relative import or mock that leaves `carbon/`; a path
that climbs out, built from `__dirname`, `import.meta`, `process.cwd()` or a
literal first argument, with join/resolve, `dirname()`, a template string or
`+`, directly or through a variable; a file call, glob, `cwd` or command
argument on a `..` literal; `git`, run directly or in a command line; or a
path through `carbon/`. Template-only tests never ship and are exempt.
test.yml's template job now runs in a project `vibecarbon create -pm npm`
makes from the commit in `$RUNNER_TEMP`: its own `npm ci`, typecheck, the
pre-commit and pre-push hooks create wrote, the db tier with no database
(as the project's build workflow runs it in `npm test`, so every file loads
from the project root), and the build. Only the lockfile audit still runs in
`carbon/`; the db suites run against a real database in template-db.
`lint-build.test.ts` also runs the created project's structural tier, so
`pnpm test:template` catches this locally.

The pre-commit hook create writes (`src/lib/project-hooks.js`) skips lint
until `node_modules` exists, as the pre-push hook already did; the secret
scan still runs. vibecarbon's own commits and pushes (`configure cicd`'s
k8s/ tree, a push-mode compose deploy's build workflow) go through
`src/lib/project-git.js`: the hooks still run, what git and they print is
captured and shown only when a step stops, then one line names the step and
the hook and ends with the command to rerun. An old unguarded hook that
fails for want of `node_modules` gets "run npm install in it" instead.
`configure cicd` skips the push when `git ls-remote` on origin's push URL
says its main is already HEAD, and its commit takes only `k8s/`. A
push-mode compose deploy first looks for CI's image of HEAD; when it is
there, the deploy touches nothing in git. When it is not, the deploy decides
from git, not from what this run wrote: it commits only a CI file HEAD lacks
(the workflow or `.nvmrc`), with a pathspec so nothing else staged rides
along, and pushes only when origin's main is behind HEAD or missing. It
stops with one line saying what to do on a branch other than main (the
shipped workflow builds only main), on a detached HEAD, or when origin's
main has commits the checkout lacks. Its commit used to ignore any failure,
so a hook that stopped it went unseen; once that was fixed, the rerun the
error asked for still found the files written and did nothing; and the
first fix for that pushed whenever origin's main was not HEAD, so a
checkout behind origin, whose image CI had built, ran the pre-push suite
and had its push refused. A Ctrl-C during a hook exits 130 like any other
command. When the hooks let a push through untested because the project
has no `node_modules`, the CLI says which gates were skipped, and the
hooks' own notices are one line ending with the install command. Both
`biome.json` files name the installed Biome's schema
(`./node_modules/@biomejs/biome/configuration_schema.json`), so lint stops
printing the version notice.

**Why:** the A3 proof run (hetzner/k8s, 2026-11-30) on a project made the
default way: `configure cicd e3` died at its own `git commit` (`biome: not
found`, then a raw `Error: Command failed: git commit ...`). After `npm ci`
it died at `git push`: the pre-push suite failed on the traefik test with
`fatal: not a git repository`, because its `join(__dirname, '..', '..',
'..')` is the CLI repo inside the checkout and the project's parent dir
everywhere else. The project's build workflow failed the same way (run
46521182220), so no image was built and `configure cicd` would not hand the
cluster to Flux. The test came in with #234 (2026-10-25) and was green in
CI for five weeks because the template job ran inside `carbon/`. Every
rerun also sat through the pre-push suite (about 30 s) to push nothing.

**Existing projects:** a project made from 2026-10-25 on still has the
broken test (`upgrade` never writes `tests/**`): delete
`tests/structural/traefik-accesslog.test.ts`. One made before today keeps
the unguarded pre-commit hook; `configure cicd` now says to run
`npm install` first.

**Do not undo:** do not move the template job back into `carbon/`: that is
where this hid. A check over the CLI's source goes in `tests/unit/`, never
`carbon/tests/`. Do not commit or push past a project's hooks with
`--no-verify`: they are the builder's gate. Do not pick the failure line
from what the hook printed: a hook can print anything, so the line comes
from which hook ran and whether `node_modules` is there. Do not retry the
`ls-remote` look: one that fails or times out just pushes. Do not gate the
compose commit on what `installCiFiles` wrote this run: the rerun after a
stopped commit writes nothing. Do not plan a compose commit or push before
looking for HEAD's image, commit a CI file the builder only edited, or
commit without a pathspec: each pushes something the deploy did not need.

**Guard:** `tests/unit/template/template-tests-in-project-census.test.ts`
(fails on the old test and on each form above), `tests/unit/lib/template-ci-job.test.ts`
(the job creates, installs, runs both hooks, the db tier and the build in
the project, the tiers it runs are every tier `carbon/vitest.config.ts`
defines, and nothing runs in `carbon/` but the audit),
`tests/integration/template/lint-build.test.ts`,
`tests/unit/create/project-hooks.test.ts` (both hooks run for real per
package manager), `tests/unit/deploy/gitops-push-through-hooks.test.ts`
and `tests/unit/lib/ci-setup-workflow-push.test.ts` (real git, a bare
origin whose post-receive hook stands in for CI, stub tools on PATH; each
deploy run twice, the first stopped by a hook; behind, diverged, another
branch, an edited CI file and an unrelated staged file; the image-first
check, the pathspec, the branch stop and the diverged stop are
mutation-checked), and
`tests/unit/template/biome-schema-local.test.ts`.
