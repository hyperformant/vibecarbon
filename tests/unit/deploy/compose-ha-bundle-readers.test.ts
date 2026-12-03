/**
 * setup-server-files uploads the one rendered bundle to both compose-ha nodes
 * at once, and the deploy removes that bundle once its dispatch settles
 * (orchestrator). A step that rejected on the first failure while the other
 * node's upload was still packing the bundle would let the removal pull the
 * dir out from under it. So the step settles only once both uploads
 * have (onEveryNode), and its rejection is the first failure's.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

const h = vi.hoisted(() => ({
  events: [] as string[],
  finishStandby: null as null | (() => void),
}));

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'warn', 'success', 'message', 'error', 'step'],
  }),
);

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    // The primary's upload fails at once; the standby's is still packing.
    setupServerFiles: vi.fn(async (ip: string) => {
      if (ip === '203.0.113.10') {
        h.events.push('primary:failed');
        throw new Error('primary upload failed');
      }
      await new Promise<void>((resolve) => {
        h.finishStandby = resolve;
      });
      h.events.push('standby:done');
    }),
    dockerLoginOnServer: vi.fn(async () => {}),
  };
});

const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
const E = EFFECTS as Record<string, (c: Record<string, unknown>) => Promise<void>>;

/** A ledger that gates nothing. */
const noGate = { shouldSkip: () => false, startStep: () => {}, completeStep: () => {} };

const ctx = () => {
  const bundlePath = createTempDir('vc-bundle-readers-');
  writeFileSync(join(bundlePath, '.env'), 'A=1\n');
  return {
    state: noGate,
    projectConfig: { projectName: 'myapp' },
    primary: { ip: '203.0.113.10', stack: 'primary' },
    standby: { ip: '203.0.113.20', stack: 'standby' },
    sshKeyPath: '/tmp/never-used-key',
    bundlePath,
  } as Record<string, unknown>;
};

beforeEach(() => {
  h.events.length = 0;
  h.finishStandby = null;
});
afterEach(() => vi.clearAllMocks());

describe('setup-server-files on a compose-ha pair and the bundle it reads', () => {
  it('rejects only after the other upload has settled, with the first failure', async () => {
    const fan = E.setupServerFiles(ctx()).then(
      () => h.events.push('fan:resolved'),
      (err: Error) => h.events.push(`fan:rejected ${err.message}`),
    );
    // Long enough for a fail-fast fan to have rejected already.
    await vi.waitFor(() => expect(h.finishStandby).not.toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    expect(h.events).toEqual(['primary:failed']);
    h.finishStandby?.();
    await fan;
    expect(h.events).toEqual([
      'primary:failed',
      'standby:done',
      'fan:rejected primary upload failed',
    ]);
  });
});
