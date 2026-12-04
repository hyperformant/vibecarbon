# 2026-08-15: The Pulumi project is the vibecarbon project's name

State keys are `.pulumi/stacks/<projectName>/<stack>.json`, and every caller
passes the project's name (`requirePulumiProject`,
`src/lib/iac/pulumi-project.js`). It is never defaulted.

**Why:** the Pulumi project used to be the constant `vibecarbon`. Once a
project could pin its `stateBucket` and the e2e shared one bucket, two
projects with an environment name in common selected the same stack file.
URNs match too, because program logical names are constants, so `up` would
reconcile the other project's servers. Found in review, 2026-08-15.

**Do not undo:** do not fall back to a constant project name. A caller that
did would read a different key than the deploy wrote, see no stack, and take
the create-or-orphan paths, which is worse than a loud throw.
