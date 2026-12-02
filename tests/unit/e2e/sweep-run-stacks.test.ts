import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isRecognizedStackFile,
  type ProbeResult,
  type RecordedResource,
  recordedResources,
  type StateStoreApi,
  sweepRunStacks,
} from '../../e2e/utils/sweep-run-stacks.ts';

const stackFile = (resources: unknown[] | undefined) => ({
  version: 3,
  checkpoint: { stack: 'organization/p/s', latest: resources ? { resources } : undefined },
});
const srv = (id: string) => ({ type: 'hcloud:index/server:Server', id, urn: `urn:${id}` });

interface Fake {
  store: StateStoreApi;
  files: Map<string, unknown>;
  removed: string[];
  calls: string[];
}

function fake(files: Record<string, unknown>, extraKeys: string[] = []): Fake {
  const map = new Map(Object.entries(files));
  const keys = [...map.keys(), ...extraKeys];
  const removed: string[] = [];
  const calls: string[] = [];
  const store: StateStoreApi = {
    async list(prefix) {
      calls.push(`list ${prefix}`);
      return { keys: keys.filter((k) => k.startsWith(prefix)), complete: true };
    },
    async read(key) {
      calls.push(`read ${key}`);
      return map.has(key) ? map.get(key) : null;
    },
    async remove(ks) {
      calls.push(`remove ${ks.join(',')}`);
      removed.push(...ks);
      return ks;
    },
  };
  return { store, files: map, removed, calls };
}

const owns = (p: string) => p === 'p';
const allGone = async (): Promise<ProbeResult> => 'gone';
const STACK = '.pulumi/stacks/p/s.json';
const BAK = '.pulumi/stacks/p/s.json.bak';
const HIST = ['.pulumi/history/p/s/s-1.history.json', '.pulumi/history/p/s/s-1.checkpoint.json'];
const LOCK = ['.pulumi/locks/organization/p/s/abc.json'];

describe('recordedResources', () => {
  it('reads checkpoint.latest.resources, dropping pulumi:* types and resources without an id', () => {
    const out = recordedResources(
      stackFile([
        { type: 'pulumi:pulumi:Stack', id: 'x' },
        { type: 'pulumi:providers:hcloud', id: 'y' },
        { type: 'hcloud:index/server:Server' },
        srv('1'),
      ]),
    );
    expect(out.map((r) => r.id)).toEqual(['1']);
  });
  it('treats an absent latest, or anything unexpected, as zero resources', () => {
    expect(recordedResources(stackFile(undefined))).toEqual([]);
    expect(recordedResources(null)).toEqual([]);
    expect(recordedResources('x')).toEqual([]);
  });
  it('recognizes only the checkpoint shape', () => {
    expect(isRecognizedStackFile(stackFile(undefined))).toBe(true);
    expect(isRecognizedStackFile(stackFile([srv('1')]))).toBe(true);
    for (const bad of [
      'x',
      null,
      {},
      { version: 4, deployment: { resources: [srv('1')] } },
      { checkpoint: { latest: { resources: 'nope' } } },
      { checkpoint: { latest: 'x' } },
    ]) {
      expect(isRecognizedStackFile(bad)).toBe(false);
    }
  });
});

