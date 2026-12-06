/**
 * Every version of the CI workflows `carbon8 configure cicd` has installed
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
 */

import { hashContent } from './checksum.js';

/** @type {Readonly<Record<string, Set<string>>>} */
export const SHIPPED_WORKFLOWS = Object.freeze({
  '.github/workflows/carbon8-build.yml': new Set([
    'sha256:aacf3951c389427d2680f924170968e45542f5af10ba29a50ba1793e7d171a2c', // 32afb12d 2026-08-22
    'sha256:db1ef1a0d7451cf32acbf109ef1b42472bb98418a0a7a811d2d4818c3be08e01', // 075a91df 2026-08-23
    'sha256:3e4bb3db0a846b59189bdf4413ddb44c574bac797a057ba3010ee7f1166339c2', // 0e327785 2026-10-16
    'sha256:7eb99729d68fcf9157bda67ff2db835727e2767fbd12f4295b216d7f651690f6', // the carbon8/deploy branch 2026-11-30
    'sha256:2208028de6ff754496543ed0c41f56f47431e699a5c0cd4e9335585b21d4c075', // job-level cancel, fails a stuck move 2026-11-30
    'sha256:34b6fea5fbc822f2617051c8f1a95607b0b786d92f919cbadf2f5d22a6722705', // the top comment says what a queued move does 2026-11-30
    'sha256:3f95c698fe31a9dcb15d698e13b2c42538148b95eceb9c5433097dcf6accea0d', // deploy-branch pushes with the main-only key 2026-12-01
    'sha256:f8617883e836bd21324728d9f47faee64b62a2dddcc77aecb56edb0576910a71', // deploy-branch runs only where configure cicd set CARBON8_GITOPS 2026-12-01
    'sha256:631d5230ab9ea8e189357e88d7a22726a096c204f82c3c503ca68da7d6325efe', // no per-environment build args 2026-12-02
    'sha256:c69ca2b9e1a67bc47d1cc0a42e009d78de632d89973a17f1ccf9d4d3a12d3b22', // renamed to carbon8-build.yml 2026-12-06
  ]),
});

/**
 * Whether `content` is, byte for byte, a version of the CI workflow at `rel`
 * that `configure cicd` installed (SHIPPED_WORKFLOWS).
 *
 * @param {string} rel - project-relative path
 * @param {string} content
 * @returns {boolean}
 */
export function isShippedWorkflow(rel, content) {
  return Object.hasOwn(SHIPPED_WORKFLOWS, rel) && SHIPPED_WORKFLOWS[rel].has(hashContent(content));
}
