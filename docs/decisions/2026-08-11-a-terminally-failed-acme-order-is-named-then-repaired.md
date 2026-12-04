# 2026-08-11: A terminally failed ACME order is named, then repaired

The public health probe polls with an ACME watchdog
(`src/lib/deploy/k8s/acme-order-recovery.js`). When an Order we own is
terminally failed, the watchdog logs why, deletes the failed
CertificateRequest (its Order goes with it), and clears `lastFailureTime` and
`failedIssuanceAttempts` from the Certificate's status. It fails open: any
error is `none`, never a failed deploy. Once the probed apex Certificate has
used its repair budget and is still terminal, the probe stops and reports the
ACME reason.

**Why:** an e2e hetzner/k8s restore (2026-08-11) parked an Order in
`errored` with `403 orderNotReady: Order was already processing`, though both
challenges had validated. Boulder reuses a pending or ready ACME order for an
identical identifier set, so two Order CRs can share one ACME order; the
loser's 403 falls through cert-manager's generic 4xx branch and is terminal
(cert-manager#8960, PR#8968, unmerged as of v1.21.3). cert-manager's own
retry waits on `certificateRequestMinimumBackoffDuration`: one hour,
doubling to 32 h, longer than any deploy budget. The probe meanwhile reported
only "fetch failed / self-signed certificate". Later (hetzner k8s-ha, CI run
42426102569, 2026-11-08) the watchdog logged only `order is in "invalid"
state: ` and repaired, and the cause was lost: Let's Encrypt's reason lives
on the Challenge, which the repair deletes.

**Do not undo:** do not delete only the CertificateRequest: the backoff keys
off `Certificate.status.lastFailureTime`, which survives it (the "delete it,
then wait an hour" workaround, cert-manager#4441). Do not repair before
logging the cause. Do not let the watchdog fail a deploy.

**Guard:** `tests/unit/deploy/acme-order-recovery.test.ts`,
`tests/unit/deploy/acme-challenges.test.ts`.
