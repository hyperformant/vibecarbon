/**
 * sweepAll, the loop under sweep-project.ts: one provider failing never stops
 * the others, each section names itself first, and the failures come back
 * naming each provider.
 */
import { expect, it } from 'vitest';
import { sweepAll } from '../../e2e/utils/sweep-all.js';

const counts = { servers: 0 } as never;
const ok = { counts, enumFailed: false };
const providers = ['hetzner', 'digitalocean', 'linode'].map((id) => ({ id, token: 't' }));

function run(behave: Record<string, () => Promise<unknown>>) {
  const log: string[] = [];
  const ran: string[] = [];
  const failed = sweepAll({
    names: ['testapp-x'],
    providers,
    log: (l) => log.push(l),
    sweep: async ({ id }) => {
      log.push(`<call ${id}>`);
      ran.push(id);
      return (await (behave[id]?.() ?? ok)) as typeof ok;
    },
  });
  return { failed, log, ran };
}

it('a provider that throws does not stop the others, and is named', async () => {
  const { failed, ran } = run({ digitalocean: async () => Promise.reject(new Error('boom')) });
  expect(await failed).toEqual(['digitalocean (testapp-x): boom']);
  expect(ran).toEqual(['hetzner', 'digitalocean', 'linode']);
});

it('a listing that could not be read is a failure naming its provider', async () => {
  const { failed } = run({ linode: async () => ({ counts, enumFailed: true }) });
  expect(await failed).toEqual(['linode (testapp-x): a listing could not be read to its end']);
});

it('a provider that hangs until its own bound fails then, and the rest still run', async () => {
  const { failed, ran } = run({
    hetzner: () =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 100)),
  });
  expect(await failed).toEqual(['hetzner (testapp-x): timed out']);
  expect(ran).toEqual(['hetzner', 'digitalocean', 'linode']);
});

it('names each section before its sweep starts', async () => {
  const { failed, log } = run({});
  expect(await failed).toEqual([]);
  expect(log.slice(0, 3)).toEqual([
    '[sweep-project] testapp-x (hetzner): sweeping...',
    '<call hetzner>',
    'testapp-x (hetzner): {"servers":0}',
  ]);
  expect(log.indexOf('[sweep-project] testapp-x (digitalocean): sweeping...')).toBeLessThan(
    log.indexOf('<call digitalocean>'),
  );
});

it('lists every failed provider', async () => {
  const { failed } = run({
    hetzner: async () => Promise.reject(new Error('a')),
    linode: async () => Promise.reject(new Error('b')),
  });
  expect(await failed).toHaveLength(2);
});
