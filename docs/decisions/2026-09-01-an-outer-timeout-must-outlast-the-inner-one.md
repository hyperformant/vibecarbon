# 2026-09-01: An outer timeout must outlast the inner one (#46)

**Why:** a 120 s ssh timeout killed a package install that was inside apt's
300 s lock wait. This was the third case of an outer bound shorter than the
work inside it.
