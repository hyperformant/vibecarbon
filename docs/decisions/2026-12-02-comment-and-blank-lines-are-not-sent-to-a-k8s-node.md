# 2026-12-02: Comment and blank lines are not sent to a k8s node (#669)

The one render behind every provider's k8s user data drops the lines of a boot
script that are only a comment or only whitespace (`stripShellComments` in
`src/lib/iac/cloud-init.js`, called from `BaseProvider`'s k8s user-data
render). The shebang stays, and so does every line inside a heredoc, inside a
quoted string, or after a backslash continuation. The scripts in
`carbon/cloud-init/k3s/` keep every comment: only what is sent changes.

**Why:** Hetzner refuses more than 32 KiB of user data at server create, which
is the middle of a deploy or of an autoscaler scale-up. The Hetzner master was
31,571 bytes, 173 under the test's bound, and half of it was comments, so the
next addition had no room and the only room to make was deleting the reasons.
Sent without them it is 17,888 bytes. Every provider's scripts shrink by 35 to
57 percent.

**Do not undo:**
- Do not send the comments again so a node's copy of its user data reads
  better. The script in the repo is the readable copy.
- Do not strip the compose cloud-config (`docker-ce-setup.yaml`) this way. It
  is YAML, and a `#` line inside a block scalar is the content of a file it
  writes. The same holds inside a heredoc, which is why those lines stay.
- The lines are dropped from the template before any value is filled in, so
  which lines go depends on the repo's files alone. Do not move the strip
  after the render.

A running server keeps the user data it booted with (every server resource
ignores changes to it), so nothing is replaced. The cluster autoscaler's config
Secret carries the worker script, so the nodes it creates after a cluster's
next deploy boot the shorter one.

**Guard:** `tests/unit/iac/cloud-init-strip.test.ts`. For every provider and
role, `bash -c 'f() { <script> }; declare -f f'` prints the same text for the
sent script and for the script with its comments: bash parses both to one
program, heredocs verbatim. It also checks that only whole comment or blank
lines are gone and that `bash -n` passes. If it fails, the stripper is wrong:
fix the stripper, never the test. The size tripwire in
`tests/unit/deploy/private-net-guard.test.ts` moved from 31 KiB to 24 KiB, 8
KiB under the cap.
