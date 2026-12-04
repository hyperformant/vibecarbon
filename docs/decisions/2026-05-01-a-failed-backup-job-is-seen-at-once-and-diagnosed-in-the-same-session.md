# 2026-05-01: A failed backup Job is seen at once and diagnosed in the same session

The CLI polls a one-off k8s backup Job for both `Complete` and `Failed`, and
captures the pod's logs and `describe` in the same SSH session the moment
`Failed` shows. The poll ramps 2, 3, then 5 seconds, checks once before the
first sleep, and gives up at the Job's own `activeDeadlineSeconds` plus the
controller's grace.

**Why:** `kubectl wait --for=condition=Complete` watches one condition, so a
crash-looping Job that ended `Failed` burned the full timeout, and by then the
failed Pod had been garbage-collected (e2e, 2026-04-28: the Pod was in events
but `kubectl get` found nothing, so the diagnostic held no logs). A follow-up
SSH session for the diagnostics lost the same race (iter-reliab2, 2026-05-01:
"No pod matching" about a second after the Job went `Failed`). A flat 5 s
poll added up to 5 s after a push that takes about 11 s. These incidents
predate the first public commit (2026-08-22).

**Do not undo:** do not wait on one condition, and do not move the
diagnostics into a later SSH call.
