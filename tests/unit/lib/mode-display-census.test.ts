/**
 * What the CLI shows or sends as an environment's mode is its tier
 * (`k8s-ha`), never the raw record (`kubernetes`, which k8s-ha shares with
 * k8s): telemetry's deploy_target (its endpoint takes only tier ids), scale's
 * Current Configuration, `vibecarbon next`'s Deployed line and configure's
 * compose line. A `deployMode` read written into a string, or handed on as
 * one, is the raw record; this census refuses it in src/, outside the tier
 * registry, where `?? envConfig.deployMode` after the tier shows a mode this
 * CLI never records as written.
 */
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

const files = () =>
  sourceFiles(`${REPO_ROOT}/src`, { exts: ['.js'], relativeTo: REPO_ROOT }).filter(
    (path) => path !== 'src/lib/deploy/tier-registry.js',
  );

describe('the mode a user sees is the tier', () => {
  it('no template literal shows a deployMode read first', () => {
    const found = files().flatMap((path) =>
      readRepoFile(path)
        .split('\n')
        .map((line, i) => ({ line, at: i + 1 }))
        .filter(({ line }) => /\$\{[^}`]*?\bdeployMode\b[^}`]*\}/.test(line))
        .filter(({ line }) => !/\$\{\s*tier\s*\?\?/.test(line))
        .map(({ at, line }) => `${path}:${at}: ${line.trim()}`),
    );
    expect(found).toEqual([]);
  });

  it('telemetry, scale and next read the tier', () => {
    expect(readRepoFile('src/lib/telemetry/index.js')).toContain(
      'deploy_target: tierOrNull(envCfg),',
    );
    expect(readRepoFile('src/scale.js')).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source line itself
      "`${'Deploy mode'.padEnd(pad)} ${c.bold(tier)}`",
    );
    expect(readRepoFile('src/lib/next/state.js')).toContain(
      'tier: tierOrNull(envConfig) ?? envConfig?.deployMode ?? null,',
    );
  });
});
