/**
 * `vibecarbon shell` on a k8s-ha pair: KUBECONFIG stays the role primary's,
 * and the banner names the role standby's kubeconfig with the command that
 * points kubectl at it (proof run 3, 2026-12-01: the shell named only the
 * one, so reaching the standby meant knowing the file layout).
 *
 * The banner lines run in a real bash here, as the shell's rcfile runs them,
 * and the command they print is run as an operator would paste it.
 */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { pairShellBanner } from '../../../src/shell.js';

const PAIR = [
  {
    stack: 'e4-standby',
    side: 'standby',
    role: 'primary',
    path: "/p/it's here/kubeconfig-e4-standby",
  },
  { stack: 'e4-primary', side: 'primary', role: 'standby', path: '/p/$HOME/kubeconfig-e4-primary' },
];

const bash = (script: string, env: Record<string, string>) =>
  execFileSync('bash', ['--norc', '--noprofile', '-c', script], {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', ...env },
  });

describe('pairShellBanner', () => {
  it('names the role standby cluster and its kubeconfig, and its command switches kubectl to it', () => {
    const { env, lines } = pairShellBanner(PAIR, () => true);
    expect(env).toEqual({
      VC_PRIMARY_KUBECONFIG: PAIR[0].path,
      VC_STANDBY_KUBECONFIG: PAIR[1].path,
    });
    const printed = bash(lines.join('\n'), env).split('\n');
    expect(printed).toContain(
      "  KUBECONFIG is the role primary's cluster, e4-standby (standby side), the one serving your app.",
    );
    expect(printed).toContain(
      "  the role standby's cluster, e4-primary (primary side), has its own kubeconfig:",
    );
    // The path, printed as it is: no expansion of what it holds.
    expect(printed).toContain(`  VC_STANDBY_KUBECONFIG=${PAIR[1].path}`);

    // Each command ends its line, and does what the line before it says.
    const toStandby = printed[printed.indexOf('  to point kubectl at the standby, run:') + 1];
    const back = printed[printed.indexOf('  and to come back to the primary:') + 1];
    expect(toStandby.trim()).toBe('export KUBECONFIG="$VC_STANDBY_KUBECONFIG"');
    expect(back.trim()).toBe('export KUBECONFIG="$VC_PRIMARY_KUBECONFIG"');
    const kubeconfigAfter = (cmd: string) =>
      bash(`${cmd}; printf %s "$KUBECONFIG"`, { ...env, KUBECONFIG: 'before' });
    expect(kubeconfigAfter(toStandby)).toBe(PAIR[1].path);
    expect(kubeconfigAfter(back)).toBe(PAIR[0].path);
    expect(lines.join('\n')).not.toMatch(/[–—]/);
  });

  it('says when the standby has no kubeconfig yet', () => {
    const { lines, env } = pairShellBanner(PAIR, () => false);
    expect(bash(lines.join('\n'), env)).toContain(
      `  VC_STANDBY_KUBECONFIG=${PAIR[1].path}  (not found: a deploy fetches it)`,
    );
  });

  it('an environment with one cluster gets nothing', () => {
    expect(
      pairShellBanner([{ stack: 'e3', side: null, role: 'primary', path: '/p/kubeconfig-e3' }]),
    ).toEqual({ env: {}, lines: [] });
  });
});
