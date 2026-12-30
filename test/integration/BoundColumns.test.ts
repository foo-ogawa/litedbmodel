/**
 * A column of every kind, and a class that converts its rows itself: the models the generated code gives are those of `find`.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { ColumnsRepo } from './authored/columns-repo';

// @verifies GEN-8-1, COL-3
describe.each(DIALECTS)('%s', (dialect) => {
  const T = {
    postgres: { at: 'TIMESTAMP(3)', uuid: 'UUID', json: 'JSONB', texts: 'TEXT[]', value: "'{a,b}'", bytes: 'BYTEA', raw: "'\\x00ff01'" },
    mysql: { at: 'DATETIME(3)', uuid: 'CHAR(36)', json: 'JSON', texts: 'JSON', value: `'["a","b"]'`, bytes: 'BLOB', raw: "X'00ff01'" },
    sqlite: { at: 'TEXT', uuid: 'TEXT', json: 'JSON', texts: 'TEXT', value: `'["a","b"]'`, bytes: 'BLOB', raw: "X'00ff01'" },
  }[dialect];
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/columns-repo.ts',
    behavior: 'ColumnsRepo',
    target: ColumnsRepo,
    tables: ['ck_items', 'ck_owners'],
    loaded: { withOwner: ['of'], owners: ['items'] },
    schema: () => [
      'DROP TABLE IF EXISTS ck_items', 'DROP TABLE IF EXISTS ck_owners',
      `CREATE TABLE ck_items (id BIGINT PRIMARY KEY, b BOOLEAN, m DECIMAL(30, 5), f DOUBLE PRECISION, t VARCHAR(20), u ${T.uuid}, at ${T.at}, d DATE, j ${T.json}, ts ${T.texts}, owner BIGINT, x BIGINT, raw ${T.bytes})`,
      'CREATE TABLE ck_owners (id BIGINT PRIMARY KEY, name VARCHAR(20))',
      `INSERT INTO ck_items VALUES
        (1, TRUE, 1234.50000, 1.5, 'x', '00000000-0000-4000-8000-000000000001', '2024-01-02 03:04:05.678', '2024-01-02', '{"a": [1, 2.5, "x", null], "b": {"c": true}}', ${T.value}, 9007199254740993, 5, ${T.raw}),
        (2, FALSE, -0.00001, 2, '', '00000000-0000-4000-8000-000000000002', '2024-01-02 03:04:05', '1999-12-31', '5', ${T.value}, 9007199254740993, 9007199254740993, NULL),
        (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
      "INSERT INTO ck_owners VALUES (9007199254740993, 'ada'), (2, NULL)",
    ],
    calls: { all: [[]], some: [[]], withOwner: [[]], owners: [[]], add: [[9007199254740995n]] },
  }, dialect);

  it('reads an integer of any size through a middleware that gives rows of its own', async () => {
    const off = DBModel.use(DBModel.createMiddleware({
      execute: async (next, sql, params) => {
        const result = await next(sql, params);
        return { ...result, rows: result.rows.map((row) => ({ ...row })) };
      },
    }));
    try {
      for (const m of [own, methods]) {
        await Middleware.run(async () => {
          await seed();
          const items = (await m.withOwner()) as { owner: unknown; x: unknown; of: Promise<{ id: unknown; name: unknown } | null> }[];
          expect(items[1].owner).toBe(9007199254740993n); // a column of integers
          if (dialect === 'sqlite') expect(items[1].x).toBe('9007199254740993'); // a column of no type
          expect(await items[1].of).toMatchObject({ id: 9007199254740993n, name: 'ADA' });
          expect(await DBModel.transaction(() => m.add(9007199254740995n))).toMatchObject({ values: [[9007199254740995n]] });
        });
      }
    } finally {
      off();
    }
  });
});
