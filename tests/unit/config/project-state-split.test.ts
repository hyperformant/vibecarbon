/**
 * The project file is two files: `.vibecarbon.json` (config, committed) and
 * `.vibecarbon/state.json` (state, git-ignored). lib/config.js merges them on
 * read and splits them on write by PROJECT_KEY_OWNER, so every caller keeps
 * seeing one object.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  loadProjectConfig,
  readProjectConfigFile,
  STATE_FILE,
  updateProjectConfig,
} from '../../../src/lib/config.js';
import { createTempDir } from '../../_shared/temp-dir.js';

let dir: string;
const configPath = () => join(dir, '.vibecarbon.json');
const statePath = () => join(dir, '.vibecarbon', 'state.json');
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf-8'));
const text = (path: string) => readFileSync(path, 'utf-8');
const seedConfig = (config: unknown) =>
  writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);
const seedState = (state: unknown) => {
  mkdirSync(join(dir, '.vibecarbon'), { recursive: true });
  writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`);
};

beforeEach(() => {
  dir = createTempDir('vc-state-split-');
});

describe('the write splits by owner', () => {
  it('names the state file under the git-ignored .vibecarbon directory', () => {
    expect(STATE_FILE).toBe(join('.vibecarbon', 'state.json'));
  });

  it('an environment goes to the state file, with rev 1, and never to .vibecarbon.json', () => {
    seedConfig({ projectName: 'myapp' });
    updateProjectConfig((config) => {
      config.environments = { prod: { region: 'fsn1' } };
    }, dir);
    expect(readJson(configPath())).toEqual({ projectName: 'myapp' });
    expect(readJson(statePath())).toEqual({ rev: 1, environments: { prod: { region: 'fsn1' } } });
    expect(text(statePath()).endsWith('}\n')).toBe(true);
  });

  it('rev goes up on each state write, and a config-only write leaves the state file alone', () => {
    seedConfig({ projectName: 'myapp', services: {} });
    updateProjectConfig((config) => {
      config.environments = { prod: { region: 'fsn1' } };
    }, dir);
    updateProjectConfig((config) => {
      config.environments.prod.region = 'nbg1';
    }, dir);
    expect(readJson(statePath()).rev).toBe(2);
    const stateBytes = text(statePath());
    updateProjectConfig((config) => {
      config.services = { redis: true };
    }, dir);
    expect(text(statePath())).toBe(stateBytes);
    expect(readJson(configPath()).services).toEqual({ redis: true });
  });

  it('a config-only first write (what create writes) makes no state file', () => {
    updateProjectConfig(
      (config) => Object.assign(config, { projectName: 'myapp', services: {} }),
      dir,
    );
    expect(readJson(configPath())).toEqual({ projectName: 'myapp', services: {} });
    expect(existsSync(join(dir, '.vibecarbon'))).toBe(false);
  });

  it('a no-op mutator writes neither file', () => {
    seedConfig({ projectName: 'myapp' });
    seedState({ rev: 4, environments: { prod: {} } });
    const before = [text(configPath()), text(statePath())];
    updateProjectConfig(() => {}, dir);
    expect([text(configPath()), text(statePath())]).toEqual(before);
  });

  it('emptying the last state key keeps the file and its counter', () => {
    seedConfig({ projectName: 'myapp' });
    seedState({ rev: 4, operatorCidrs: [{ cidr: '9.9.9.9/32' }] });
    updateProjectConfig((config) => {
      delete config.operatorCidrs;
    }, dir);
    expect(readJson(statePath())).toEqual({ rev: 5 });
  });

  it('writes the config file first, so a failed state write leaves the config change in place', () => {
    seedConfig({ projectName: 'myapp', services: {} });
    // A regular file where the directory belongs: the state write cannot happen.
    writeFileSync(join(dir, '.vibecarbon'), 'in the way');
    expect(() =>
      updateProjectConfig((config) => {
        config.services = { redis: true };
        config.environments = { prod: {} };
      }, dir),
    ).toThrow();
    expect(readJson(configPath())).toEqual({ projectName: 'myapp', services: { redis: true } });
    expect(existsSync(join(dir, '.vibecarbon.json.lock'))).toBe(false);
  });

  it('refuses a key the table does not know, and changes neither file', () => {
    seedConfig({ projectName: 'myapp' });
    seedState({ rev: 1, environments: { prod: {} } });
    const before = [text(configPath()), text(statePath())];
    expect(() =>
      updateProjectConfig((config) => {
        config.environments.prod.region = 'fsn1';
        config.surprise = 1;
      }, dir),
    ).toThrow(
      '"surprise" is not a key vibecarbon keeps, so the project config was not saved. ' +
        'Remove it from .vibecarbon.json, then run this again.',
    );
    expect([text(configPath()), text(statePath())]).toEqual(before);
  });

  it('rev belongs to the writer: a mutator cannot set it', () => {
    seedConfig({ projectName: 'myapp' });
    expect(() =>
      updateProjectConfig((config) => {
        config.rev = 9;
      }, dir),
    ).toThrow(/"rev" is not a key vibecarbon keeps/);
  });
});

describe('the read merges both files', () => {
  it('returns one object, without rev', () => {
    seedConfig({ projectName: 'myapp', services: {} });
    seedState({ rev: 3, environments: { prod: { region: 'fsn1' } } });
    const merged = {
      projectName: 'myapp',
      services: {},
      environments: { prod: { region: 'fsn1' } },
    };
    expect(readProjectConfigFile(dir)).toEqual(merged);
    expect(loadProjectConfig(dir)).toEqual(merged);
  });

  it('a state key still in .vibecarbon.json is read, and moves at the next write', () => {
    seedConfig({ projectName: 'myapp', environments: { prod: { region: 'fsn1' } } });
    expect(readProjectConfigFile(dir).environments.prod.region).toBe('fsn1');
    expect(loadProjectConfig(dir).environments.prod.region).toBe('fsn1');
    updateProjectConfig((config) => {
      config.environments.prod.region = 'nbg1';
    }, dir);
    expect(readJson(configPath())).toEqual({ projectName: 'myapp' });
    expect(readJson(statePath())).toEqual({ rev: 1, environments: { prod: { region: 'nbg1' } } });
  });

  it('refuses a state key that is in both files', () => {
    seedConfig({ projectName: 'myapp', environments: { prod: {} } });
    seedState({ rev: 1, environments: { prod: {} } });
    const message =
      '"environments" is in both .vibecarbon.json and .vibecarbon/state.json. vibecarbon keeps it ' +
      'in .vibecarbon/state.json, so remove it from .vibecarbon.json, then run this again.';
    expect(() => readProjectConfigFile(dir)).toThrow(message);
    expect(() => updateProjectConfig(() => {}, dir)).toThrow(message);
  });

  it('a state file that is not JSON names the file, on read and on write', () => {
    seedConfig({ projectName: 'myapp' });
    mkdirSync(join(dir, '.vibecarbon'));
    writeFileSync(statePath(), '{ not json');
    const message = new RegExp(
      `^${statePath().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not valid JSON \\(.+\\); fix it and rerun$`,
    );
    expect(() => readProjectConfigFile(dir)).toThrow(message);
    expect(() => updateProjectConfig(() => {}, dir)).toThrow(message);
  });

  it('no .vibecarbon.json is no project, even with a state file', () => {
    seedState({ rev: 1, environments: { prod: {} } });
    expect(readProjectConfigFile(dir)).toBeNull();
  });
});
