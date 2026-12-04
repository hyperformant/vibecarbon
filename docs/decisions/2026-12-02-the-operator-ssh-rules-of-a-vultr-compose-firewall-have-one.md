# 2026-12-02: The operator SSH rules of a Vultr compose firewall have one writer (#672)

The Vultr compose program declares only the web rules (80 and 443), each named
by what it admits, as the Vultr k8s program does. The compose and compose-ha
deploys write the operator's SSH rules over REST right after their up and
before their first ssh, with the function the k8s deploy already called
(`writeOperatorRulesAfterUp`, which takes `k8sApi` for a cluster's port 6443).
The flag that turns it on is `OPERATOR_RULES_AFTER_UP`, renamed from
`K8S_OPERATOR_RULES_AFTER_UP`, and it now means every mode. No state is moved
for a stack an earlier release made: there are no known users.

**Why:** Vultr rules are separate resources with their own ids, and
`vibecarbon access` and every command's operator IP check rewrite the port 22
ones over REST. The compose program declared the same rules, one per operator
CIDR, named by their place in the list. Run under Pulumi's mock runtime against
a fake of Vultr's rule API, an `access add` followed by an up declared a rule
REST had already made, which Vultr refuses ("This rule is already defined").
The k8s program already left these rules to REST for that reason; compose was
missed. It was found by reading, not on a server: a compose deploy runs its up
only while the environment records no server, so it took a first deploy that
stopped before the record, or compose-ha, whose ups run again whenever an
operator CIDR changes.

**Do not undo:** do not declare a port 22 rule in `vultr-compose.js`. Do not
run a compose program's up without `writeOperatorRulesAfterUp` right behind
it: on Vultr the new firewall lets no operator in until that write, so a deploy
that reaches its first ssh without it waits out the whole SSH budget and fails.

**Guard:** `tests/unit/deploy/compose-operator-rules-after-up.test.ts` (every
compose program declares port 22 or its provider leaves it to REST; the Vultr
compose and compose-ha provisions run with a faked up, the rules written before
the first ssh, and a failed write stopping the deploy) and
`tests/unit/deploy/k8s-operator-rules-after-up.test.ts`.
