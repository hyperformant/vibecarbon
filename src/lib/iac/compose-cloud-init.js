/**
 * The compose tiers' boot user-data: the shared cloud-init
 * (carbon/cloud-init/docker-ce-setup.yaml) with the boot image pull's list
 * filled from src/lib/images.js and the Docker install spliced in
 * (./docker-install.js). loadComposeUserData() is what all five compose
 * programs and the providers' getComposeUserData (the scale path) send, so no
 * server boots with the placeholder or without Docker. DigitalOcean and
 * Scaleway put their own ASCII step on top (providers/cloud-init-ascii.js).
 *
 * Changing this output never replaces an existing server: every server
 * resource ignores changes to its user data (serverResourceOptions).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerSocketProxyImageRef, resolveDbImage, traefikImageRef } from '../images.js';
import { spliceDockerInstall } from './docker-install.js';

const CLOUD_INIT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../carbon/cloud-init/docker-ce-setup.yaml',
);

/** The token docker-ce-setup.yaml's boot-pull.sh carries for its image list. */
export const BOOT_PULL_PLACEHOLDER = '__VIBECARBON_BOOT_PULL_IMAGES__';

/**
 * The pinned core images a compose server pulls at boot: the db image and the
 * traefik and docker-socket-proxy mirrors, the same refs the compose files
 * run (the db through DB_IMAGE:DB_IMAGE_TAG in the server .env). Add-ons are
 * not here: they start in the background after the deploy (addon-start.js).
 * @returns {string[]}
 */
export function bootPullImages() {
  // resolveDbImage, not the pinned ref: the deploy runs the VIBECARBON_DB_IMAGE
  // override when set, and the boot pull must fetch that image (quietly: the
  // deploy bundle already warned).
  return [resolveDbImage({ warn: () => {} }).ref, traefikImageRef(), dockerSocketProxyImageRef()];
}

/** Fill the boot pull's image list in the shared cloud-init text. */
function renderComposeCloudInit(sharedYaml) {
  if (!sharedYaml.includes(BOOT_PULL_PLACEHOLDER)) {
    throw new Error(
      `renderComposeCloudInit: ${BOOT_PULL_PLACEHOLDER} not found in the shared cloud-init ` +
        '(carbon/cloud-init/docker-ce-setup.yaml), file shape changed',
    );
  }
  return sharedYaml.replaceAll(BOOT_PULL_PLACEHOLDER, bootPullImages().join(' '));
}

/** The shared compose cloud-init, rendered, before the Docker install. */
export function loadComposeCloudInit() {
  return renderComposeCloudInit(readFileSync(CLOUD_INIT_PATH, 'utf-8'));
}

/**
 * A compose server's boot user-data, raw (a provider's base64 leg is applied
 * at its wire boundary): the one text behind each compose program and each
 * provider's getComposeUserData.
 * @returns {string}
 */
export function loadComposeUserData() {
  return spliceDockerInstall(loadComposeCloudInit());
}
