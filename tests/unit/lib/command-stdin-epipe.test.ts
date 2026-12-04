/**
 * A child that exits before it has read its stdin fails with its own exit
 * status, never with an uncaught EPIPE.
 *
 * runCommandAsync writes `options.input` to the child's stdin. When the child
 * is gone before the write lands (an ssh that could not connect, with more
 * input than the pipe holds; or any child that fails at once on a busy
 * machine), the stream emits 'error'. With no listener that is an uncaught
 * exception: the CLI ends on "write EPIPE" and the child's real failure, the
 * one a caller can read or retry, is lost. Found when the e2e harness moved
 * its ssh calls onto sshRun with an ended stdin and a unit run under load
 * ended on the EPIPE of a stand-in ssh that exits at once.
 * src/lib/deploy/k8s/tls-restore.js and layer-delta.js already guard their
 * own stdin writes the same way.
 */
import type { ChildProcess } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const children = vi.hoisted(() => [] as ChildProcess[]);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      children.push(child);
      return child;
    }) as typeof actual.spawn,
  };
});

const { runCommandAsync } = await import('../../../src/lib/command.js');

beforeEach(() => {
  children.length = 0;
});

describe('runCommandAsync: stdin of a child that is already gone', () => {
  it('rejects with the exit status of a child that never read its input', async () => {
    // More than any pipe buffer holds, so part of the write is still pending
    // when the child exits.
    const input = 'x'.repeat(8 * 1024 * 1024);
    const failure = await runCommandAsync([process.execPath, '-e', 'process.exit(3)'], {
      input,
      silent: true,
      returnOutput: true,
    }).catch((err) => err);
    expect(failure).toMatchObject({ status: 3 });
    // The stream's own error has somewhere to go: without a listener Node
    // raises it as an uncaught exception.
    expect(children[0].stdin?.listenerCount('error')).toBeGreaterThan(0);
    // Let a pending EPIPE arrive inside this test.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it('still delivers the input to a child that reads it', async () => {
    const out = await runCommandAsync(['cat'], {
      input: 'piped',
      silent: true,
      returnOutput: true,
    });
    expect(String(out)).toBe('piped');
  });
});
