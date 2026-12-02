/**
 * Every version of the CI workflows `vibecarbon configure cicd` has installed
 * (src/lib/ci-setup.js), by checksum of its bytes.
 *
 * configure copies these from the template as they are, and until it
 * recorded their checksums it left no record of them: to upgrade, such a
 * workflow looked the same as one the user wrote. A copy listed here is the
 * CLI's own, byte for byte, so upgrade replaces it; anything else is offered
 * for review, never replaced. A version older than the public history
 * (before 2026-08-22) is not listed, so it is offered for review too.
 *
 * The list only grows. When carbon/.github/workflows/<file> changes, add the
 * new checksum (tests/unit/lib/shipped-workflows.test.ts names it); that test
 * also checks every version in git history is here. Each line names the
 * commit that shipped it.
 *
 * The retired deploy.yml left the template in 1e2bc176, and upgrade ships no
 * copy to replace one with. Its versions are in RETIRED_WORKFLOWS instead, so
 * upgrade can tell the CLI's own copy (removed) from one the user changed
 * (left, with a warning).
 */

import { hashContent } from './checksum.js';

/** @type {Readonly<Record<string, Set<string>>>} */
export const SHIPPED_WORKFLOWS = Object.freeze({
  '.github/workflows/vibecarbon-build.yml': new Set([
    'sha256:aacf3951c389427d2680f924170968e45542f5af10ba29a50ba1793e7d171a2c', // 32afb12d 2026-08-22
    'sha256:db1ef1a0d7451cf32acbf109ef1b42472bb98418a0a7a811d2d4818c3be08e01', // 075a91df 2026-08-23
    'sha256:3e4bb3db0a846b59189bdf4413ddb44c574bac797a057ba3010ee7f1166339c2', // 0e327785 2026-10-16
    'sha256:7eb99729d68fcf9157bda67ff2db835727e2767fbd12f4295b216d7f651690f6', // the vibecarbon/deploy branch 2026-11-30
    'sha256:2208028de6ff754496543ed0c41f56f47431e699a5c0cd4e9335585b21d4c075', // job-level cancel, fails a stuck move 2026-11-30
    'sha256:34b6fea5fbc822f2617051c8f1a95607b0b786d92f919cbadf2f5d22a6722705', // the top comment says what a queued move does 2026-11-30
    'sha256:3f95c698fe31a9dcb15d698e13b2c42538148b95eceb9c5433097dcf6accea0d', // deploy-branch pushes with the main-only key 2026-12-01
    'sha256:f8617883e836bd21324728d9f47faee64b62a2dddcc77aecb56edb0576910a71', // deploy-branch runs only where configure cicd set VIBECARBON_GITOPS 2026-12-01
    'sha256:631d5230ab9ea8e189357e88d7a22726a096c204f82c3c503ca68da7d6325efe', // no per-environment build args 2026-12-02
  ]),
});

/**
 * Every version of a template test that `create` copied before upgrade
 * shipped it, by checksum of its bytes: the same gap as the workflows above.
 * Until tests/structural/security-invariants.test.ts became safe to upgrade
 * (src/lib/upgrade-policy.js), create recorded no checksum for it, so a
 * project's untouched copy looked like one the user edited, and `upgrade -y`
 * would leave the old test, which fails beside an add-on's new workload
 * declaration. A copy listed here is the CLI's to replace.
 *
 * The list is closed: every project created since records the checksum.
 * tests/unit/lib/shipped-workflows.test.ts checks it against git history up
 * to 37bce2b8, the last template without that record.
 *
 * @type {Readonly<Record<string, Set<string>>>}
 */
export const SHIPPED_UNRECORDED_TESTS = Object.freeze({
  'tests/structural/security-invariants.test.ts': new Set([
    'sha256:dd6f2512b6b64ffe96be181b898a76678af4e3196983c536f216589be68ea088', // 32afb12d 2026-08-22
    'sha256:4982ffa0bdde222c3937af6add608dcb47503792c0ec4af14b23073b4daefd28', // 0e327785 2026-10-16
    'sha256:e187f837a5f6be4b2bd43803b374c166fb3aebf8ac44c5db12c616edfc5e78f0', // f5559bfd 2026-10-31
    'sha256:c48b7c97795d0ad23a8243d5ca819be747254150640198018852fda2e1ef1860', // c30d120c 2026-11-04
    'sha256:898c17d3a6e0868626984f38379c39e50cc50c7a4fdc7c6c2312afc21b8a55a9', // 3a000149 2026-11-07
  ]),
});

