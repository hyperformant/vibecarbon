/**
 * The telemetry page (carbon8.dev/docs/telemetry) promises "the command name
 * only, never arguments". The CLI's first word is whatever the user typed, a
 * mistyped argument included, so only a command the CLI has may be reported.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KNOWN_COMMANDS, reportsTelemetry } from '../../../src/cli.js';

describe('reportsTelemetry', () => {
  it('reports every command the CLI has, except telemetry itself', () => {
    for (const command of KNOWN_COMMANDS) {
      expect(reportsTelemetry(command), command).toBe(command !== 'telemetry');
    }
  });

  it.each(['my-secret-project', 'depoly', 'hunter2', '--help', '', undefined])(
    'does not report the unknown first word %j',
    (word) => {
      expect(reportsTelemetry(word)).toBe(false);
    },
  );
});

describe('src/cli.js', () => {
  // Both senders take the raw first word, so each call must sit behind the gate.
  it.each(['recordCommandStart(command)', 'reportCrash(command, error)'])(
    'calls %s only behind reportsTelemetry(command)',
    (call) => {
      const source = readFileSync(join(__dirname, '..', '..', '..', 'src/cli.js'), 'utf-8');
      const lines = source.split('\n').filter((line) => line.includes(call));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).toContain('if (reportsTelemetry(command))');
    },
  );
});
