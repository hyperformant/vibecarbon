/**
 * Target CPU architecture for every image vibecarbon builds and every server it
 * provisions: amd64 only. Every `docker build` in the deploy path passes
 * {@link PLATFORM_BUILD_FLAG}: an operator's host architecture would otherwise
 * leak into the image, and server-side builds keep producing amd64 if a server
 * ever is not. ARM server types are refused by `BaseProvider.isArmServerType` /
 * `BaseProvider.assertAmd64ServerType`.
 *
 * The one arm64 image is the db image (docker/postgres-walg), built so local
 * `vibecarbon up` on Apple Silicon runs Postgres natively. No server pulls it.
 * Why: docs/decisions/2026-07-30-amd64-is-the-one-server-and-image-architecture.md
 */

/** Docker platform string every vibecarbon image is built for. */
export const TARGET_PLATFORM = 'linux/amd64';

/** `docker build` flag form of {@link TARGET_PLATFORM}. */
export const PLATFORM_BUILD_FLAG = `--platform=${TARGET_PLATFORM}`;

/**
 * The binfmt installer the hint below tells an operator to run, pinned by tag
 * and multi-arch index digest like every other image ref
 * (tests/unit/deploy/image-digest-census.test.ts); mirrored in
 * .github/image-pins/Dockerfile so Dependabot proposes its bumps.
 */
export const BINFMT_IMAGE =
  'tonistiigi/binfmt:qemu-v10.2.3@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0';

/**
 * Appended to every build-failure message raised by a pinned build.
 *
 * Pinning the platform turns "silently built the wrong architecture" into a
 * loud build failure — the intended trade. But on an arm64 host without
 * binfmt/QEMU registered, BuildKit's failure is cryptic (`exec /bin/sh: exec
 * format error`, or `no match for platform in manifest`), and an operator has
 * no way to connect that to a flag they never passed. This hint does.
 */
export const AMD64_BUILD_HINT =
  `Builds are pinned to ${TARGET_PLATFORM}, vibecarbon is x86-64 only. ` +
  `If you are building on an arm64 machine (e.g. Apple Silicon) and the failure ` +
  `looks like "exec format error" or "no match for platform", Docker needs amd64 ` +
  `emulation: Docker Desktop ships it, and on Linux you can register it with ` +
  `\`docker run --privileged --rm ${BINFMT_IMAGE} --install amd64\`.`;
