import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadProjectConfig, updateProjectConfig } from '../../../src/lib/config.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * A project is a directory with a .vibecarbon.json, and loadProjectConfig
 * returns what the two project files hold. It used to make a project up
 * from .env.local or package.json when the file was missing, so any Node
 * project with a compose file passed the "in a project" guard.
 */
describe('loadProjectConfig', () => {
  let dir: string;

  beforeEach(() => {
    dir = createTempDir('vc-load-config-');
  });

  it('is null without .vibecarbon.json, whatever else the directory holds', () => {
    writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'some-app' }));
    writeFileSync(join(dir, '.env.local'), 'PROJECT_NAME=some-app\n');
    expect(loadProjectConfig(dir)).toBeNull();
  });

  it('returns the two files merged, with nothing added', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'other-name' }));
    writeFileSync(join(dir, '.env.local'), 'PROJECT_NAME=other-name\n');
    updateProjectConfig(() => ({ bucketSalt: 'cd9ecc', environments: { prod: {} } }), dir);
    expect(loadProjectConfig(dir)).toEqual({ bucketSalt: 'cd9ecc', environments: { prod: {} } });
  });
});
