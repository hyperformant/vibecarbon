# 2026-12-02: A rewrapped SSH or kubectl error keeps the CLI's own error code (#668)

A handler that catches an error from an SSH or kubectl runner and throws a new
one first passes a changed operator IP through as it is
(`if (err?.code === 'OPERATOR_IP_CHANGED') throw err;`), or gives the caught
error as the new one's `cause`. `runKubectlWithRetry`, the Flux reconcile wait
and seven other handlers now pass it through, and `readOldAppEnv` words its
reason in one line (`errorReason`).

**Why:** the operator IP guard throws an error whose message says what changed
and what to do, with a code and no exit status or stderr.
`runKubectlWithRetry` rebuilt every failure as
`<what> failed with exit <status>: <stderr>`, so each kubectl call through it
reported `failed with exit ?:` and nothing else. 26 handlers rewrap a runner's
error, and one checked the code.

**Do not undo:** eleven handlers in seven functions are listed in the census
and left as they were: their message says what state the server was left in,
or they replace the one failure they recognise. Do not give those a `cause` to
get them off the list. `cause` is printed and walked elsewhere
(`deploy/k8s/index.js`, `iac/state-error.js`), so adding it changes what the
user reads.

**Guard:** `tests/unit/lib/own-error-code-census.test.ts`.
