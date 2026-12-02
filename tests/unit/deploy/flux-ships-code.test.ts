/**
 * One answer to "does Flux ship this environment's code" (fluxShipsCode),
 * for the deploy's record and outro, status and the deploy summary; and the
 * record that carries it (`cicd: true`), written by configure cicd once the
 * primary side is handed over and kept matched by each deploy's final save.
 * Without it, status told a GitOps env to redeploy to record a commit, and
 * no redeploy ever records one there.
 */
import { describe, expect, it } from 'vitest';
import {
  fluxShipsCode,
  recordFluxShipsCode,
  recordShippedCode,
} from '../../../src/lib/deploy/flux-ships-code.js';
import { recordedEnv } from '../../_shared/recorded-env.js';
import { readRepoFile } from '../../_shared/source-files.js';

describe('fluxShipsCode', () => {
  it("a deploy's own read of the cluster decides for that run: gitops, the primary's on k8s-ha", () => {
    expect(fluxShipsCode({ tier: 'k8s', deployResult: { gitops: true } })).toBe(true);
    expect(fluxShipsCode({ tier: 'k8s', deployResult: { gitops: false } })).toBe(false);
    // k8s-ha's result carries the primary's read (one result shape for every tier).
    expect(fluxShipsCode({ tier: 'k8s-ha', deployResult: { gitops: true } })).toBe(true);
    expect(fluxShipsCode({ tier: 'k8s-ha', deployResult: { gitops: false } })).toBe(false);
    expect(readRepoFile('src/lib/deploy/orchestrator.js')).toMatch(
      /gitops: k8sHaCtx\.primaryResult\?\.gitops,/,
    );
    // A record that says otherwise loses to what the deploy read.
    expect(
      fluxShipsCode({
        tier: 'k8s',
        deployResult: { gitops: false },
        envConfig: { ...recordedEnv('k8s'), cicd: true },
      }),
    ).toBe(false);
  });

  it('without a deploy, the record decides, on a k8s tier only', () => {
    expect(fluxShipsCode({ envConfig: { ...recordedEnv('k8s'), cicd: true } })).toBe(true);
    expect(fluxShipsCode({ envConfig: { ...recordedEnv('k8s-ha'), cicd: true } })).toBe(true);
    expect(fluxShipsCode({ envConfig: recordedEnv('k8s') })).toBe(false);
    for (const tier of ['compose', 'compose-ha'] as const) {
      expect(fluxShipsCode({ envConfig: { ...recordedEnv(tier), cicd: true } })).toBe(false);
      expect(fluxShipsCode({ tier, deployResult: { gitops: true } })).toBe(false);
    }
    expect(fluxShipsCode({ envConfig: null })).toBe(false);
  });
});

describe("configure cicd's record (recordFluxShipsCode)", () => {
  const config = (env: Record<string, unknown>) => ({ environments: { prod: env } });

  it('once the primary is handed over: cicd set, the commit an earlier deploy recorded dropped', () => {
    const c = config({ ...recordedEnv('k8s'), deployedCommit: 'abc', deployedDirty: true });
    recordFluxShipsCode(c, { environment: 'prod', primary: 'prod', handed: ['prod'] });
    expect(c.environments.prod).toMatchObject({ cicd: true });
    expect(c.environments.prod).not.toHaveProperty('deployedCommit');
    expect(c.environments.prod).not.toHaveProperty('deployedDirty');
    expect(fluxShipsCode({ envConfig: c.environments.prod })).toBe(true);
  });

  it('k8s-ha: the role primary decides, after a failover too; a standby alone changes nothing', () => {
    const swapped = config({ ...recordedEnv('k8s-ha'), deployedCommit: 'abc' });
    recordFluxShipsCode(swapped, {
      environment: 'prod',
      primary: 'prod-standby',
      handed: ['prod-primary'],
    });
    expect(swapped.environments.prod).not.toHaveProperty('cicd');
    expect(swapped.environments.prod).toHaveProperty('deployedCommit', 'abc');
    recordFluxShipsCode(swapped, {
      environment: 'prod',
      primary: 'prod-standby',
      handed: ['prod-standby'],
    });
    expect(swapped.environments.prod).toMatchObject({ cicd: true });
  });

  it('a failover onto a side flux never had keeps the mark until a deploy reads it, and the docs say so', () => {
    // configure cicd handed over the primary alone: the mark is set.
    const c = config(recordedEnv('k8s-ha'));
    recordFluxShipsCode(c, {
      environment: 'prod',
      primary: 'prod-primary',
      handed: ['prod-primary'],
    });
    expect(c.environments.prod).toMatchObject({ cicd: true });
    // A failover changes no mark; the next deploy reads the new primary.
    expect(fluxShipsCode({ envConfig: c.environments.prod })).toBe(true);
    const docs = readRepoFile('carbon/content/docs/cli.mdx').replace(/\s+/g, ' ');
    expect(docs).toContain(
      'On k8s-ha, if `configure cicd` handed over only the primary (it skipped or stopped before ' +
        'the standby) and a failover then promotes the standby, the record still says ci/cd ' +
        'ships the code until the next deploy reads the new primary and finds no Flux there',
    );
  });

  it('an environment gone from the record is left alone', () => {
    const c = { environments: {} };
    recordFluxShipsCode(c, { environment: 'prod', primary: 'prod', handed: ['prod'] });
    expect(c).toEqual({ environments: {} });
  });
});

describe("the deploy's final save (recordShippedCode)", () => {
  it('a cluster flux runs: the stale commit goes, and the mark takes its place', () => {
    const env: Record<string, unknown> = {
      ...recordedEnv('k8s'),
      deployedCommit: 'abc',
      deployedDirty: false,
    };
    recordShippedCode(env, null);
    expect(env).not.toHaveProperty('deployedCommit');
    expect(env).not.toHaveProperty('deployedDirty');
    expect(env.cicd).toBe(true);
  });

  it('a deploy that shipped the code: its commit, and no mark (flux gone, or never there)', () => {
    const env: Record<string, unknown> = { ...recordedEnv('k8s'), cicd: true };
    recordShippedCode(env, { deployedCommit: 'def', deployedDirty: true });
    expect(env).toMatchObject({ deployedCommit: 'def', deployedDirty: true });
    expect(env).not.toHaveProperty('cicd');
    const unknownDirty: Record<string, unknown> = { ...recordedEnv('compose') };
    recordShippedCode(unknownDirty, { deployedCommit: null, deployedDirty: null });
    expect(unknownDirty.deployedCommit).toBeNull();
    expect(unknownDirty).not.toHaveProperty('deployedDirty');
  });
});
