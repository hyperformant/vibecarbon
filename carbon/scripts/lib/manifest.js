/**
 * Shared manifest utilities for Vibecarbon scripts
 * Reads .vibecarbon.json to determine which services are enabled
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Load the vibecarbon manifest from the current directory
 * @returns {Object} The manifest object with version and services
 */
export function loadManifest() {
  const path = join(process.cwd(), '.vibecarbon.json');
  if (!existsSync(path)) {
    return { version: '1', services: {} };
  }
  return JSON.parse(readFileSync(path, 'utf-8'));
}

/**
 * Get list of enabled service names from manifest
 * Supports both "services" (new) and "features" (legacy) keys
 * @param {Object} manifest - The vibecarbon manifest
 * @returns {string[]} Array of service names
 */
export function getEnabledServices(manifest) {
  // Support both "services" (new) and "features" (legacy)
  const services = manifest.services || manifest.features || {};
  return Object.keys(services);
}

/**
 * Discover all optional service compose files in the project directory
 * Excludes core files (prod, override, ha-*) and service-specific overrides
 * @returns {string[]} Array of optional service compose file names
 */
export function discoverOptionalServices() {
  const cwd = process.cwd();
  const corePatterns = [
    'docker-compose.yml',
    'docker-compose.prod.yml',
    'docker-compose.override.yml',
    /^docker-compose\.ha-.*\.yml$/,
    /^docker-compose\..*\.override\.yml$/, // Service-specific overrides (handled separately)
    /^docker-compose\..*\.prod\.yml$/, // Service-specific prod configs (use --prod flag)
  ];

  const files = readdirSync(cwd).filter((file) => {
    if (!file.startsWith('docker-compose.') || !file.endsWith('.yml')) {
      return false;
    }
    // Exclude core patterns
    for (const pattern of corePatterns) {
      if (typeof pattern === 'string' && file === pattern) return false;
      if (pattern instanceof RegExp && pattern.test(file)) return false;
    }
    return true;
  });

  return files;
}

/**
 * Get list of Docker Compose files to use based on enabled services
 * @param {Object} manifest - The vibecarbon manifest
 * @param {Object} options - Options for file selection
 * @param {boolean} options.prod - Include production overlay
 * @param {boolean} options.all - Include all optional services (ignores manifest)
 * @returns {string[]} Array of compose file paths
 */
export function getComposeFiles(manifest, options = {}) {
  const files = ['docker-compose.yml'];
  const cwd = process.cwd();

  if (options.prod) {
    files.push('docker-compose.prod.yml');
  }

  // Collect service files (either from --all discovery or manifest)
  let serviceFiles = [];
  if (options.all) {
    serviceFiles = discoverOptionalServices();
  } else {
    for (const service of getEnabledServices(manifest)) {
      const serviceFile = `docker-compose.${service}.yml`;
      if (existsSync(join(cwd, serviceFile))) {
        serviceFiles.push(serviceFile);
      }
    }
  }

  // Add each service file, followed by its environment-specific override
  for (const serviceFile of serviceFiles) {
    files.push(serviceFile);

    if (options.prod) {
      // In prod mode, check for service-specific prod file
      // e.g., docker-compose.observability.yml -> docker-compose.observability.prod.yml
      const prodFile = serviceFile.replace('.yml', '.prod.yml');
      if (existsSync(join(cwd, prodFile))) {
        files.push(prodFile);
      }
    } else {
      // In dev mode, check for service-specific override file
      // e.g., docker-compose.observability.yml -> docker-compose.observability.override.yml
      const overrideFile = serviceFile.replace('.yml', '.override.yml');
      if (existsSync(join(cwd, overrideFile))) {
        files.push(overrideFile);
      }
    }
  }

  // In dev mode, include the main override file LAST so it can override
  // service-specific compose files with dev passwords/config
  if (!options.prod && existsSync(join(cwd, 'docker-compose.override.yml'))) {
    files.push('docker-compose.override.yml');
  }

  return files;
}

/**
 * Check if a specific service is enabled
 * @param {Object} manifest - The vibecarbon manifest
 * @param {string} serviceName - Name of the service to check
 * @returns {boolean} True if service is enabled
 */
export function isServiceEnabled(manifest, serviceName) {
  const services = manifest.services || manifest.features || {};
  return Boolean(services[serviceName]);
}

/**
 * Build the arguments `docker` runs a compose action with, one array element
 * per argument. The scripts hand them to `execFileSync('docker', ...)`, never
 * to a shell: a compose file name is whatever sits in the project directory,
 * and a name like `docker-compose.a$(id).yml` has to reach docker as that one
 * literal argument, not as a command line a shell expands.
 *
 * @param {string[]} action - The compose action and its flags, e.g. ['up', '-d', '--wait']
 * @param {Object} manifest - The vibecarbon manifest
 * @param {Object} options - Options for file selection
 * @param {boolean} options.prod - Use production config
 * @param {boolean} options.all - Include all optional services
 * @returns {string[]} The arguments after `docker`, starting with 'compose'
 */
export function buildComposeArgs(action, manifest, options = {}) {
  const files = getComposeFiles(manifest, { prod: options.prod, all: options.all });
  return ['compose', ...files.flatMap((file) => ['-f', file]), ...action];
}

/**
 * The command a script prints for --dry-run and -v, quoted so it pastes into
 * a shell as exactly the arguments the script runs.
 *
 * @param {string[]} args - The arguments after `docker`
 * @returns {string}
 */
export function formatDockerCommand(args) {
  const quote = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
  return ['docker', ...args].map(quote).join(' ');
}

/**
 * Parse CLI arguments for common flags
 * @param {string[]} args - CLI arguments
 * @returns {Object} Parsed arguments
 */
export function parseArgs(args) {
  return {
    prod: args.includes('--prod'),
    all: args.includes('--all'),
    dryRun: args.includes('--dry-run'),
    verbose: args.includes('--verbose') || args.includes('-v'),
    help: args.includes('--help') || args.includes('-h'),
    positional: args.filter((arg) => !arg.startsWith('-')),
  };
}