describe('sweepRunStacks', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('deletes a stack, its backup, history and lock once every recorded resource reads 404', async () => {
    const f = fake({ [STACK]: stackFile([srv('1'), srv('2')]), [BAK]: stackFile([]) }, [
      ...HIST,
      ...LOCK,
      '.pulumi/history/p/s-other/x.json',
    ]);
    const r = await sweepRunStacks('T', owns, f.store, allGone);
    expect(r.deleted).toEqual(['p/s']);
    expect(r.kept).toEqual([]);
    expect([...f.removed].sort()).toEqual([STACK, BAK, ...HIST, ...LOCK].sort());
  });

  it('counts a stack with zero resources as gone', async () => {
    const f = fake({ [STACK]: stackFile(undefined) });
    const probe = vi.fn(allGone);
    const r = await sweepRunStacks('T', owns, f.store, probe);
    expect(r.deleted).toEqual(['p/s']);
    expect(probe).not.toHaveBeenCalled();
  });

  it('keeps a stack while any recorded resource still answers', async () => {
    const f = fake({ [STACK]: stackFile([srv('1'), srv('2')]) });
    const r = await sweepRunStacks('T', owns, f.store, async (res: RecordedResource) =>
      res.id === '2' ? 'present' : 'gone',
    );
    expect(r).toEqual({ deleted: [], kept: ['p/s'] });
    expect(f.removed).toEqual([]);
  });

  it('keeps a stack whose resource type has no probe (unknown)', async () => {
    const f = fake({ [STACK]: stackFile([srv('1')]) });
    const r = await sweepRunStacks('T', owns, f.store, async () => 'unknown');
    expect(r.kept).toEqual(['p/s']);
    expect(f.removed).toEqual([]);
  });

  it('keeps a stack whose file cannot be read', async () => {
    const f = fake({}, [STACK]);
    const r = await sweepRunStacks('T', owns, f.store, allGone);
    expect(r).toEqual({ deleted: [], kept: ['p/s'] });
    expect(f.removed).toEqual([]);
  });

  it('decides on an orphan .bak when the stack file is gone', async () => {
    const f = fake({ [BAK]: stackFile([srv('1')]) });
    const probe = vi.fn(allGone);
    const r = await sweepRunStacks('T', owns, f.store, probe);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(r.deleted).toEqual(['p/s']);
    expect(f.removed).toEqual([BAK]);
  });

  it('prefers the stack file over the backup when both exist', async () => {
    const f = fake({ [STACK]: stackFile([srv('1')]), [BAK]: stackFile([srv('2')]) });
    const seen: string[] = [];
    await sweepRunStacks('T', owns, f.store, async (res) => {
      seen.push(res.id);
      return 'gone';
    });
    expect(seen).toEqual(['1']);
  });

  it('touches only owned projects', async () => {
    const f = fake({
      [STACK]: stackFile([srv('1')]),
      '.pulumi/stacks/other/s.json': stackFile([srv('9')]),
    });
    const r = await sweepRunStacks('T', owns, f.store, allGone);
    expect(r.deleted).toEqual(['p/s']);
    expect(f.removed.every((k) => !k.includes('other'))).toBe(true);
    expect(f.calls.some((c) => c.includes('other/s.json'))).toBe(false);
  });

  it('reads each stack just before deciding, not from the listing', async () => {
    const f = fake({ [STACK]: stackFile([srv('1')]) }, HIST);
    await sweepRunStacks('T', owns, f.store, async () => {
      f.calls.push('probe');
      return 'gone';
    });
    const iRead = f.calls.indexOf(`read ${STACK}`);
    const iProbe = f.calls.indexOf('probe');
    const iRemove = f.calls.findIndex((c) => c.startsWith('remove'));
    expect(iRead).toBeGreaterThan(-1);
    expect(iRead).toBeLessThan(iProbe);
    expect(iProbe).toBeLessThan(iRemove);
  });

  it('removes the stack file last, so a half-finished delete is found again', async () => {
    const f = fake({ [STACK]: stackFile([]) }, HIST);
    await sweepRunStacks('T', owns, f.store, allGone);
    expect(f.removed[f.removed.length - 1]).toBe(STACK);
  });

  it('keeps the stack when a remove leaves keys behind', async () => {
    const f = fake({ [STACK]: stackFile([]) }, HIST);
    f.store.remove = async (ks) => ks.filter((k) => !k.includes('history'));
    const r = await sweepRunStacks('T', owns, f.store, allGone);
    expect(r).toEqual({ deleted: [], kept: ['p/s'] });
  });

  it('keeps stacks when the history listing is incomplete', async () => {
    const f = fake({ [STACK]: stackFile([]) });
    const list = f.store.list;
    f.store.list = async (p) =>
      p.startsWith('.pulumi/history') ? { keys: [], complete: false } : list(p);
    const r = await sweepRunStacks('T', owns, f.store, allGone);
    expect(r.kept).toEqual(['p/s']);
    expect(f.removed).toEqual([]);
  });

  it('deletes nothing when the stacks listing is incomplete (a stale .bak must not decide)', async () => {
    const f = fake({ [STACK]: stackFile([srv('1')]), [BAK]: stackFile([]) });
    const list = f.store.list;
    f.store.list = async (p) =>
      p === '.pulumi/stacks/' ? { keys: [BAK], complete: false } : list(p);
    const probe = vi.fn(allGone);
    const r = await sweepRunStacks('T', owns, f.store, probe);
    expect(f.removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(r).toEqual({ deleted: [], kept: ['p/s'] });
    expect(warn).toHaveBeenCalled();
  });

  it('keeps a stack with a pending operation (an in-flight create may exist at the provider)', async () => {
    const file = stackFile([]);
    (file.checkpoint.latest as Record<string, unknown>).pending_operations = [
      { type: 'creating', resource: { urn: 'urn:x', type: 'hcloud:index/server:Server' } },
    ];
    const f = fake({ [STACK]: file });
    const r = await sweepRunStacks('T', owns, f.store, allGone);
    expect(r).toEqual({ deleted: [], kept: ['p/s'] });
    expect(f.removed).toEqual([]);
  });

  it('deletes a stack whose pending_operations is an empty list', async () => {
    const file = stackFile([]);
    (file.checkpoint.latest as Record<string, unknown>).pending_operations = [];
    const f = fake({ [STACK]: file });
    expect((await sweepRunStacks('T', owns, f.store, allGone)).deleted).toEqual(['p/s']);
  });

  it('removes in separate calls, in order: history and locks, then the backup, then the stack file', async () => {
    const f = fake({ [STACK]: stackFile([]), [BAK]: stackFile([]) }, [...HIST, ...LOCK]);
    await sweepRunStacks('T', owns, f.store, allGone);
    const removes = f.calls
      .filter((c) => c.startsWith('remove '))
      .map((c) => c.slice(7).split(','));
    expect(removes.length).toBe(3);
    expect([...removes[0]].sort()).toEqual([...HIST, ...LOCK].sort());
    expect(removes[1]).toEqual([BAK]);
    expect(removes[2]).toEqual([STACK]);
  });

  it('leaves the stack file when the backup removal fails', async () => {
    const f = fake({ [STACK]: stackFile([]), [BAK]: stackFile([]) });
    f.store.remove = async (ks) => {
      f.removed.push(...ks);
      return ks.filter((k) => k !== BAK);
    };
    const r = await sweepRunStacks('T', owns, f.store, allGone);
    expect(r.kept).toEqual(['p/s']);
    expect(f.removed).not.toContain(STACK);
  });

  it('runs at most 4 probes at a time', async () => {
    const f = fake({ [STACK]: stackFile(Array.from({ length: 12 }, (_, i) => srv(String(i)))) });
    let active = 0;
    let peak = 0;
    await sweepRunStacks('T', owns, f.store, async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return 'gone';
    });
    expect(peak).toBe(4);
  });

  it('never throws: a failing list, read, probe or remove is a warning', async () => {
    const boom = async () => {
      throw new Error('boom');
    };
    const mk = () => fake({ [STACK]: stackFile([srv('1')]) });

    const a = mk();
    a.store.list = boom;
    await expect(sweepRunStacks('T', owns, a.store, allGone)).resolves.toEqual({
      deleted: [],
      kept: [],
    });

    const b = mk();
    b.store.read = boom;
    await expect(sweepRunStacks('T', owns, b.store, allGone)).resolves.toEqual({
      deleted: [],
      kept: ['p/s'],
    });

    const c = mk();
    await expect(sweepRunStacks('T', owns, c.store, boom)).resolves.toEqual({
      deleted: [],
      kept: ['p/s'],
    });

    const d = mk();
    d.store.remove = boom;
    await expect(sweepRunStacks('T', owns, d.store, allGone)).resolves.toEqual({
      deleted: [],
      kept: ['p/s'],
    });
    expect(warn).toHaveBeenCalled();
  });

  it('keeps a stack file it does not recognize, never probing', async () => {
    for (const bad of ['x', {}, { version: 4, deployment: { resources: [srv('1')] } }]) {
      const f = fake({ [STACK]: bad });
      const probe = vi.fn(async (): Promise<ProbeResult> => 'present');
      const r = await sweepRunStacks('T', owns, f.store, probe);
      expect(r.deleted).toEqual([]);
      expect(r.kept).toEqual(['p/s']);
      expect(f.removed).toEqual([]);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it('keeps a stack with a compressed stack file beside a leftover backup', async () => {
    for (const ext of ['gz', 'zst']) {
      const f = fake({ [BAK]: stackFile([]) }, [`.pulumi/stacks/p/s.json.${ext}`]);
      const r = await sweepRunStacks('T', owns, f.store, allGone);
      expect(r.deleted).toEqual([]);
      expect(r.kept).toEqual(['p/s']);
      expect(f.removed).toEqual([]);
    }
  });

  it('lists only the prefix it is given', async () => {
    const f = fake({ [STACK]: stackFile([]) });
    await sweepRunStacks('T', owns, f.store, allGone, '.pulumi/stacks/p/');
    expect(f.calls[0]).toBe('list .pulumi/stacks/p/');
  });
});

// A project's state file has a copy in the same bucket
// (vibecarbon/<project>/state.json, src/lib/state-copy.js). A clean final
// destroy deletes it; a run that died before then leaves it.
describe('the state copy goes with the project last stack', () => {
  const COPY = 'vibecarbon/p/state.json';
  const LIVE_COPY = 'vibecarbon/live/state.json';
  const ownsBoth = (p: string) => p === 'p' || p === 'live';

  it("a stale project's copy is removed with its stacks, and a live project's is left", async () => {
    const f = fake({
      [STACK]: stackFile([srv('1')]),
      '.pulumi/stacks/live/s.json': stackFile([srv('2')]),
      [COPY]: { rev: 3 },
      [LIVE_COPY]: { rev: 9 },
    });
    const probe = async (r: RecordedResource): Promise<ProbeResult> =>
      r.id === '1' ? 'gone' : 'present';

    const { deleted, kept } = await sweepRunStacks('[t]', ownsBoth, f.store, probe);

    expect(deleted).toEqual(['p/s']);
    expect(kept).toEqual(['live/s']);
    expect(f.removed).toContain(COPY);
    expect(f.removed).not.toContain(LIVE_COPY);
  });

  it('a copy with no stack at all goes too: a deploy that died before its first stack sent one', async () => {
    const f = fake({ [COPY]: { rev: 1 } });
    await sweepRunStacks('[t]', owns, f.store, allGone);
    expect(f.removed).toEqual([COPY]);
  });

  it("another project's copy is never touched", async () => {
    const f = fake({ [STACK]: stackFile([]), 'vibecarbon/other/state.json': { rev: 1 } });
    await sweepRunStacks('[t]', owns, f.store, allGone);
    expect(f.removed).not.toContain('vibecarbon/other/state.json');
  });

  it("a sweep of one project lists only that project's copy", async () => {
    const f = fake({ [STACK]: stackFile([]), [COPY]: { rev: 1 } });
    await sweepRunStacks('[t]', owns, f.store, allGone, '.pulumi/stacks/p/');
    expect(f.calls).toContain('list vibecarbon/p/');
    expect(f.removed).toContain(COPY);
  });

  it('an incomplete stack listing removes no copy', async () => {
    const f = fake({ [COPY]: { rev: 1 } });
    f.store.list = async () => ({ keys: [COPY], complete: false });
    await sweepRunStacks('[t]', owns, f.store, allGone);
    expect(f.removed).toEqual([]);
  });
});
