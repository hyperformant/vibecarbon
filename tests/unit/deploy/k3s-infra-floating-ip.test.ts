/**
 * deployK3s takes its floating IP from the `k3s-infra` step's result (the
 * program's own outputs) through infraFloatingIp, the one reader, and the
 * domain's records point at clusterIngressIp of what it returns: the floating
 * IP where the cluster has one, else the master's own address. Each program's
 * real outputs are held to its provider's flag in
 * tests/unit/iac/k8s-floating-ip-output-census.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { clusterIngressIp, infraFloatingIp } from '../../../src/lib/deploy/k8s/ingress-ip.js';
import { readRepoFile } from '../../_shared/source-files.js';

describe('infraFloatingIp', () => {
  it('a result that names a floating IP: it is the ingress', () => {
    const infra = { masterIp: '198.51.100.7', floatingIp: '203.0.113.9' };
    expect(infraFloatingIp(infra)).toBe('203.0.113.9');
    expect(clusterIngressIp({ masterIp: infra.masterIp, floatingIp: infraFloatingIp(infra) })).toBe(
      '203.0.113.9',
    );
  });

  it('a result without one names none, and the master is the ingress', () => {
    const infra = { masterIp: '198.51.100.7' };
    expect(infraFloatingIp(infra)).toBeUndefined();
    expect(infraFloatingIp(null)).toBeUndefined();
    expect(clusterIngressIp({ masterIp: infra.masterIp, floatingIp: infraFloatingIp(infra) })).toBe(
      '198.51.100.7',
    );
  });
});

describe('deployK3s reads its floating IP only through infraFloatingIp', () => {
  const src = readRepoFile('src/lib/deploy/k8s/k3s.js');
  // The code that runs: from the infra step's gate to the function's return.
  const start = src.indexOf(
    "if (!infraStepSkips(state, 'k3s-infra', infraInputs, [options.environment])) {",
  );
  const body = src.slice(start, src.indexOf('\nexport ', start));

  it('the infra step is gated on its inputs and the seal marker, nothing else', () => {
    // infraStepSkips (lib/iac/state-seal.js): the recorded inputs and the
    // stack's seal marker, tests/unit/iac/state-seal.test.ts.
    expect(start).toBeGreaterThan(0);
    expect(src).not.toContain('k3sInfraMustRun');
  });

  it("the infra step's up is handed the ledger its seal marks", () => {
    const up = body.slice(body.indexOf('upStack(options.environment, program, {'));
    expect(up.slice(0, up.indexOf('\n      }),'))).toContain('ledger: state,');
  });

  it('the saved result is read once, and its floatingIp only through the helper', () => {
    expect(body).toContain('const floatingIp = infraFloatingIp(infraOutputs);');
    // Never destructured straight off the result, never read off it elsewhere.
    const destructure = body.slice(
      body.indexOf("const infraOutputs = state.getStepResult('k3s-infra');"),
      body.indexOf('} = infraOutputs;'),
    );
    expect(destructure).not.toMatch(/\bfloatingIp\b/);
    expect(body).not.toMatch(/infraOutputs(\?)?\.floatingIp/);
  });
});
