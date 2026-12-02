import type { ProjectSweep } from './sweep-provider.js';

export interface SweepProvider {
  id: string;
  token: string;
}

/**
 * Sweep every named project on every provider. One provider's failure never
 * stops the others: a sweep that dies in the middle leaves the rest unswept,
 * which is how a DigitalOcean hang hid three providers (2026-12-01). Each
 * section names itself before it starts, so a stall names the provider.
 * Returns one line per provider that threw or could not read a listing.
 */
export async function sweepAll(o: {
  names: string[];
  providers: SweepProvider[];
  sweep: (provider: SweepProvider, name: string) => Promise<ProjectSweep>;
  log?: (line: string) => void;
}): Promise<string[]> {
  const log = o.log ?? console.log;
  const failed: string[] = [];
  for (const name of o.names) {
    for (const provider of o.providers) {
      const { id } = provider;
      log(`[sweep-project] ${name} (${id}): sweeping...`);
      try {
        const { counts, enumFailed } = await o.sweep(provider, name);
        log(`${name} (${id}): ${JSON.stringify(counts)}`);
        if (enumFailed) failed.push(`${id} (${name}): a listing could not be read to its end`);
      } catch (e) {
        failed.push(`${id} (${name}): ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  return failed;
}
