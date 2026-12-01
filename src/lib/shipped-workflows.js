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
 * commit that shipped it. The retired deploy.yml left the template, and its
 * versions with it: upgrade no longer ships one to replace a copy with.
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
