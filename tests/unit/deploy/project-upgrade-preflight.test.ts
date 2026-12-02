/**
 * Deploy refuses a project that lacks a file it cannot run without
 * (docker-compose.yml; on k8s also k8s/base/db/statefulset.yaml), and names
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

  it.each(['k8s', 'k8s-ha'])(
    '%s: refuses a project with no db StatefulSet file, by name',
    (tier) => {
      const read = readerFor({ 'docker-compose.yml': TEMPLATE_COMPOSE });
      expect(projectUpgradeProblem('/p', { read, tier })).toBe(
        'This project has no k8s/base/db/statefulset.yaml, which every vibecarbon project ships. ' +
          'Run `vibecarbon upgrade` first to restore the project files, then deploy again.',
      );
      expect(
        projectUpgradeProblem('/p', {
          read: readerFor({
            'docker-compose.yml': TEMPLATE_COMPOSE,
            'statefulset.yaml': 'kind: StatefulSet\n',
          }),
          tier,
        }),
      ).toBeNull();
    },
  );

  it('compose: the k8s file is not asked for', () => {
    const read = readerFor({ 'docker-compose.yml': TEMPLATE_COMPOSE });
    expect(projectUpgradeProblem('/p', { read, tier: 'compose' })).toBeNull();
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
