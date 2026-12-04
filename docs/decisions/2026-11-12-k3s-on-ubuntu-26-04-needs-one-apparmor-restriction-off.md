# 2026-11-12: k3s on Ubuntu 26.04 needs one AppArmor restriction off (#425)

**Why:** on the 7.0 kernel every signal inside a k3s container is denied, so
the database never becomes ready.

**Do not undo:** remove it only when the bundled k3s carries the upstream fix
(containerd/containerd#14485, k3s-io/k3s#13625). It is not leftover tuning.
