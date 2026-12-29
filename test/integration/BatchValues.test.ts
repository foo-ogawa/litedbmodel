/**
 * The values of a batch write at the ends of their types: `DBModel` sends SQLite each row as the list of its values, and the
 * generated code as a record of them. Both write the same rows, in the same order.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS, type Dialect } from '../helpers/bound';
import { type ValueRow, Values } from '../scp/batch-list-repo';

const schema = (dialect: Dialect): string[] => {
  const [id, at, doc] = {
    sqlite: ['INTEGER PRIMARY KEY AUTOINCREMENT', 'TEXT', 'TEXT'],
    postgres: ['BIGSERIAL PRIMARY KEY', 'TIMESTAMP(3)', 'JSON'],
    mysql: ['BIGINT PRIMARY KEY AUTO_INCREMENT', 'DATETIME(3)', 'JSON'],
  }[dialect];
  return [
    'DROP TABLE IF EXISTS batch_values',
    `CREATE TABLE batch_values (id ${id}, n BIGINT, score DOUBLE PRECISION, price ${dialect === 'sqlite' ? 'TEXT' : 'DECIMAL(40,20)'}, flag BOOLEAN, note TEXT, at ${at}, doc ${doc})`,
    "INSERT INTO batch_values (n, note) VALUES (1, 'first'), (2, 'second')",
  ];
};

const NONE: ValueRow = { n: null, score: null, price: null, flag: null, note: null, at: null, doc: null };
const DOC = { text: 'a "b" \\ \n 😀', flags: [true, false], big: 1e21 };
const ROWS: ValueRow[] = [
  { n: 9223372036854775807n, score: 1.5, price: '12345678901234567890.12345678901234567891', flag: true, note: '', at: '2026-01-02 03:04:05.678', doc: DOC },
  { n: -9223372036854775808n, score: -1e-7, price: '-0.00000000000000000001', flag: false, note: 'null', at: '1999-12-31 23:59:59', doc: { text: '', flags: [], big: null } },
  { n: 9007199254740993n, score: 0.1, price: '7', flag: true, note: 'a "b" \\ \n\t\u0001 \' 😀 [1,"x"] {"a":1}', at: null, doc: null },
  NONE,
  { ...NONE, n: 0n, score: 0, flag: false, note: '0' },
];

// @verifies GEN-4-01, SQL-2, CRUD-5, CRUD-6
describe.each(DIALECTS)('%s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/scp/batch-list-repo.ts', behavior: 'Values', target: Values, tables: ['batch_values'], schema,
    calls: {
      create: [[ROWS], [[ROWS[0]]], [[NONE]], [[NONE, NONE]], [[]]],
      createSome: [[[{ note: 'b', n: 2n }, { note: 'a', n: 1n }]]],
      save: [[[{ id: 2n, note: '"', n: -1n }, { id: 9n, note: null, n: null }]]],
      change: [[[{ id: 2n, n: 9007199254740993n, note: 'x', leaves: true }, { id: 1n, n: null, note: '\\', leaves: false }]], [[{ id: 1n, n: 5n, note: null, leaves: false }]]],
    },
  }, dialect);

  it('writes the values the call gave, in its order', async () => {
    const types = dialect === 'sqlite' ? ', typeof(n) AS tn, typeof(score) AS ts, typeof(price) AS tp, typeof(note) AS tt' : '';
    await Middleware.run(async () => {
      for (const m of [own, methods]) {
        await seed();
        await DBModel.transaction(() => m.create(ROWS));
        const { rows } = await DBModel.execute(`SELECT id, n, score, note${types} FROM batch_values WHERE id > 2 ORDER BY id`);
        expect(rows.map((r) => [r.n === null ? null : BigInt(r.n as bigint), r.score, r.note])).toEqual(ROWS.map((r) => [r.n, r.score, r.note]));
        if (dialect === 'sqlite') expect([rows[0], rows[4]].map((r) => [r.tn, r.ts, r.tp, r.tt])).toEqual([['integer', 'real', 'text', 'text'], ['integer', 'real', 'null', 'text']]);
      }
    });
  });

  if (dialect === 'sqlite') it('sends the rows as lists, and those of the generated code as records, each by one parameter', async () => {
    const sent: unknown[][] = [];
    const off = DBModel.use(DBModel.createMiddleware({ execute: async function (next, sql, params) { if (sql.startsWith('INSERT')) sent.push(params ?? []); return next(sql, params); } }));
    try {
      await Middleware.run(async () => {
        await seed();
        sent.length = 0;
        for (const m of [own, methods]) await DBModel.transaction(() => m.createSome([{ note: 'b', n: 2n }, { note: 'a', n: 1n }]));
      });
    } finally {
      off();
    }
    expect(sent).toEqual([['[[2,"b"],[1,"a"]]'], ['[{"n":2,"note":"b"},{"n":1,"note":"a"}]']]);
  });
});
