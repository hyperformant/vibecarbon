#!/usr/bin/env node
/**
 * Emit the ghcr mirror matrix as JSON, one {src, dst, digest} entry per
 * `MIRRORED_IMAGES` image (src/lib/images.js): `src` the upstream ref, `dst`
 * the pushed tag, `digest` the pinned linux/amd64 manifest (the one every
 * deployed ref carries), `index` the upstream index it is read from, or ''
 * for the tag. Fed straight into `strategy.matrix.include` by the
 * `mirror-matrix` job in .github/workflows/publish-images.yml. A script, not
 * a grep: a list of tuples needs one pattern each, and a pattern matching
 * nothing writes an empty ref instead of failing. Importing images.js leaves
 * nothing to drift, and tests/unit/deploy/k8s-image-mirrors.test.ts runs
 * this exact program. Usage: node scripts/mirror-matrix.mjs
 */
import { k8sMirrorTagRef, MIRRORED_IMAGES, upstreamRef } from '../src/lib/images.js';

const matrix = MIRRORED_IMAGES.map((image) => ({
  src: upstreamRef(image),
  dst: k8sMirrorTagRef(image),
  digest: image.digest,
  index: image.index ?? '',
}));

// Single line: the workflow assigns this to a $GITHUB_OUTPUT value, and
// GITHUB_OUTPUT is line-oriented — a pretty-printed blob would need heredoc
// delimiters for no benefit.
process.stdout.write(`${JSON.stringify(matrix)}\n`);
