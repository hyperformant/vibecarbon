/**
 * Deploy refuses a project with no docker-compose.yml, and names
 * `vibecarbon upgrade`, which restores the project files.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectUpgradeProblem } from '../../../src/lib/deploy/preflight.js';
import { readRepoFile } from '../../_shared/source-files.js';

const TEMPLATE_COMPOSE = readRepoFile('carbon', 'docker-compose.yml');
const readerFor = (files: Record<string, string>) => (path: string) =>
  files[path.split('/').pop() as string] ?? null;

describe('projectUpgradeProblem', () => {
  it('passes the shipped template', () => {
    expect(
      projectUpgradeProblem('/p', { read: readerFor({ 'docker-compose.yml': TEMPLATE_COMPOSE }) }),
    ).toBeNull();
  });

  it('passes any compose file that is there', () => {
    expect(
      projectUpgradeProblem('/p', { read: readerFor({ 'docker-compose.yml': 'services: {}\n' }) }),
    ).toBeNull();
  });

  it('refuses a project with no docker-compose.yml, and names the next step', () => {
    expect(projectUpgradeProblem('/p', { read: () => null })).toContain(
      'Run `vibecarbon upgrade` first',
    );
  });

  it('reads <cwd>/docker-compose.yml', () => {
    const seen: string[] = [];
    projectUpgradeProblem('/proj', {
      read: (p) => {
        seen.push(p);
        return TEMPLATE_COMPOSE;
      },
    });
    expect(seen).toEqual([join('/proj', 'docker-compose.yml')]);
  });
});
