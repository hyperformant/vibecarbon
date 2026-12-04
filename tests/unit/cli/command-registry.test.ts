import { describe, expect, it } from 'vitest';
import { buildSpec } from '../../../src/add.js';
import { KNOWN_COMMANDS } from '../../../src/cli.js';
import { COMMANDS, loadAllSpecs } from '../../../src/lib/cli/command-registry.js';
import { readRepoFile } from '../../_shared/source-files.js';

const dispatched = [...readRepoFile('src', 'cli.js').matchAll(/^\s+case '([a-z-]+)':/gm)]
  .map((m) => m[1])
  .sort();

const specs = await loadAllSpecs();

type AnySpec = {
  summary?: string;
  flags?: { name: string; description?: string }[];
  positional?: { name: string; description?: string }[];
};
const texts = (spec: AnySpec): [string, string][] => [
  ['summary', spec.summary ?? ''],
  ...(spec.flags ?? []).map((f): [string, string] => [
    `flag -${f.name} description`,
    f.description ?? '',
  ]),
  ...(spec.positional ?? []).map((p): [string, string] => [
    `positional ${p.name} description`,
    p.description ?? '',
  ]),
];

describe('command registry', () => {
  it('covers exactly the commands cli.js dispatches (aliases aside)', () => {
    expect(dispatched.length).toBeGreaterThan(15);
    expect(COMMANDS.map((e) => e.name).sort()).toEqual(dispatched);
  });

  it('keeps the hand-written KNOWN_COMMANDS equal to the registry names plus their aliases', () => {
    const registered = COMMANDS.flatMap((e) => [e.name, ...(e.aliases ?? [])]).sort();
    // The one legitimate difference: `?` is an alias of `next` that cli.js
    // routes before it consults KNOWN_COMMANDS, so the list does not carry it.
    expect([...KNOWN_COMMANDS].sort()).toEqual(registered.filter((n) => n !== '?'));
  });

  it('gives `next` the ? alias and no other command an alias', () => {
    expect(COMMANDS.find((e) => e.name === 'next')?.aliases).toEqual(['?']);
    expect(COMMANDS.filter((e) => e.aliases).map((e) => e.name)).toEqual(['next']);
  });

  it('groups commands into the three help categories', () => {
    const by = (cat: string) => COMMANDS.filter((e) => e.category === cat).map((e) => e.name);
    expect(by('dev')).toEqual([
      'next',
      'create',
      'up',
      'down',
      'status',
      'reset',
      'add',
      'remove',
      'configure',
      'upgrade',
      'telemetry',
    ]);
    expect(by('deploy')).toEqual([
      'deploy',
      'destroy',
      'backup',
      'restore',
      'failover',
      'scale',
      'update',
    ]);
    expect(by('debug')).toEqual(['shell', 'diagnose', 'console', 'access']);
  });

  // Which commands read the state copy when they start and send it when they
  // end (src/cli.js, lib/state-copy.js). A new command is placed on purpose:
  // the local dev loop must work offline, and a command that works on a
  // deployed environment must never run on a stale record.
  it('every command says whether it syncs the state copy', () => {
    for (const entry of COMMANDS) {
      expect(typeof entry.syncsState, entry.name).toBe('boolean');
    }
    expect(
      COMMANDS.filter((e) => e.syncsState)
        .map((e) => e.name)
        .sort(),
    ).toEqual(
      [
        'next',
        'status',
        'configure',
        'deploy',
        'destroy',
        'backup',
        'restore',
        'failover',
        'scale',
        'update',
        'shell',
        'diagnose',
        'console',
        'access',
      ].sort(),
    );
  });

  describe.each(specs.map(({ entry, spec }) => [entry.name, entry, spec] as const))(
    '%s',
    (_n, entry, spec) => {
      it('loads a spec with the same name', () => {
        expect(spec.name).toBe(entry.name);
      });
      it('has a non-empty summary', () => {
        expect(typeof spec.summary).toBe('string');
        expect(spec.summary.trim()).not.toBe('');
        expect(spec.summary).not.toContain('\n');
      });
      it('has no em or en dashes in any summary or description', () => {
        for (const [field, text] of texts(spec)) {
          expect(text, `${entry.name} ${field}: use a comma, colon or period`).not.toMatch(
            /[\u2014\u2013]/,
          );
        }
      });
      it('has no <, >, { or } outside backtick code spans (MDX would not compile)', () => {
        for (const [field, text] of texts(spec)) {
          const bare = text.replace(/`[^`]*`/g, '');
          expect(
            bare,
            `${entry.name} ${field}: bare < > { } break the cli.mdx MDX compile (flag tables are generated from SPEC). Wrap it in backticks or reword.`,
          ).not.toMatch(/[<>{}]/);
        }
      });
      it('describes every flag', () => {
        for (const f of spec.flags ?? []) {
          expect(f.description?.trim(), `-${f.name}`).toBeTruthy();
        }
      });
      it('includes the universal -h and -v flags', () => {
        const names = (spec.flags ?? []).map((f: { name: string }) => f.name);
        expect(names).toContain('h');
        expect(names).toContain('v');
      });
    },
  );

  it('add loads the same spec buildSpec() produces', () => {
    const add = specs.find((s) => s.entry.name === 'add')?.spec;
    expect(add).toEqual(buildSpec());
  });
});
