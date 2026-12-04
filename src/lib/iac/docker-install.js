/**
 * The one Docker install every compose server runs, on every provider: plain
 * Ubuntu 26.04 plus the latest Docker from Docker's stable apt repo, spliced
 * into the shared cloud-init's `runcmd:`. Not a provider's prebuilt image:
 * layer-delta-remote.sh's `docker save --platform` needs Docker 28+, and
 * Hetzner's `docker-ce` image shipped 27.5.1. No version pin, so a security
 * fix needs no CLI release (tests/unit/iac/docker-install-census.test.ts).
 * /etc/docker/daemon.json is written earlier in write_files
 * (tests/unit/iac/docker-daemon-config-census.test.ts). The apt update reads
 * only Docker's source with post-update hooks silenced; a missing package
 * falls back to a full update (aptInstallOrRefresh).
 * ASCII-only: DigitalOcean and Scaleway user data must be pure ASCII.
 */
import { aptInstallOrRefresh, aptQuietUpdate } from '../deploy/apt.js';

export const DOCKER_PACKAGES = Object.freeze([
  'docker-ce',
  'docker-ce-cli',
  'containerd.io',
  'docker-buildx-plugin',
  'docker-compose-plugin',
]);

export const DOCKER_SOURCE_ONLY =
  '-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/docker.list -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0';

// Idempotent / safe to re-run: `install -m` re-applies the same mode, the curl
// step overwrites the keyring with identical bytes, and installing an already
// package already at its newest version is a no-op.
const DOCKER_INSTALL_RUNCMD = [
  "  - [sh, -c, 'install -m 0755 -d /etc/apt/keyrings']",
  "  - [sh, -c, 'curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc']",
  "  - [sh, -c, 'chmod a+r /etc/apt/keyrings/docker.asc']",
  '  - [sh, -c, \'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | tee /etc/apt/sources.list.d/docker.list > /dev/null\']',
  // Lock timeout, not bare apt-get: runcmd runs while unattended-upgrades is
  // still holding dpkg's lock-frontend on first boot, and apt's default is to
  // fail on contention rather than wait. See src/lib/deploy/apt.js.
  `  - [sh, -c, '${aptQuietUpdate(DOCKER_SOURCE_ONLY)}']`,
  `  - [sh, -c, '${aptInstallOrRefresh(DOCKER_PACKAGES.join(' '))}']`,
].join('\n');

/**
 * Splice the Docker install into the shared compose cloud-init's `runcmd:`
 * list, immediately after the `runcmd:` key, so it runs BEFORE the shared
 * file's own `systemctl enable --now docker`. Throws if the anchor is gone: a
 * silent no-op would ship a server that fails at the first `docker compose up`.
 * @param {string} sharedYaml - carbon/cloud-init/docker-ce-setup.yaml, rendered
 * @returns {string}
 */
export function spliceDockerInstall(sharedYaml) {
  const anchor = '\nruncmd:\n';
  const idx = sharedYaml.indexOf(anchor);
  if (idx === -1) {
    throw new Error(
      'spliceDockerInstall: `runcmd:` block not found in shared cloud-init ' +
        '(carbon/cloud-init/docker-ce-setup.yaml), file shape changed, update the splice anchor',
    );
  }
  const insertAt = idx + anchor.length;
  return `${sharedYaml.slice(0, insertAt)}${DOCKER_INSTALL_RUNCMD}\n${sharedYaml.slice(insertAt)}`;
}
