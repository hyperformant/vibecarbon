/**
 * The dev-port probes: the template's (carbon/scripts/lib/port-probe.js, used
 * by dev.js) and the CLI's (isPortInUse in src/up.js, which decides the port
 * offset). A port is free only when nothing holds it on IPv4 or IPv6. A probe
 * that binds 0.0.0.0 alone calls a port free while another project's Vite
 * listens on [::1], which is where the browser's `localhost` goes.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isPortFree } from '../../../carbon/scripts/lib/port-probe.js';
import { isPortInUse } from '../../../src/up.js';

const ROOT = join(__dirname, '..', '..', '..');

let server: Server | null = null;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

/** Listen on an OS-picked port of `host`; null when the host has no such address. */
const listenOn = (host: string) =>
  new Promise<number | null>((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(null));
    s.listen({ port: 0, host, ipv6Only: true }, () => {
      server = s;
      resolve((s.address() as { port: number }).port);
    });
  });

describe.each(['127.0.0.1', '0.0.0.0', '::1', '::'])('a listener on %s', (host) => {
  it('makes the port busy for both probes, and free again once it is gone', async (ctx) => {
    const port = await listenOn(host);
    if (port === null) return ctx.skip(); // a machine without IPv6

    expect(await isPortFree(port)).toBe(false);
    expect(await isPortInUse(port)).toBe(true);

    await new Promise<void>((r) => server?.close(() => r()));
    server = null;
    expect(await isPortFree(port)).toBe(true);
    expect(await isPortInUse(port)).toBe(false);
  });
});

describe('the dev servers keep the ports the banner prints', () => {
  it('dev.js probes through the shared helper, not a bind of its own', () => {
    const devJs = readFileSync(join(ROOT, 'carbon/scripts/dev.js'), 'utf-8');
    expect(devJs).toContain("from './lib/port-probe.js'");
    expect(devJs).not.toMatch(/\.listen\(/);
  });

  // Without strictPort Vite moves to the next port when its own is taken,
  // while dev.js goes on printing (and the API goes on trusting) the old one.
  it('Vite fails on a busy port instead of taking the next one', () => {
    const viteConfig = readFileSync(join(ROOT, 'carbon/vite.config.ts'), 'utf-8');
    expect(viteConfig).toMatch(/port: vitePort,[\s\S]{0,200}strictPort: true/);
  });

  // `carbon8 up` writes VITE_DEV_PORT_OFFSET to .env.local when it shifts the
  // ports, and Vite loads that file into the tests' import.meta.env: three
  // suites that build service URLs then fail on that machine only.
  it("the template's tests pin the port offset instead of reading .env.local", () => {
    const vitestConfig = readFileSync(join(ROOT, 'carbon/vitest.config.ts'), 'utf-8');
    expect(vitestConfig).toMatch(/env: \{[^}]*VITE_DEV_PORT_OFFSET: ''/);
  });
});
