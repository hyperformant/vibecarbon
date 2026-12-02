/**
 * The two bodies base.js writes once for the providers:
 *   - loadCatalog: DigitalOcean's, Linode's and Vultr's fetchServerTypes;
 *   - refusalReason: every provider's read of an API error body, through
 *     its errorReason (and deleteServerAt's).
 */
import { describe, expect, it } from 'vitest';
import { loadCatalog, refusalReason } from '../../../src/lib/providers/base.js';
import {
  DigitalOceanProvider,
  HetznerProvider,
  LinodeProvider,
  ScalewayProvider,
  VultrProvider,
} from '../../../src/lib/providers/index.js';

/** A provider class's catalog statics, with a parseCatalog that keeps the `ok` items. */
function catalogClass() {
  return {
    _locationTypes: null as unknown,
    SERVER_TYPES: { fallback: {} } as Record<string, unknown>,
    parseCatalog(items: Array<{ id: string; ok: boolean }>) {
      const kept = items.filter((i) => i.ok);
      return {
        SERVER_TYPES: Object.fromEntries(kept.map((i) => [i.id, {}])),
        _locationTypes: { r1: new Set(kept.map((i) => i.id)) },
      };
    },
  };
}

describe('loadCatalog', () => {
  it('sets the parsed catalog on the class, then answers from it without walking again', async () => {
    const P = catalogClass();
    let walks = 0;
    const walk = async () => {
      walks += 1;
      return { items: [{ id: 'a', ok: true }], complete: true };
    };
    expect(await loadCatalog(P as never, walk)).toBe(true);
    expect(P.SERVER_TYPES).toEqual({ a: {} });
    expect(await loadCatalog(P as never, walk)).toBe(true);
    expect(walks).toBe(1);
  });

  it.each([
    ['an incomplete walk', async () => ({ items: [{ id: 'a', ok: true }], complete: false })],
    ['an empty walk', async () => ({ items: [], complete: true })],
    [
      'a catalog parsed to nothing',
      async () => ({ items: [{ id: 'a', ok: false }], complete: true }),
    ],
    [
      'a walk that throws',
      async () => {
        throw new Error('network');
      },
    ],
  ])('%s keeps the fallback and arms nothing', async (_what, walk) => {
    const P = catalogClass();
    expect(await loadCatalog(P as never, walk as never)).toBe(false);
    expect(P.SERVER_TYPES).toEqual({ fallback: {} });
    expect(P._locationTypes).toBeNull();
  });
});

const response = (body: string) => new Response(body, { status: 422 });

describe('refusalReason', () => {
  it.each([
    [
      DigitalOceanProvider.NAME,
      DigitalOceanProvider,
      '{"id":"unprocessable_entity","message":"Size is not available"}',
      'Size is not available',
    ],
    [
      HetznerProvider.NAME,
      HetznerProvider,
      '{"error":{"code":"uniqueness_error","message":"SSH key not unique"}}',
      'SSH key not unique',
    ],
    [
      VultrProvider.NAME,
      VultrProvider,
      '{"error":"This rule is already defined","status":400}',
      'This rule is already defined',
    ],
    [
      LinodeProvider.NAME,
      LinodeProvider,
      '{"errors":[{"reason":"Label taken"},{"reason":"Bad region","field":"region"}]}',
      'Label taken; Bad region',
    ],
    [
      ScalewayProvider.NAME,
      ScalewayProvider,
      '{"message":"resource is out of stock","type":"out_of_stock"}',
      'resource is out of stock',
    ],
  ])('%s: the reason its API gives', async (_name, Provider, body, reason) => {
    expect(await refusalReason(Provider, response(body))).toBe(reason);
  });

  it.each(
    [DigitalOceanProvider, HetznerProvider, VultrProvider, LinodeProvider, ScalewayProvider].map(
      (P) => [P.NAME, P] as const,
    ),
  )(
    '%s: "Unknown error" for a body that is not JSON, is null, or gives no reason',
    async (_name, Provider) => {
      for (const body of ['<html>502</html>', '', 'null', '{}', '{"errors":[]}']) {
        expect(await refusalReason(Provider, response(body)), body).toBe('Unknown error');
      }
    },
  );
});
