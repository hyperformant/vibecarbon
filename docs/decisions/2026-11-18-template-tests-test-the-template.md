# 2026-11-18: Template tests test the template

Twelve files under `tests/unit/template/` re-implemented template logic inside
the test and tested that copy. Their cases now run against the real modules
under `carbon/tests/`, and the copies are deleted. Several copies asserted
behaviour the template does not have (plan names and prices, trust in a
forwarded-IP header the real code refuses).

**Do not undo:** a template test imports the module it tests.
