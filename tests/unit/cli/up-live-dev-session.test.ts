/**
 * `carbon8 up` reclaims a port from this project's orphaned dev servers, but
 * never from a dev session that is still running (in another terminal, or
 * started by an agent). It stops instead, and names the session: killing it
 * would take a working environment away from whoever is using it, and
 * shifting the ports would recreate the containers under it.
 */
import * as p from '@clack/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNoLiveDevSession } from '../../../src/up.js';
import { readRepoFile } from '../../_shared/source-files.js';

describe('assertNoLiveDevSession', () => {
  afterEach(() => vi.restoreAllMocks());

  const silence = () => ({
    exit: vi.spyOn(process, 'exit').mockImplementation((() => {}) as () => never),
    error: vi.spyOn(p.log, 'error').mockImplementation(() => {}),
    info: vi.spyOn(p.log, 'info').mockImplementation(() => {}),
  });

  it('does nothing when no session is running', () => {
    const { exit, error } = silence();
    assertNoLiveDevSession([]);
    expect(exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('exits 1, naming the session and both ways to stop it', () => {
    const { exit, error, info } = silence();
    assertNoLiveDevSession([4242]);
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(error.mock.calls[0][0])).toContain(
      "This project's dev environment is already running (PID 4242)",
    );
    const hint = String(info.mock.calls[0][0]);
    expect(hint).toContain('Ctrl+C in its terminal');
    expect(hint).toContain('kill 4242');
    expect(hint).toContain('carbon8 up');
  });

  it('runs before the port offset is moved', () => {
    const text = readRepoFile('src/up.js');
    const run = text.slice(text.indexOf('export async function run('));
    expect(run.indexOf('assertNoLiveDevSession(live)')).toBeGreaterThan(
      run.indexOf('reclaimOrphanPorts('),
    );
    expect(run.indexOf('assertNoLiveDevSession(live)')).toBeLessThan(
      run.indexOf('findFreeOffset('),
    );
  });
});
