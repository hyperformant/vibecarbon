/**
 * A k8s scale whose resize the provider left powered off on its old plan
 * (ResizeStallError, src/lib/iac/resize-stall.js): the converge is handed
 * the command that reruns this scale, and the stop prints the error, then
 * the hint that ends with that command, and exits 1 before the scale
 * records anything.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const clackMock = await vi.hoisted(async () => {
  const { clackFake } = await import('../../_shared/clack-fake.js');
  return clackFake({
    fns: ['note', 'outro'],
    log: ['info', 'warn', 'error', 'step', 'success', 'message'],
    spinner: true,
  });
});
vi.mock('@clack/prompts', () => clackMock);

vi.mock('../../../src/lib/deploy/k8s/kubelet-liveness.js', () => ({
  waitForKubeletsRenewing: vi.fn(),
}));
vi.mock('../../../src/lib/iac/converge-cluster.js', () => ({
  convergeClusterInfra: vi.fn(),
}));
vi.mock('../../../src/lib/command.js', () => ({ runCommand: vi.fn(() => '') }));
const writes = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../src/lib/config.js', () => ({
  updateProjectConfig: () => {
    writes.count += 1;
  },
}));

const { SCALE_EFFECTS, scaleRerunCommand } = await import('../../../src/scale.js');
const { convergeClusterInfra } = await import('../../../src/lib/iac/converge-cluster.js');
const { ResizeStallError } = await import('../../../src/lib/iac/resize-stall.js');

const RERUN = 'vibecarbon scale prod -type vc2-4c-8gb -y';

const stall = () =>
  new ResizeStallError({
    providerName: 'Vultr',
    urn: 'urn:pulumi:prod::proj::vultr:index/instance:Instance::db',
    id: 'bea05fc1-e5e1-4df9-ac87-1bfe8ea886c3',
    name: 'proj-prod-db',
    role: 'db',
    region: 'ewr',
    publicIp: '144.202.9.194',
    oldPlan: 'vc2-1c-2gb',
    newPlan: 'vc2-4c-8gb',
    offMinutes: 20,
    since: new Date('2026-11-27T16:30:00Z'),
    reported: 'power_status stopped, status active, server_status ok',
    rerunCommand: RERUN,
  });

describe('scaleRerunCommand', () => {
  it.each([
    [{ type: 'vc2-4c-8gb', yes: true }, 'vibecarbon scale prod -type vc2-4c-8gb -y'],
    [{ type: 'vc2-4c-8gb', yes: false }, 'vibecarbon scale prod -type vc2-4c-8gb'],
    // Without -type it prompts again for the same choices.
    [{ type: null, yes: false }, 'vibecarbon scale prod'],
  ])('%j reruns as `%s`', (parsed, expected) => {
    expect(scaleRerunCommand('prod', parsed)).toBe(expected);
  });
});

describe('a stalled resize stops the scale with the error, then the way back', () => {
  beforeEach(() => {
    vi.mocked(convergeClusterInfra).mockReset();
    for (const fn of Object.values(clackMock.log)) fn.mockClear();
    writes.count = 0;
  });

  it('prints the error and the hint, in that order, and exits 1', async () => {
    const err = stall();
    vi.mocked(convergeClusterInfra).mockRejectedValueOnce(err);
    const order: string[] = [];
    clackMock.log.error.mockImplementation(() => order.push('error'));
    clackMock.log.info.mockImplementation(() => order.push('info'));
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    try {
      await expect(
        SCALE_EFFECTS.scaleApplyK8sChanges({
          environment: 'prod',
          projectConfig: { projectName: 'proj' },
          envConfig: { minWorkers: 1, maxWorkers: 2 },
          region: 'ewr',
          secondaryRegion: undefined,
          isHA: false,
          apiToken: 'tok',
          Provider: { K8S_ASSETS: {}, k8sAutoscalerEnv: () => ({}) },
          infraChanges: ['workerType', 'masterType', 'dbType'],
          changes: ['workerType', 'masterType', 'dbType'],
          newValues: { workerType: 'vc2-4c-8gb', masterType: 'vc2-4c-8gb', dbType: 'vc2-4c-8gb' },
          currentWorkerType: 'vc2-1c-2gb',
          rerunCommand: RERUN,
        }),
      ).rejects.toThrow('process.exit(1)');
    } finally {
      exit.mockRestore();
    }

    // A single cluster is the one serving the app: its side is the primary's.
    expect(vi.mocked(convergeClusterInfra).mock.calls[0][0]).toMatchObject({
      rerunCommand: RERUN,
      side: 'primary',
    });
    expect(clackMock.log.error).toHaveBeenCalledWith(err.message);
    expect(clackMock.log.info).toHaveBeenCalledWith(err.hint);
    expect(order.slice(-2)).toEqual(['error', 'info']);
    expect(writes.count).toBe(0);
  });

  it('on k8s-ha the standby is converged first, and its stall stops the scale before the primary is touched', async () => {
    const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');
    const { planScale } = await import('../../../src/lib/deploy/plan/scale-plan.js');
    const standbyStall = new ResizeStallError({ ...stall().resizeStall, side: 'standby' });
    vi.mocked(convergeClusterInfra).mockRejectedValueOnce(standbyStall);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    try {
      await expect(
        runPlan(
          planScale('k8s-ha'),
          {
            environment: 'prod',
            projectConfig: { projectName: 'proj' },
            envConfig: {
              minWorkers: 1,
              maxWorkers: 2,
              ha: {
                primary: { stack: 'prod-primary', region: 'ewr' },
                standby: { stack: 'prod-standby', region: 'ord' },
              },
            },
            region: 'ewr',
            secondaryRegion: 'ord',
            isHA: true,
            apiToken: 'tok',
            Provider: { K8S_ASSETS: {}, k8sAutoscalerEnv: () => ({}) },
            infraChanges: ['dbType'],
            changes: ['dbType'],
            newValues: { dbType: 'vc2-4c-8gb' },
            standbyValues: { dbType: 'vc2-4c-8gb' },
            currentWorkerType: 'vc2-1c-2gb',
            rerunCommand: RERUN,
          },
          SCALE_EFFECTS,
        ),
      ).rejects.toThrow('[step:resize-standby] process.exit(1)');
    } finally {
      exit.mockRestore();
    }
    const sides = vi
      .mocked(convergeClusterInfra)
      .mock.calls.map((c) => (c[0] as { side: string }).side);
    expect(sides).toEqual(['standby']);
    expect(clackMock.log.error).toHaveBeenCalledWith(standbyStall.message);
    expect(standbyStall.message).toContain('your app stays up on the primary');
    expect(writes.count).toBe(0);
  });
});
