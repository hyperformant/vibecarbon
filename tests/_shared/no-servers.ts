import { vi } from 'vitest';
import { PROVIDERS } from '../../src/lib/providers/index.js';

/**
 * Every provider answers an empty, whole server listing, as an account with no
 * other project's servers does. The destroy sweeps read the servers before a
 * delete by name (assertNoForeignNameClaim), and a test about what the sweep
 * deletes has no servers to fake. Undone by `vi.restoreAllMocks()`.
 */
export function stubNoServers(): void {
  for (const Provider of Object.values(PROVIDERS)) {
    vi.spyOn(Provider.prototype, 'listServersDetailed').mockResolvedValue({
      items: [],
      complete: true,
    });
  }
}
