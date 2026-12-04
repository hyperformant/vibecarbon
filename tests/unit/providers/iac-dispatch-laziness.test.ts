/**
 * CD2: no top-level `@pulumi/*` import may enter the provider module graph
 * (base.js, index.js, every provider). status.js and deploy.js load the
 * provider class on every command, so a Pulumi SDK there slows them all.
 *
 * Every `@pulumi/*` and `@pulumiverse/*` package in package.json is mocked
 * with a factory that throws when evaluated, from a reset module graph per
 * case (Vitest wraps the throw as "error when mocking a module"). Importing
 * the provider modules must not throw; calling getComposeProgram() or
 * getK8sProgram(), which load Pulumi by design, must throw, proving the
 * mocks are armed. One self-check per tier each provider sells.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
// Read for the provider ids and tiers only. This load runs before the mocks
// below are armed; every case resets the module graph and imports again
// under them.
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { readRepoFile } from '../../_shared/source-files.js';

const PULUMI_PACKAGES = Object.keys(JSON.parse(readRepoFile('package.json')).dependencies).filter(
  (name) => /^@pulumi(verse)?\//.test(name),
);
for (const name of PULUMI_PACKAGES) {
  vi.doMock(name, () => {
    throw new Error(`${name} must not load eagerly`);
  });
}

const PROGRAMS = Object.entries(PROVIDERS).flatMap(([id, Provider]) =>
  [
    { method: 'getComposeProgram', tier: 'compose' },
    { method: 'getK8sProgram', tier: 'k8s' },
  ]
    .filter(({ tier }) => Provider.SUPPORTED_TIERS.includes(tier))
    .map(({ method }) => ({ id, method })),
);

describe('provider module graph never loads @pulumi/* eagerly (CD2)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('arms a mock for @pulumi/pulumi and the provider SDKs', () => {
    expect(PULUMI_PACKAGES).toContain('@pulumi/pulumi');
    expect(PULUMI_PACKAGES).toContain('@pulumi/hcloud');
  });

  it('importing base.js does not touch @pulumi/*', async () => {
    await expect(import('../../../src/lib/providers/base.js')).resolves.toBeDefined();
  });

  it('importing providers/index.js does not touch @pulumi/*', async () => {
    await expect(import('../../../src/lib/providers/index.js')).resolves.toBeDefined();
  });

  it.each(Object.keys(PROVIDERS))('importing %s.js does not touch @pulumi/*', async (id) => {
    await expect(import(`../../../src/lib/providers/${id}.js`)).resolves.toBeDefined();
  });

  it.each(PROGRAMS)(
    'self-check: the mock is armed, $id $method trips it via the real program module',
    async ({ id, method }) => {
      const { PROVIDERS: fresh } = await import('../../../src/lib/providers/index.js');
      const Provider = fresh[id as keyof typeof fresh];
      await expect(
        (Provider[method as 'getComposeProgram'] as (c: unknown) => Promise<unknown>)({
          projectName: 'p',
          environment: 'e',
          allowedSshIps: ['203.0.113.5/32'],
          allowedK8sApiIps: ['203.0.113.5/32'],
        }),
      ).rejects.toThrow(/error when mocking a module/);
    },
  );
});
