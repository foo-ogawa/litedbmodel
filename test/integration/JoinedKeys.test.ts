/**
 * A list of keys of two columns is one of the columns of its model, also where the read joins a table that has columns of the
 * same names: `DBModel` gives the rows the generated code gives.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { dbRaw, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { JoinedKeysRepo, Order } from './authored/joined-keys-repo';

const AT = '2026-01-02 03:04:05';
const order = (shop: bigint, id: bigint, ref: string) => ({ shop, id, ref });
const key = (shop: bigint, id: bigint) => ({ shop, id });

/** What each call gives. */
const GIVES: Record<string, [args: unknown[], rows: object[]][]> = {
  found: [[[[key(1n, 1n), key(2n, 1n), key(3n, 9n)]], [order(1n, 1n, 'a'), order(1n, 1n, 'a'), order(2n, 1n, 'c')]], [[[]], []]],
  first: [[[1n, 2n], [order(1n, 2n, 'b')]]],
  either: [[[1n, 2n, 7n], [order(1n, 2n, 'b'), order(1n, 2n, 'b'), order(2n, 1n, 'c')]]],
  byTime: [[[1n, AT], [order(1n, 1n, 'a'), order(1n, 1n, 'a')]]],
  ofBoth: [[[2n, 6n], [order(1n, 2n, 'b')]]],
  byId: [[[[key(1n, 2n), key(2n, 1n)]], [order(1n, 2n, 'b'), order(1n, 2n, 'b'), order(2n, 1n, 'c')]]],
  open: [[['c'], [order(1n, 1n, 'a'), order(1n, 1n, 'a')]]],
  known: [[[], [order(1n, 2n, 'b'), order(1n, 2n, 'b'), order(2n, 1n, 'c')]]],
  alone: [[[[key(1n, 2n), key(2n, 1n)]], [order(1n, 2n, 'b'), order(2n, 1n, 'c')]]],
};

// @verifies FR-024-01, SQL-2-01, GEN-8-01
describe.each(DIALECTS)('a list of keys of two columns in a join, on %s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/joined-keys-repo.ts',
    behavior: 'JoinedKeysRepo',
    target: JoinedKeysRepo,
    tables: ['jk_orders', 'jk_lines'],
    schema: () => [
      'DROP TABLE IF EXISTS jk_lines',
      'DROP TABLE IF EXISTS jk_orders',
      `CREATE TABLE jk_orders (shop BIGINT, id BIGINT, at ${dialect === 'mysql' ? 'DATETIME' : 'TIMESTAMP'}, ref VARCHAR(20), PRIMARY KEY (shop, id))`,
      `CREATE TABLE jk_lines (id BIGINT PRIMARY KEY, shop BIGINT, at ${dialect === 'mysql' ? 'DATETIME' : 'TIMESTAMP'}, ref VARCHAR(20))`,
      `INSERT INTO jk_orders (shop, id, at, ref) VALUES (1, 1, '${AT}', 'a'), (1, 2, '2026-02-02 00:00:00', 'b'), (2, 1, '${AT}', 'c')`,
      "INSERT INTO jk_lines (id, shop, at, ref) VALUES (5, 1, '2026-03-03 00:00:00', 'x'), (6, 1, '2026-03-03 00:00:00', 'y'), (7, 2, '2026-03-03 00:00:00', 'z')",
    ],
    calls: Object.fromEntries(Object.entries(GIVES).map(([name, calls]) => [name, calls.map(([args]) => args)])),
    outside: true,
  }, dialect);

  it.each(Object.keys(GIVES))('%s gives the rows of its keys', async (name) => {
    await Middleware.run(async () => {
      await seed();
      for (const [args, rows] of GIVES[name]) {
        for (const read of [own[name], methods[name]]) {
          const given = await read(...args);
          expect((Array.isArray(given) ? given : [given]).map((r) => ({ ...r }))).toEqual(rows.map((r) => expect.objectContaining(r)));
        }
      }
    });
  });

  it('SQL in a key is of the same columns', async () => {
    await Middleware.run(async () => {
      await seed();
      const rows = await Order.find([[[Order.shop, Order.id], [[dbRaw('1 + 0') as never, 2n]]]], { join: 'INNER JOIN jk_lines ON jk_lines.id = 7', select: 'jk_orders.*' });
      expect(rows.map((r) => r.ref)).toEqual(['b']);
    });
  });
});
