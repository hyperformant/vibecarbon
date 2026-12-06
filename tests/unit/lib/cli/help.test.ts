import { describe, expect, it } from 'vitest';
import { formatExampleCommand, formatExamples, renderHelp } from '../../../../src/lib/cli/help.js';

// Strip ANSI escapes so assertions on text content don't depend on
// terminal-specific color codes leaking into snapshots.
function strip(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping is intentional.
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('renderHelp', () => {
  it('renders title, usage, flags, and examples for a basic command', () => {
    const out = strip(
      renderHelp({
        name: 'backup',
        summary: 'Create or manage database backups',
        positional: [{ name: 'env', optional: true, description: 'Environment seed' }],
        flags: [
          { name: 'h', boolean: true, description: 'Show help' },
          { name: 'l', boolean: true, description: 'List backups' },
          { name: 'env', value: '<name>', description: 'Environment seed' },
          {
            name: 'action',
            value: '<verb>',
            enum: ['create', 'list', 'download'],
            description: 'Action seed',
          },
        ],
        examples: [
          { command: 'carbon8 backup', description: 'prompts for env and action' },
          { command: 'carbon8 backup prod -l', description: 'list prod backups' },
        ],
      }),
    );

    // Title.
    expect(out).toContain('Carbon8 Backup - Create or manage database backups');
    // Usage.
    expect(out).toContain('carbon8 backup [env] [flags]');
    // Argument table (positional shows up as [optional]).
    expect(out).toContain('[env]');
    // Flag table — single-dash forms only, never double-dash.
    expect(out).toContain('-h');
    expect(out).toContain('-l');
    expect(out).toContain('-env <name>');
    // Enum values surface in the description.
    expect(out).toContain('(create|list|download)');
    // Examples.
    expect(out).toContain('carbon8 backup');
    expect(out).toContain('# prompts for env and action');
    expect(out).toContain('# list prod backups');
  });

  it('lists helpEnum, not the whole enum, beside a flag', () => {
    const out = strip(
      renderHelp({
        name: 'deploy',
        flags: [
          {
            name: 'mode',
            value: '<mode>',
            enum: ['compose', 'compose-ha', 'k8s'],
            helpEnum: ['compose', 'k8s'],
          },
        ],
      }),
    );
    expect(out).toContain('(compose|k8s)');
    expect(out).not.toContain('compose-ha');
  });

  it('NEVER renders double-dash flag forms', () => {
    const out = strip(
      renderHelp({
        name: 'add',
        flags: [
          { name: 'h', boolean: true, description: 'Show help' },
          { name: 'online', boolean: true, description: 'Fetch the latest bundles from GitHub' },
        ],
      }),
    );
    expect(out).not.toMatch(/--/);
  });

  it('omits sections that have no content', () => {
    const out = strip(renderHelp({ name: 'simple', summary: 'no flags or args' }));
    expect(out).toContain('Carbon8 Simple - no flags or args');
    expect(out).toContain('USAGE');
    expect(out).toContain('carbon8 simple');
    expect(out).not.toContain('ARGUMENTS');
    expect(out).not.toContain('FLAGS');
    expect(out).not.toContain('EXAMPLES');
  });

  it('formats required vs optional positionals distinctly', () => {
    const required = strip(renderHelp({ name: 'x', positional: [{ name: 'feature' }] }));
    expect(required).toContain('carbon8 x <feature>');
    expect(required).toContain('<feature>');

    const optional = strip(
      renderHelp({ name: 'x', positional: [{ name: 'env', optional: true }] }),
    );
    expect(optional).toContain('carbon8 x [env]');
    expect(optional).toContain('[env]');
  });

  it('formats variadic positionals with ellipsis', () => {
    const out = strip(
      renderHelp({
        name: 'add',
        positional: [{ name: 'features', variadic: true, optional: true }],
      }),
    );
    expect(out).toContain('carbon8 add [features...]');
  });

  it('renders trailing newline so the output is terminal-clean', () => {
    const out = renderHelp({ name: 'x' });
    expect(out.endsWith('\n')).toBe(true);
  });
});

describe('formatExampleCommand', () => {
  const CYAN = '\x1b[36m';
  const RESET = '\x1b[0m';

  it('colours `carbon8 <command>` cyan and leaves the rest plain', () => {
    expect(formatExampleCommand('carbon8 backup prod -l')).toBe(
      `${CYAN}carbon8${RESET} ${CYAN}backup${RESET} prod -l`,
    );
  });

  it('colours a bare `carbon8 <command>`', () => {
    expect(formatExampleCommand('carbon8 up')).toBe(`${CYAN}carbon8${RESET} ${CYAN}up${RESET}`);
  });

  it('leaves a non-carbon8 line untouched', () => {
    expect(formatExampleCommand('cd my-app')).toBe('cd my-app');
  });

  it('leaves a bare `carbon8` with no command untouched except the word itself', () => {
    expect(formatExampleCommand('carbon8')).toBe(`${CYAN}carbon8${RESET}`);
  });
});

describe('renderHelp EXAMPLES colouring', () => {
  it('renders example commands via formatExampleCommand and comments in gray', () => {
    const out = renderHelp({
      name: 'backup',
      summary: 'x',
      examples: [{ command: 'carbon8 backup prod -l', description: 'list prod backups' }],
    });
    expect(out).toContain(formatExampleCommand('carbon8 backup prod -l'));
    expect(out).toContain('\x1b[90m# list prod backups\x1b[0m');
    expect(out).not.toContain('\x1b[2m# list prod backups');
  });
});

describe('formatExampleCommand whitespace', () => {
  const CYAN = '\x1b[36m';
  const RESET = '\x1b[0m';
  it('preserves leading and trailing whitespace around a coloured command', () => {
    expect(formatExampleCommand('  carbon8 up\n')).toBe(
      `  ${CYAN}carbon8${RESET} ${CYAN}up${RESET}\n`,
    );
  });
});

describe('formatExamples', () => {
  it('renders comment, commands, and a trailing blank per group', () => {
    const lines = formatExamples([
      { description: 'Create a new project', commands: ['carbon8 create my-app', 'cd my-app'] },
      { commands: ['carbon8 up'] },
    ]).map(strip);
    expect(lines).toEqual([
      '  # Create a new project',
      '  carbon8 create my-app',
      '  cd my-app',
      '',
      '  carbon8 up',
      '',
    ]);
  });

  it('is what renderHelp uses for its EXAMPLES section', () => {
    const out = renderHelp({
      name: 'backup',
      summary: 'x',
      examples: [{ command: 'carbon8 backup prod -l', description: 'list prod backups' }],
    });
    const expected = formatExamples([
      { description: 'list prod backups', commands: ['carbon8 backup prod -l'] },
    ]);
    expect(out).toContain(expected.join('\n').trimEnd());
  });
});
