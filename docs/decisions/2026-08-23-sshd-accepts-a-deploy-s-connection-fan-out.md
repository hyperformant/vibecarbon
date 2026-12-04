# 2026-08-23: sshd accepts a deploy's connection fan-out

Every server raises `MaxStartups` and `MaxSessions` and reloads ssh.

**Why:** Ubuntu's default drops unauthenticated connections past ten. A deploy
opens more, and three subsystems died on connection resets.

**Do not undo:** reload ssh in cloud-init, never restart it. A restart cuts
cloud-init's own session.
