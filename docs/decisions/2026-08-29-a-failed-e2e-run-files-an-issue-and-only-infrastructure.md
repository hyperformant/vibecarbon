# 2026-08-29: A failed e2e run files an issue, and only infrastructure failures retry

**Why:** one provider's leg failed four runs in a row and left no trace for six
days.

**Do not undo:** a code failure or an unknown failure fails on the first
attempt. Every retry-eligible reason must own a root-cause class in
`docs/mitigations.yml`.
