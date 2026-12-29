import { describe, it, expect } from 'vitest';
import { type AsyncConnectionPool, type RoutingConfig } from '../../src/scp';
import { resolvePool, withWriter } from '../../src/scp/connection-routing';
import { defaultRegistry } from '../helpers/registry';
import { request } from '../helpers/requests';

// A fake pool IDENTITY: `resolvePool` returns the pool by reference and never acquires, so a bare
// object stands in for a real AsyncConnectionPool — this is a pure routing unit test (no live DB), the
// TS analogue of the go/python/php `_FakePool` routing tests.
function fakePool(label: string): AsyncConnectionPool {
  return {
    async acquire(): Promise<never> {
      throw new Error(`fake pool ${label} must not be acquired in a routing unit test`);
    },
    async release(): Promise<void> {},
  };
}

/** A database with a reader and a distinct writer, as a routing config of its own. */
function database(label: string) {
  const reader = fakePool(`${label} reader`);
  const writer = fakePool(`${label} writer`);
  const routing: RoutingConfig = { registry: defaultRegistry({ reader, writer }) };
  return { reader, writer, routing, pair: routing.registry.pairFor(undefined) };
}

// @verifies RW-3, MDB-1
describe('withWriter of one database', () => {
  it('sends the reads of that database to its writer, and the reads of another database to its reader', async () => {
    const a = database('a');
    const b = database('b');
    await request(() =>
      withWriter(async () => {
        expect(resolvePool({ write: false }, a.routing)).toBe(a.writer);
        expect(resolvePool({ write: false }, b.routing)).toBe(b.reader);
      }, a.pair),
    );
  });

  it('a request that used the writer of one database reads another database from its reader', async () => {
    const a = database('a');
    const b = database('b');
    await request(async () => {
      expect(resolvePool({ write: true }, a.routing)).toBe(a.writer);
      expect(resolvePool({ write: false }, a.routing)).toBe(a.writer);
      expect(resolvePool({ write: false }, b.routing)).toBe(b.reader);
    });
  });
});
