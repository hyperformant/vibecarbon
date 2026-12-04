# 2026-09-12: The template's `.gitignore` ships as `_gitignore` (#79)

**Why:** npm strips `.gitignore` from every tarball, so `vibecarbon create`
from npm had been broken since the first public release. Every test ran from
the checkout.

**Do not undo:** do not rename `carbon/_gitignore` back, and do not drop the
tests that run the real tarball.
