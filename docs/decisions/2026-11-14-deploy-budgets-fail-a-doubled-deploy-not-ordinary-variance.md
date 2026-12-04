# 2026-11-14: Deploy budgets fail a doubled deploy, not ordinary variance (#434)

**Why:** the old rule left about one cold deploy in ten over budget.

**Do not undo:** do not tighten it without rerunning the leave-one-out check.
Published performance numbers come only from the GitHub e2e workflow, and
since 2026-11-15 only from stock deploys with no add-ons (#457).
