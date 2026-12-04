# 2026-11-16: A project created without git still gets its `.gitignore` (#504)

`create` now writes `.gitignore` and checks it for the required patterns on
every run. Only `git init`, the hooks and the first commit depend on git being
installed.

**Why:** the file was written inside the branch that runs when git is on the
PATH. On a machine without git the project had its generated secrets in `.env`
and `.env.local` and no `.gitignore`. The message `create` prints there tells
the operator to install git and run `git init`, and the first `git add .`
after that would have staged both files.

**Do not undo:** do not move the write back under the git check to group it
with `git init`. The file belongs to the project, not to the repository step.

**Guard:** `tests/integration/template/create.test.ts` runs `create` with a
PATH that holds only node, then runs a real `git init` and `git add .` and
checks that neither env file is staged.
