# 2026-10-31: The app image travels as a layer delta (#241)

The app builds from the published runtime base. The operator sends only the
layers the target lacks. Compose and k8s share that one path. On k8s the image
goes once to the master's registry and every node pulls from there.

**Why:** a first deploy sends 0.3 MB instead of 145 MB. A code-only change
sends about 10 KB.

**Do not undo:** no whole-image uploads, no per-node sideload, no build on a
server (except direct mode, when the operator has no Docker).

**Guard:** `tests/unit/deploy/image-delivery-census.test.ts`.
