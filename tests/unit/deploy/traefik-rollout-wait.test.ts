/**
 * The Traefik rollout wait after its pods are recycled is not fatal, and its
 * output goes to the deploy log only. Review of #642: the call was piped and
 * ignoreError'd, so a timeout's reason (kubectl's stderr) went nowhere and
 * the warning could not say why. Driven through the real runCommandAsync
 * against a kubectl on PATH that prints what a timed-out rollout prints.
 */
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { waitForTraefikRollout } from '../../../src/lib/deploy/k8s/k3s.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const PROGRESS =
  'Waiting for deployment "traefik" rollout to finish: 0 of 1 updated replicas are available...';
const TIMEOUT = 'error: timed out waiting for the condition';

describe('waitForTraefikRollout', () => {
  let bin: string;
  afterEach(() => cleanupTempDir(bin));

  /** A kubectl that prints `stdout` and `stderr` and exits `code`. */
  const kubectlThat = (stdout: string, stderr: string, code: number) => {
    bin = createTempDir('vc-traefik-rollout-');
    const script = join(bin, 'kubectl');
    writeFileSync(
      script,
      `#!/bin/sh\nprintf '%s\\n' '${stdout}'\n[ -n '${stderr}' ] && printf '  %s  \\n' '${stderr}' >&2\nexit ${code}\n`,
    );
    chmodSync(script, 0o755);
    return { ...process.env, PATH: `${bin}:${process.env.PATH}`, CI: '', DEBUG: '' };
  };

  const run = async (env: NodeJS.ProcessEnv) => {
    const logged: string[] = [];
    const warned: string[] = [];
    await waitForTraefikRollout({
      env,
      log: (text) => logged.push(text),
      warn: (line) => warned.push(line),
    });
    return { logged: logged.join(''), warned };
  };

  it('a timeout writes kubectl stderr to the log and warns with its last line, trimmed', async () => {
    const { logged, warned } = await run(kubectlThat(PROGRESS, TIMEOUT, 1));
    expect(logged).toContain(PROGRESS);
    expect(logged).toContain(TIMEOUT);
    expect(warned).toEqual([
      '[k3s] traefik post-apply restart warning: kubectl rollout status deployment/traefik ' +
        `did not complete within 120s: ${TIMEOUT}`,
    ]);
  });

  it('a finished rollout goes to the log only, with no warning', async () => {
    const done = 'deployment "traefik" successfully rolled out';
    const { logged, warned } = await run(kubectlThat(done, '', 0));
    expect(logged).toContain(done);
    expect(warned).toEqual([]);
  });
});
