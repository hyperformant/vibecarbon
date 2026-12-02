/**
 * vibecarbon console — minimal matrix. -h wins over the missing <node>
 * (parseFlagsOrExit answers -h before it validates), and a bare `console`
 * prints its help and exits 1, since it has no useful default node.
 *
 * And the console password: `hcloud server request-console` answers with a
 * password that opens the server's console. console never asks for one, so
 * it can't print one; it prints the Cloud Console link and names the hcloud
 * command for the operator to run.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertExitWith,
  assertSuccess,
  destroyRealProject,
  installExecStubs,
  realProject,
  runCli,
} from '../../_harness/index.js';

const TITLE = "Vibecarbon Console - Open Hetzner's web VNC console for a node";

describe('vibecarbon console', () => {
  let project: string;
  beforeEach(() => {
    project = realProject();
  });
  afterEach(() => {
    destroyRealProject(project);
  });

  it('-h with a node positional shows help', () => {
    const r = runCli('console', ['anynode', '-h'], { cwd: project });
    assertSuccess(r);
    expect(r.stdout.split('\n')[0]).toBe(TITLE);
  });

  it('without node positional: prints its help and exits 1', () => {
    const r = runCli('console', [], { cwd: '/tmp' });
    assertExitWith(r, 1, 'USAGE');
    expect(r.stdout.split('\n')[0]).toBe(TITLE);
  });

  it('never requests console credentials, so their password never reaches its output', () => {
    const configPath = join(project, '.vibecarbon.json');
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));
    writeFileSync(
      configPath,
      JSON.stringify({ ...config, environments: { prod: { provider: 'hetzner' } } }, null, 2),
    );
    const PASSWORD = 'vc-console-password-must-not-print';
    const stubs = installExecStubs([
      {
        command: 'hcloud',
        matches: /^server list/,
        respond: { stdout: JSON.stringify([{ id: 4242, name: 'acme-prod-master' }]) },
      },
      {
        command: 'hcloud',
        matches: /^server request-console/,
        respond: {
          stdout: JSON.stringify({ wss_url: 'wss://console.example/?t=1', password: PASSWORD }),
        },
      },
    ]);
    try {
      const r = runCli('console', ['master'], {
        cwd: project,
        execStubs: stubs,
        env: { HETZNER_API_TOKEN: 'a'.repeat(64) },
      });
      assertSuccess(r);
      expect(stubs.callsTo('hcloud').map((c) => c.argv)).toEqual([
        ['server', 'list', '-o', 'json'],
      ]);
      expect(`${r.stdout}${r.stderr}`).not.toContain(PASSWORD);
      expect(r.stdout).toContain('https://console.hetzner.cloud/projects/_/servers/4242/graphics');
      expect(r.stdout).toContain('`hcloud server request-console 4242`');
    } finally {
      stubs.teardown();
    }
  });
});
