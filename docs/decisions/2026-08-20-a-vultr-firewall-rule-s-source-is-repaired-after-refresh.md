# 2026-08-20: A Vultr firewall rule's `source` is repaired after a refresh

Decided before the first public commit (2026-08-22). After a refresh, the
Vultr provider hook `repairRefreshedState` (`src/lib/providers/vultr.js`)
puts a firewall rule's `source` input back the way a cold deploy leaves it,
only when the value is outside the schema's own enum.

**Why:** `source` is written as `""` or `"cloudflare"` (a rule source type),
but Vultr's read returns an address in the same field, and a refresh copies
outputs into inputs, so one refresh leaves inputs the provider's own schema
rejects. Both obvious fixes were tried on live infrastructure on 2026-08-20
and failed. Leaving it: `up` sees `[diff: ~source]`, `source` is ForceNew, the
rule is replaced create-before-delete and Vultr answers 400 "This rule is
already defined" to the duplicate. `ignoreChanges: ['source']`: the state
value replaces the program's, and `up` fails validation with `expected source
to be one of ["" "cloudflare"], got 0.0.0.0/0`.

**Do not undo:** do not trade the repair for either of those. Remove it when
terraform-provider-vultr stops returning an address in a type field.

**Guard:** `tests/unit/iac/vultr-firewall-source-repair.test.ts`, run against
real exported-state shapes.
