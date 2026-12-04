# 2026-10-31: The k8s-ha standby copies the primary's image (#238)

A short-lived relay carries the image over the tunnel, and both sides check
the digest.

**Accepted risk:** the relay is unauthenticated for the length of the copy. It
admits one address and is deleted afterward either way.
