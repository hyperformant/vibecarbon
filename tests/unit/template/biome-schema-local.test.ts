/**
 * Biome prints "The configuration schema version does not match the CLI
 * version" on every run whose biome.json names a versioned schema URL other
 * than the installed Biome's. carbon/biome.json named 2.6.6 under
 * `^2.6.9`, so every lint in every generated project, its pre-commit hook
 * included, printed that block; the root config had drifted the same way.
 * A URL pin drifts again with each Biome bump, so both point at the schema
 * the installed package ships, which Biome documents as always matching it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

const LOCAL_SCHEMA = './node_modules/@biomejs/biome/configuration_schema.json';

describe('biome.json names the installed Biome schema', () => {
  it.each(['biome.json', 'carbon/biome.json'])('%s', (file) => {
    const config = JSON.parse(readFileSync(join(REPO_ROOT, file), 'utf-8')) as { $schema?: string };
    expect(config.$schema).toBe(LOCAL_SCHEMA);
  });

  it('the installed package ships that schema', () => {
    expect(existsSync(join(REPO_ROOT, LOCAL_SCHEMA))).toBe(true);
  });
});
