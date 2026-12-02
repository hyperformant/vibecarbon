/**
 * `_k3s-install.sh`: the one k3s install every boot script runs
 * (`k3s_install server|agent <flag>...`), with its five-attempt retry. Run
 * in bash under the scripts' own `set -euo pipefail`, with curl, sh and
 * sleep stubbed, so what is checked is what a node does: the arguments and
 * environment the install script gets, the retries, and the boot failing
 * after the fifth.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { renderScript } from '../../../src/lib/iac/cloud-init.js';
import { readRepoFile } from '../../_shared/source-files.js';

const SNIPPET = renderScript(readRepoFile('carbon/cloud-init/k3s/_k3s-install.sh'), {
  k3s_version: 'v1.37.2+k3s1',
});
const dir = mkdtempSync(join(tmpdir(), 'vc-k3s-install-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Run `call` after the snippet. `sh` fails its first `shFails` runs and
 * `curl` its first `curlFails`; each sh run appends its argv and the k3s
 * environment it saw to `log`.
 */
function run(call: string, { shFails = 0, curlFails = 0 } = {}) {
  const log = join(dir, `log-${Math.random().toString(36).slice(2)}`);
  // Each side of a pipeline runs in a subshell, so the stubs count in files.
  const script = `set -euo pipefail
bump() { local v; v=$(( $(cat "$1" 2>/dev/null || echo 0) + 1 )); echo "$v" > "$1"; echo "$v"; }
curl() { [ "$(bump ${log}.curl)" -gt ${curlFails} ] && echo 'install script'; }
sh() {
  local n; n=$(bump ${log}.sh)
  { printf 'argv'; printf ' [%s]' "$@"; echo
    echo "env INSTALL_K3S_VERSION=\${INSTALL_K3S_VERSION:-} K3S_URL=\${K3S_URL:-} K3S_TOKEN=\${K3S_TOKEN:-}"; } >> ${log}
  cat >/dev/null
  [ "$n" -gt ${shFails} ]
}
sleep() { :; }
${SNIPPET}
${call}
echo "after token=\${K3S_TOKEN:-unset}"
`;
  const out = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  let calls = '';
  try {
    calls = readFileSync(log, 'utf8');
  } catch {
    /* sh never ran */
  }
  return { status: out.status, stdout: out.stdout, stderr: out.stderr, calls };
}

describe('k3s_install', () => {
  it('runs the install script once with the role and flags, and the boot goes on', () => {
    const r = run('k3s_install server --cluster-init --tls-san "10.0.1.1" --name "a b"');
    expect(r.status).toBe(0);
    expect(r.calls.split('\n').filter(Boolean)).toEqual([
      'argv [-s] [-] [server] [--cluster-init] [--tls-san] [10.0.1.1] [--name] [a b]',
      'env INSTALL_K3S_VERSION=v1.37.2+k3s1 K3S_URL= K3S_TOKEN=',
    ]);
    expect(r.stdout).toBe('after token=unset\n');
  });

  it("hands an agent's K3S_URL and K3S_TOKEN to the install for that call alone", () => {
    const r = run('K3S_URL="https://10.0.1.1:6443" K3S_TOKEN="tok" k3s_install agent --node-ip x');
    expect(r.status).toBe(0);
    expect(r.calls).toContain('argv [-s] [-] [agent] [--node-ip] [x]\n');
    expect(r.calls).toContain(
      'env INSTALL_K3S_VERSION=v1.37.2+k3s1 K3S_URL=https://10.0.1.1:6443 K3S_TOKEN=tok\n',
    );
    // The token is not left in the boot script's own environment.
    expect(r.stdout.endsWith('after token=unset\n')).toBe(true);
  });

  it('retries a failed install and goes on once one succeeds', () => {
    const r = run('k3s_install agent --x', { shFails: 2 });
    expect(r.status).toBe(0);
    expect(r.calls.match(/^argv /gm)).toHaveLength(3);
    expect(r.stdout).toBe(
      [
        'k3s install attempt 1 failed (likely transient GitHub/CDN issue), retrying in 20s...',
        'k3s install attempt 2 failed (likely transient GitHub/CDN issue), retrying in 20s...',
        'after token=unset',
        '',
      ].join('\n'),
    );
  });

  it('counts a failed download as a failed attempt (pipefail)', () => {
    const r = run('k3s_install server --x', { curlFails: 1 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('k3s install attempt 1 failed');
    expect(r.calls.match(/^argv /gm)).toHaveLength(2);
  });

  it('fails the boot after the fifth failed attempt', () => {
    const r = run('k3s_install server --x', { shFails: 99 });
    expect(r.status).toBe(1);
    expect(r.calls.match(/^argv /gm)).toHaveLength(5);
    expect(r.stdout).toContain('k3s install attempt 5 failed');
    expect(r.stdout).not.toContain('after');
    expect(r.stderr).toBe('k3s install failed after 5 attempts - check GitHub CDN status\n');
  });
});