/**
 * Whether `content` is, byte for byte, a version of the file at `rel` the
 * CLI put there without recording its checksum: a CI workflow `configure
 * cicd` installed, or a template test `create` copied before upgrade
 * shipped it.
 *
 * @param {string} rel - project-relative path
 * @param {string} content
 * @returns {boolean}
 */
export function isShippedWorkflow(rel, content) {
  const hash = hashContent(content);
  return [SHIPPED_WORKFLOWS, SHIPPED_UNRECORDED_TESTS].some(
    (shipped) => Object.hasOwn(shipped, rel) && shipped[rel].has(hash),
  );
}

/**
 * Every version of a workflow `configure cicd` once installed and the
 * template no longer ships, by checksum of its bytes: the push-model
 * deploy.yml, which reached the cluster with a cluster-admin kubeconfig
 * copied to GitHub (KUBECONFIG_B64). Nothing dispatches it now. FROZEN: every
 * version git history holds, from the first public release to the commit
 * that deleted it (1e2bc176); tests/unit/lib/retired-workflows.test.ts checks
 * the list against git.
 *
 * @type {Readonly<Record<string, Set<string>>>}
 */
export const RETIRED_WORKFLOWS = Object.freeze({
  '.github/workflows/deploy.yml': new Set([
    'sha256:2f59f94f11f366957032fbf4636156deae3c3599f1e0153aa0c8a02417a324c1', // 32afb12d 2026-08-22
    'sha256:0636f8fa49454f2d5e3491b687e2aafce71f913eb0fb5119e6bc46c5479ab77f', // 0e327785 2026-10-16
    'sha256:1045bc70b087f558e9f175933851c55d21b0753c64904478ac227e8e7f95ded6', // 717211ef 2026-10-25
    'sha256:c72c72b061d150567b56909e62de48d8e6fe7937f9e71c25985278412f9f1b80', // 4b02b38d 2026-10-31
    'sha256:fef2a96de38886695f09c41fa428c3a50538a136c6742602ae251f8c8b3d8fa7', // 63717682 2026-10-31
    'sha256:113b978f395f9f3d25fe0bf05e68a516c209f0188799190788d33a3356ec900d', // 8b3c41f7 2026-10-31
    'sha256:71cb087ff29aeb895fad83cfeebe44c906ab3715721cf3168683fcbcc3096c5a', // 5fc64d50 2026-11-03
    'sha256:1dc39ea7147a907fc8cf609cf90f8ab0e5a4413dc5022ad1fadeedc40ca737e1', // 40da6610 2026-11-03
    'sha256:3edc8a775e4b0526eab0075105905099184c4de03be4099eea05b7a906a13942', // c30d120c 2026-11-04
    'sha256:3c425d630a708f693e4f5cefd3af00c32eec0a6885f5ed6467f91329a85708cd', // 14c0895e 2026-11-05
    'sha256:b0d6155104c520cb74de2524dcb5529dded5ec970e5d79119652d0d2c98a2064', // 3a000149 2026-11-07
    'sha256:1a31feb601f9d518b1845b4f540d4bb8b0cc5715d3b6681e65376c1dabc1ccad', // 12c76b22 2026-11-12
    'sha256:42c70cbe1ddbc83c84c8a39bd8b542c1455be5fb6b25bb392dc70484a89c42ff', // e237e3ea 2026-11-12
    'sha256:bd2626fb4a5a1a39b29cb23383a8fa24c9eb61541bcf2eeb6010e037f33bde3b', // 72e026c0 2026-11-14, v0.54.1
    'sha256:d32466c1cfdb312c6556c6b5f974ba8e00d21d27d0d40c8ba440c4a6600d8917', // 6095af55 2026-11-16
  ]),
});

/**
 * Whether `content` is, byte for byte, a version of the retired workflow at
 * `rel` that `configure cicd` installed (RETIRED_WORKFLOWS), or one with
 * CRLF line endings: a Windows checkout with core.autocrlf writes the same
 * file that way.
 *
 * @param {string} rel - project-relative path
 * @param {string} content
 * @returns {boolean}
 */
export function isRetiredWorkflow(rel, content) {
  if (!Object.hasOwn(RETIRED_WORKFLOWS, rel)) return false;
  const versions = RETIRED_WORKFLOWS[rel];
  return (
    versions.has(hashContent(content)) || versions.has(hashContent(content.replace(/\r\n/g, '\n')))
  );
}
