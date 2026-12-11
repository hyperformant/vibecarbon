/**
 * Carbon8 Remove Command
 *
 * Mirrors `add`: interactive-by-default, single-dash flags, variadic
 * positional. Bare `carbon8 remove` prompts for which feature to
 * remove. Service data (volumes, databases) is preserved — only
 * deployment configs (Docker / k8s manifests) get removed.
 *
 * Form rule: carbon8 uses single-dash flags only. See
 * memory:feedback_cli_single_dash_flags.
 */

import { existsSync, readdirSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';
import {
  ADDON_ENABLED_KEYS,
  fetchServiceManifest,
  loadManifest,
  removeFromBaseKustomization,
} from './add.js';
import { addonUpgradeEntries, isContainedRelPath } from './lib/addon-upgrade-files.js';
import { exitCancelled } from './lib/cli/exit-guard.js';
import { formatCommandNote } from './lib/cli/help.js';
import { introCommand } from './lib/cli/intro.js';
import { parseFlagsOrExit } from './lib/cli/parse-flags.js';
import { spinner } from './lib/cli/progress.js';
import { requireTTYOrFlags } from './lib/cli/tty-guard.js';
import { c } from './lib/colors.js';
import { runCommand } from './lib/command.js';
import { updateProjectConfig } from './lib/config.js';
import { setEnvVar } from './lib/project.js';
import { assertInProjectDir } from './lib/project-guard.js';
import { symlinkedComponent } from './lib/project-write-guard.js';
import { templatePathFor } from './lib/template-paths.js';

const CLI_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICES_DIR = join(CLI_ROOT, 'services');
const TEMPLATE_DIR = join(CLI_ROOT, 'carbon');

// ============================================================================
// COMMAND SPEC — single source of truth for argv parsing AND help output.
// ============================================================================

/** @type {import('./lib/cli/parse-flags.js').CommandSpec & { summary?: string, examples?: Array<{ command: string, description?: string }> }} */
const SPEC = {
  name: 'remove',
  summary: 'Remove features from a project',
  positional: [
    {
      name: 'features',
      variadic: true,
      optional: true,
      description: 'One or more features to remove (skips the prompt)',
    },
  ],
  flags: [
    { name: 'h', boolean: true, description: 'Show this help' },
    { name: 'v', boolean: true, description: 'Show version' },
    { name: 'y', boolean: true, description: 'Skip confirmation prompts' },
    { name: 'force', boolean: true, description: 'Skip confirmation prompt (alias for -y)' },
    {
      name: 'online',
      boolean: true,
      description: 'Fetch the latest service definitions from GitHub instead of the packaged copy',
    },
  ],
  examples: [
    { command: 'carbon8 remove', description: 'prompts for a feature to remove' },
    { command: 'carbon8 remove redis', description: 'remove a specific feature' },
    { command: 'carbon8 remove redis -force', description: 'remove without confirmation' },
  ],
};

// ============================================================================
// FILE REMOVAL
// ============================================================================

function removeFile(filePath) {
  if (existsSync(filePath)) {
    try {
      unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Remove `relDir` and each parent up to (not including) the shared `prefix`
 * while they are empty.
 */
function pruneEmptyDirs(root, relDir, prefix) {
  let dir = relDir;
  while (`${dir}/`.startsWith(prefix) && `${dir}/` !== prefix) {
    const full = join(root, dir);
    try {
      if (readdirSync(full).length > 0) return;
      rmdirSync(full);
    } catch {
      return;
    }
    dir = posix.dirname(dir);
  }
}

function removeDirectory(dirPath) {
  if (existsSync(dirPath)) {
    try {
      rmSync(dirPath, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// ============================================================================
// REMOVE SERVICE
// ============================================================================

/**
 * The add-on's manifest, which names the files to remove. A failed -online
 * fetch falls back to the packaged copy, as `add` does. With neither it is
 * null and nothing is guessed: a guessed path can be one the template owns
 * (k8s/base/redis/ is built in on k8s).
 * @param {string} serviceName
 * @param {boolean} offline
 */
export async function readServiceManifest(serviceName, offline) {
  try {
    return await fetchServiceManifest(serviceName, offline);
  } catch (error) {
    if (offline) return null;
    p.log.warn(`Could not fetch service manifest: ${error.message}`);
  }
  try {
    return await fetchServiceManifest(serviceName, true);
  } catch {
    return null;
  }
}

async function removeService(serviceName, options) {
  const { force } = options;
  // Default to the packaged service definitions (mirrors `add`); `-online`
  // opts into fetching the latest from GitHub.
  const offline = !options.online;

  const projectManifest = loadManifest();

  // Check if service is installed
  if (!projectManifest.services?.[serviceName]) {
    p.log.warn(`Service "${serviceName}" is not installed in this project.`);
    return false;
  }

  const serviceManifest = await readServiceManifest(serviceName, offline);
  if (!serviceManifest) {
    p.log.error(
      `Nothing was removed: this carbon8 does not know which files "${serviceName}" owns.`,
    );
    p.log.info(`delete its files by hand, then drop services.${serviceName} from .carbon8.json`);
    return false;
  }

  // Confirm removal
  if (!force) {
    const confirm = await p.confirm({
      message: `Remove ${serviceManifest.name} from this project?`,
      initialValue: false,
    });

    if (!confirm) {
      p.log.info('Removal cancelled.');
      return false;
    }
  }

  const s = spinner();
  s.start(`Removing ${serviceManifest.name}...`);

  // Try to stop the service's containers first
  const composeFile = `docker-compose.${serviceName}.yml`;
  if (existsSync(join(process.cwd(), composeFile))) {
    runCommand(
      ['docker', 'compose', '-f', 'docker-compose.yml', '-f', composeFile, 'stop', serviceName],
      {
        stdio: 'ignore',
        ignoreError: true,
      },
    );
  }

  // Remove files based on manifest mappings. A directory the add-on owns
  // alone (k8s/base/<name>/) goes whole. A directory it shares with the
  // template (observability maps `volumes/` onto the project's `volumes/`,
  // which holds the db and traefik files) loses only the files the add-on
  // ships, then any directory that leaves empty. The checksums `add`
  // recorded for what is removed go with it.
  const cwd = process.cwd();
  const shipped = addonUpgradeEntries({
    installed: [serviceName],
    servicesDir: SERVICES_DIR,
    projectRoot: cwd,
  }).map((e) => e.relPath);
  const droppedChecksums = [];
  const skipped = [];
  // A path through a symlink is never deleted (the delete would land where
  // the link points), and a file the template itself ships stays (none does
  // today, but an add-on that maps a whole directory may come to share a
  // path with it): both are left, the symlinked ones with a warning.
  const throughLink = (rel) => {
    const link = symlinkedComponent(cwd, rel.replace(/\/$/, ''));
    if (link) skipped.push(`${rel}: ${link} is a symlink, and remove never deletes through one`);
    return Boolean(link);
  };
  const templateShips = (rel) => existsSync(join(TEMPLATE_DIR, templatePathFor(rel)));
  const removeOne = (rel) => {
    if (templateShips(rel) || throughLink(rel)) return false;
    removeFile(join(cwd, rel));
    return true;
  };
  for (const [src, dest] of Object.entries(serviceManifest.files || {})) {
    if (!isContainedRelPath(dest)) continue;
    if (!src.endsWith('/')) {
      const rel = posix.normalize(dest);
      if (removeOne(rel)) droppedChecksums.push((key) => key === rel);
      continue;
    }
    const prefix = `${posix.normalize(dest).replace(/\/$/, '')}/`;
    if (!existsSync(join(TEMPLATE_DIR, dest))) {
      if (throughLink(prefix)) continue;
      removeDirectory(join(cwd, dest));
      droppedChecksums.push((key) => key.startsWith(prefix));
      continue;
    }
    const removed = shipped.filter((rel) => rel.startsWith(prefix)).filter(removeOne);
    for (const rel of removed) pruneEmptyDirs(cwd, posix.dirname(rel), prefix);
    const set = new Set(removed);
    droppedChecksums.push((key) => set.has(key));
  }

  // Remove from kustomization.yaml
  if (serviceManifest.kustomization?.entry) {
    removeFromBaseKustomization(serviceManifest.kustomization.entry);
  }

  // Switch the add-on off for the app server. An explicit false, never a
  // dropped line: the next deploy then overwrites the true the environment
  // holds, so the admin pages stop linking to a panel that is gone.
  if (ADDON_ENABLED_KEYS[serviceName]) setEnvVar(ADDON_ENABLED_KEYS[serviceName], 'false');

  // Update project manifest
  delete projectManifest.services[serviceName];
  updateProjectConfig((config) => {
    if (config.services) delete config.services[serviceName];
    if (config.fileChecksums) {
      for (const key of Object.keys(config.fileChecksums)) {
        if (droppedChecksums.some((drop) => drop(key))) delete config.fileChecksums[key];
      }
    }
  });

  s.stop(`${serviceManifest.name} removed successfully`);
  for (const why of skipped) p.log.warn(`Skipped ${why}.`);

  p.note(
    [
      `- All ${serviceManifest.name} deployment configs have been removed`,
      `- Service data (volumes, database) was NOT deleted`,
      `- To fully remove data: docker volume rm <project>-${serviceName}_data`,
    ].join('\n'),
    'Cleanup Notes',
  );

  return true;
}

// ============================================================================
// MAIN
// ============================================================================

async function main(cliArgs) {
  const { values, positional, handled } = parseFlagsOrExit(cliArgs, SPEC);
  if (handled) return;

  // Detect project
  const projectConfig = assertInProjectDir();

  // Resolve which services to remove. Positional list wins; otherwise
  // prompt on TTY, fail off-TTY with the canonical message.
  /** @type {string[]} */
  const seedServices = /** @type {string[]|undefined} */ (positional.features || []).map((s) =>
    s.toLowerCase(),
  );

  if (seedServices.length === 0) {
    requireTTYOrFlags({
      requirements: [
        {
          flag: 'features',
          description: 'name a feature to remove',
          satisfied: false,
        },
      ],
    });
  }

  introCommand('remove');

  /** @type {string[]} */
  let services = seedServices;
  if (services.length === 0) {
    // Pick from features actually present in this project's manifest.
    const installed = Object.keys(projectConfig?.services || {});
    if (installed.length === 0) {
      p.log.error('No features installed in this project.');
      p.log.info(`Add one with ${c.info('carbon8 add <feature>')}.`);
      process.exit(1);
    }
    const choice = await p.select({
      message: 'Which feature do you want to remove?',
      options: installed.map((name) => ({ value: name, label: name })),
    });
    if (p.isCancel(choice)) {
      exitCancelled();
    }
    services = [/** @type {string} */ (choice)];
  }

  // -y and -force are synonymous: both skip the confirmation prompt.
  const force = !!values.y || !!values.force;

  let success = true;
  for (const serviceName of services) {
    const result = await removeService(serviceName, {
      force,
      online: !!values.online,
    });
    if (!result) {
      success = false;
    }
  }

  if (success) {
    p.note(
      formatCommandNote(['# Restart services to apply changes:', 'carbon8 down && carbon8 up']),
      'Next steps',
    );
    p.outro('Services removed successfully!');
  } else {
    p.outro('Some services could not be removed.');
    process.exit(1);
  }
}

export async function run(args) {
  await main(args);
}

// ============================================================================
// EXPORTS FOR TESTING
// ============================================================================

export { SPEC };
