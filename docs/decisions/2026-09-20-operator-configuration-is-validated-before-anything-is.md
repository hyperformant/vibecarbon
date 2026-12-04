# 2026-09-20: Operator configuration is validated before anything is provisioned (#112)

One registry (`CONFIG_KEYS`) describes every operator value. Deploy checks the
shape before any provider call, and `status` shows the same check.

**Rejected:** verifying a credential by calling the provider (shape only), and
tight patterns for formats a vendor does not document.

**Do not undo:** never print a value in a problem message, only its name,
expected shape and length. Do not move keys between `.env` (goes to the
server) and `.env.local` (never leaves the machine).
