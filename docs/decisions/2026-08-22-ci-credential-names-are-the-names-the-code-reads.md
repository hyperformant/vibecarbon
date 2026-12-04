# 2026-08-22: CI credential names are the names the code reads

The workflow rename map was deleted. A secret's name is the environment
variable name.

**Why:** three naming styles and 32 renaming expressions in one workflow. A
wrong row authenticates as nobody and fails far from the cause.

**Do not undo:** do not add a translation layer between stored secrets and the
names `src/` reads.
