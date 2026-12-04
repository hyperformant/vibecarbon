# 2026-08-09: Scaleway needs a dedicated Project and a policy-bound application key

Each vibecarbon project deploys into its own Scaleway Project. The API key
belongs to an IAM application with a policy attached, and its "preferred
Project for Object Storage" is that same Project. The guided setup
(`src/lib/scaleway-guided-setup.js`) walks the console in that order:
Project, application, policy, then one Generate-API-key dialog (bearer,
description, expiration, preferred Project), whose second screen shows the
secret once.

**Why:** Scaleway SSH keys are Project-scoped, and `scw-fetch-ssh-keys`
rewrites every instance's authorized_keys from all of the Project's keys at
each boot. In a shared Project the deploy key would open every other
instance, and destroy would revoke access to unrelated servers. A key whose
preferred Project differs puts buckets where the sweep and the console do not
look. An application key with no policy has no permissions, so every call
403s. The order was corrected on 2026-08-09 from an operator walkthrough of
the real key-creation dialog, cross-checked against Scaleway's IAM docs. A
Scaleway key can expire (one year at most on the org walked), after which
every deploy, failover and destroy 401s, which no other provider's token does.

**Do not undo:** do not let a Scaleway deploy share a Project with anything
else, and do not drop the policy or preferred-Project steps from the guide.

History before the first public commit (2026-08-22) is not in this repository.
