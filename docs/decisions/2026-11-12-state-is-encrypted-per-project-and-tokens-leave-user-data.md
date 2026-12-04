# 2026-11-12: State is encrypted per project, and tokens leave user data (#420, #422, #423)

Each project has its own state passphrase. Server user data and the cluster
join token are stored as secrets. The provider token reaches a cluster after
boot as a Secret, so rotating a token is a deploy.

**Why:** state used an empty passphrase. A provider keeps user data for a
server's life, so a token placed there outlived every rotation.

**Compatibility:** once a stack has moved, version 0.52 and earlier cannot
open it.

**Do not undo:** do not put a provider token in user data, and do not run
state with an empty passphrase.
