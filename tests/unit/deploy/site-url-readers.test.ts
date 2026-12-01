/**
 * A k8s/base from before the app's address moved to the app Secret reads
 * SITE_URL from the shared vibecarbon-config ConfigMap, which no deploy fills
 * in any more: the app would start on the base's placeholder. Refused from
 * local files: by the deploy's preflight before any server is created
 * (assertK8sBaseCurrent), by configure cicd before Flux is handed the tree
 * (refuseUnreadyGitopsProject), and by renderK8sBase as the backstop
 * (k8s-addon-pvc-storage-class.test.ts).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertK8sBaseCurrent,
  staleSiteUrlReaders,
  staleSiteUrlRefusal,
} from '../../../src/lib/deploy/k8s/site-url-readers.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const ref = (first: string, second: string) =>
  [
    'spec:',
    '  template:',
    '    spec:',
    '      containers:',
    '        - name: app',
    '          env:',
    '            - name: SITE_URL',
    '              valueFrom:',
    '                configMapKeyRef:',
    `                  ${first}`,
    `                  ${second}`,
    '',
  ].join('\n');

function base(files: Record<string, string>) {
  const project = createTempDir('vc-site-url-');
  for (const [rel, text] of Object.entries(files)) {
    const path = join(project, 'k8s', 'base', rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return project;
}

describe('staleSiteUrlReaders', () => {
  it('finds a ConfigMap read of SITE_URL with name and key in either order, quoted or not', () => {
    const project = base({
      'app/deployment.yaml': ref('name: vibecarbon-config', 'key: SITE_URL'),
      'n8n/deployment.yaml': ref('key: "SITE_URL"', "name: 'vibecarbon-config'"),
      // Another key of the same map, and the same key of another map.
      'metabase/deployment.yaml': ref('name: vibecarbon-config', 'key: PROJECT_NAME'),
      'redis/deployment.yaml': ref('name: other-config', 'key: SITE_URL'),
    });
    expect(staleSiteUrlReaders(join(project, 'k8s', 'base'))).toEqual([
      'app/deployment.yaml',
      'n8n/deployment.yaml',
    ]);
  });

  it('a name and a key in two different blocks are not one read', () => {
    const project = base({
      'app/deployment.yaml': [
        '            - name: A',
        '              valueFrom:',
        '                configMapKeyRef:',
        '                  name: vibecarbon-config',
        '                  key: PROJECT_NAME',
        '            - name: B',
        '              valueFrom:',
        '                configMapKeyRef:',
        '                  name: other',
        '                  key: SITE_URL',
        '',
      ].join('\n'),
    });
    expect(staleSiteUrlReaders(join(project, 'k8s', 'base'))).toEqual([]);
  });

  it('the template as shipped reads none, and no tree reads none', () => {
    const project = base({
      'app/deployment.yaml': readRepoFile('carbon/k8s/base/app/deployment.yaml'),
      'n8n/deployment.yaml': readRepoFile('services/n8n/k8s/deployment.yaml'),
      'metabase/deployment.yaml': readRepoFile('services/metabase/k8s/deployment.yaml'),
    });
    expect(staleSiteUrlReaders(join(project, 'k8s', 'base'))).toEqual([]);
    expect(staleSiteUrlReaders(join(project, 'nothing'))).toEqual([]);
  });

  it('the refusal names each file, says reads for one, and ends with the command', () => {
    expect(staleSiteUrlRefusal([])).toBeNull();
    expect(staleSiteUrlRefusal(['app/deployment.yaml'])).toBe(
      'k8s/base/app/deployment.yaml reads SITE_URL from the vibecarbon-config config map, which ' +
        'no deploy fills in any more (the address is in the app secret now), so the app would ' +
        'start on a placeholder address. take the new manifests with: vibecarbon upgrade',
    );
    expect(staleSiteUrlRefusal(['a.yaml', 'b.yaml'])).toMatch(
      /^k8s\/base\/a\.yaml, k8s\/base\/b\.yaml read SITE_URL/,
    );
  });
});

describe('assertK8sBaseCurrent, the deploy preflight', () => {
  it('refuses a stale k8s tree and passes compose and a current tree', () => {
    const stale = base({ 'app/deployment.yaml': ref('name: vibecarbon-config', 'key: SITE_URL') });
    for (const tier of ['k8s', 'k8s-ha']) {
      expect(() => assertK8sBaseCurrent(stale, tier), tier).toThrow(
        /^k8s\/base\/app\/deployment\.yaml reads SITE_URL .*: vibecarbon upgrade$/,
      );
    }
    expect(() => assertK8sBaseCurrent(stale, 'compose')).not.toThrow();
    const current = base({
      'app/deployment.yaml': readRepoFile('carbon/k8s/base/app/deployment.yaml'),
    });
    expect(() => assertK8sBaseCurrent(current, 'k8s')).not.toThrow();
  });

  it('runs in the deploy prompts right after the scaffold check, before any provider call', () => {
    const prompts = readRepoFile('src/lib/deploy/prompts.js');
    const scaffold = prompts.indexOf('assertScaffoldSupportsRoleFile(process.cwd(), deployTier);');
    const current = prompts.indexOf('assertK8sBaseCurrent(process.cwd(), deployTier);');
    expect(scaffold).toBeGreaterThan(-1);
    expect(current).toBeGreaterThan(scaffold);
    expect(current - scaffold).toBeLessThan(120);
  });
});
