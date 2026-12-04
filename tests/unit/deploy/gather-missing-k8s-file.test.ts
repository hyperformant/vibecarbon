/**
 * A k8s deploy of a project with no k8s/base/db/statefulset.yaml stops in
 * gatherDeploymentConfig, on the tier resolveDeployMode just returned, before
 * the token, catalog and S3 prompts. Without that the render reads the file
 * after the cluster is provisioned and fails with a raw ENOENT.
 *
 * Drives the real gather with the real preflight check in a copy of the
 * shipped template. Harness as in compose-default-size.test.ts.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedCatalog, stubLivePrices } from '../helpers/catalog-fixtures.js';
import { copyTemplate } from '../helpers/copy-template.js';

const clackMock = await vi.hoisted(async () => {
  const { clackFake } = await import('../../_shared/clack-fake.js');
  return clackFake({
    fns: ['select', 'cancel', 'text', 'password', 'note', 'intro'],
    log: ['step', 'info', 'warn', 'error', 'success', 'message'],
    spinner: true,
    with: { isCancel: vi.fn(() => false), confirm: vi.fn(async () => true) },
  });
});
vi.mock('@clack/prompts', () => clackMock);
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  loadProjectConfig: () => ({
    projectName: 'lockapp',
    bucketSalt: 'abc123',
    environments: { prod: {} },
  }),
}));
vi.mock('../../../src/lib/telemetry/update-check.js', () => ({ printUpdateNotice: vi.fn() }));
vi.mock('../../../src/lib/deploy/delta.js', () => ({
  collectDeployDelta: () => ({}),
  formatDeployDeltaLines: () => [],
}));
// The real file check; only the operator-credential gate (its own tests) is inert.
vi.mock('../../../src/lib/deploy/preflight.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  assertOperatorConfig: vi.fn(),
}));
vi.mock('../../../src/lib/ci-setup.js', () => ({ ciAvailable: () => false }));

import { gatherDeploymentConfig } from '../../../src/lib/deploy/prompts.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { S3CompatibleProvider } from '../../../src/lib/providers/s3-base.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const REFUSAL =
  'This project has no k8s/base/db/statefulset.yaml, which every vibecarbon project ships. ' +
  'Run `vibecarbon upgrade` first to restore the project files, then deploy again.';
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function projectWithoutDbStatefulSet() {
  const dir = createTempDir('vc-gather-k8s-file-');
  dirs.push(dir);
  copyTemplate(dir);
  rmSync(join(dir, 'k8s/base/db/statefulset.yaml'));
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
}

let restoreCatalog: () => void;
const apiToken = vi.fn();
beforeEach(() => {
  vi.spyOn(console, 'clear').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  vi.spyOn(HetznerProvider, 'promptApiToken').mockImplementation(async () => {
    apiToken();
    return 'a'.repeat(64);
  });
  stubLivePrices(HetznerProvider);
  vi.spyOn(HetznerProvider, 'fetchServerTypes').mockResolvedValue(undefined as never);
  vi.spyOn(HetznerProvider, 'promptObjectStorageCredentials').mockResolvedValue({
    accessKey: 'ABCDEFGHIJ0123456789',
    secretKey: 'x'.repeat(40),
    source: 'prompt',
  });
  // The keys check right after the S3 prompt would ask the real bucket host.
  vi.spyOn(S3CompatibleProvider.prototype, 'validateCredentials').mockResolvedValue({
    valid: true,
  });
  restoreCatalog = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
});
afterEach(() => {
  restoreCatalog();
  vi.restoreAllMocks();
  apiToken.mockClear();
  for (const fn of [clackMock.select, clackMock.text, clackMock.password]) fn.mockClear();
  clackMock.log.error.mockClear();
});

const errorLines = () => clackMock.log.error.mock.calls.map(([m]) => String(m));
const gather = (mode: Record<string, boolean>) =>
  gatherDeploymentConfig({
    env: 'prod',
    provider: 'hetzner',
    yes: true,
    region: 'nbg1',
    ...mode,
  }).catch((e) => e);

describe('deploy: a k8s project with no db StatefulSet file stops before anything is asked or provisioned', () => {
  it.each([
    ['k8s', { k8s: true }],
    ['k8s-ha', { k8s: true, ha: true }],
  ])('%s: refuses right after the tier is known, naming the file', async (_tier, mode) => {
    projectWithoutDbStatefulSet();
    expect(String(await gather(mode))).toMatch(/exit 1/);
    expect(errorLines()).toEqual([REFUSAL]);
    // Nothing after it: no token, select, text or password prompt.
    expect(apiToken).not.toHaveBeenCalled();
    expect(clackMock.select).not.toHaveBeenCalled();
    expect(clackMock.text).not.toHaveBeenCalled();
    expect(clackMock.password).not.toHaveBeenCalled();
  });

  it('compose: the file is not needed, and the wizard goes on to the provider prompts', async () => {
    projectWithoutDbStatefulSet();
    await gather({ compose: true });
    expect(errorLines()).not.toContain(REFUSAL);
    expect(apiToken).toHaveBeenCalled();
  });
});
