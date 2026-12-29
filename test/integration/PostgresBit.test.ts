/**
 * A PostgreSQL `BIT(1)` column declared boolean, and a `BIT(n)` column declared an integer, are read as the value the bits
 * hold, by `DBModel` and by the generated code; one declared a text, and a column of raw SQL, are the digits.
 *
 * Requires live PG (:5433): `npm run docker:livedb:up`.
 */

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, Middleware, model, type ExecuteResult } from '../../src';
import { boundAndDirect, CONFIG } from '../helpers/bound';
import { Bits, BitsRepo, type BitsModel } from './authored/bits-repo';

const LARGEST = 2n ** 63n - 1n;
const SCHEMA = [
  'DROP TABLE IF EXISTS pg_bits',
  'CREATE TABLE pg_bits (id BIGINT PRIMARY KEY, flag BIT(1), bits BIT(3), wide BIT(64), digits BIT(3), loose VARBIT, list BIT(2)[], total NUMERIC)',
  `INSERT INTO pg_bits VALUES (1, B'1', B'101', ${LARGEST}::bit(64), B'101', B'101', ARRAY[B'11'], 101), (2, B'0', B'000', 0::bit(64), B'000', B'', NULL, 0), (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
];
const ROWS = [[1n, true, 5n, LARGEST, '101'], [2n, false, 0n, 0n, '000'], [3n, null, null, null, null]];
const values = (rows: BitsModel[]): unknown[] => rows.map((r) => [r.id, r.flag, r.bits, r.wide, r.digits]);

@model('pg_bits')
class OtherModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() total?: bigint | null;
  @column.bigint() loose?: bigint | null;
  @column.intArray() list?: number[] | null;
}

/** A middleware may give rows of its own. */
const COPIES: Record<string, (result: ExecuteResult) => ExecuteResult> = {
  'in a result of its own': (result) => ({ ...result, rows: result.rows.map((row) => ({ ...row })) }),
  'in the result': (result) => Object.assign(result, { rows: result.rows.map((row) => ({ ...row })) }),
  'in the list': (result) => {
    result.rows.forEach((row, i) => { result.rows[i] = { ...row }; });
    return result;
  },
};
const copied = (how: string): (() => void) => {
  const give = COPIES[how];
  return give === undefined ? () => undefined : DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => give(await next(sql, params)) }));
};
const WAYS = ['by none', ...Object.keys(COPIES)];

// @verifies COL-8, COL-8-1
describe.each(WAYS)('bits of postgres by DBModel, the rows copied %s', (how) => {
  let off = (): void => undefined;
  const run = <T>(work: () => Promise<T>): Promise<T> => Middleware.run(work);
  beforeAll(async () => {
    DBModel.setConfig(CONFIG.postgres);
    await run(async () => { for (const s of SCHEMA) await DBModel.execute(s); });
    off = copied(how);
  });
  afterAll(async () => {
    off();
    await run(() => DBModel.execute('DROP TABLE IF EXISTS pg_bits'));
    await closeAllPools();
  });

  it('are read as the values they hold', () => run(async () => {
    const order = Bits.id.asc();
    expect(values(await Bits.find([], { order }))).toEqual(ROWS);
    expect(values([(await Bits.findOne([[Bits.id, 1n]]))!])).toEqual([ROWS[0]]);
    expect(values(await Bits.query('SELECT * FROM pg_bits ORDER BY id'))).toEqual(ROWS);
    expect(values(await DBModel.transaction(() => Bits.find([], { order })))).toEqual(ROWS);
    expect(values(await (await Bits.find([[Bits.id, 1n]]))[0].same)).toEqual([ROWS[0]]);
  }));

  it('are their digits in raw SQL, and the digits of a NUMERIC are those of a decimal', () => run(async () => {
    expect((await DBModel.execute('SELECT bits, loose, total FROM pg_bits WHERE id = 1')).rows).toEqual([{ bits: '101', loose: '101', total: '101' }]);
    expect((await OtherModel.query('SELECT id, total FROM pg_bits WHERE id = 1'))[0].total).toBe(101n);
  }));

  it('fail where they are no number, or one past the int range', () => run(async () => {
    await expect(OtherModel.query('SELECT id, loose FROM pg_bits WHERE id = 1')).rejects.toThrow("the column 'loose' holds bits that are no number");
    await expect(OtherModel.query('SELECT id, list FROM pg_bits WHERE id = 1')).rejects.toThrow("the column 'list' holds bits that are no number");
    await expect(Bits.query(`SELECT id, B'${'1'.repeat(64)}' AS wide FROM pg_bits WHERE id = 1`)).rejects.toThrow('i64');
  }));
});

// @verifies COL-8, GEN-8-1
describe('bits of postgres by the generated code', () => {
  const { methods, seed } = boundAndDirect({
    source: 'test/integration/authored/bits-repo.ts', behavior: 'BitsRepo', target: BitsRepo, tables: ['pg_bits'],
    schema: () => SCHEMA, calls: { all: [[]], numbers: [[]], readFirst: [[]] },
  }, 'postgres');

  it.each(WAYS)('are read as the values they hold, the rows copied %s', async (how) => {
    const off = copied(how);
    try {
      await Middleware.run(async () => {
        await seed();
        expect(values(await methods.all() as BitsModel[])).toEqual(ROWS);
        const first = await methods.readFirst() as { rows: BitsModel[]; values: unknown };
        expect([values(first.rows), first.values]).toEqual([ROWS, [5n, 0n, null]]);
        expect(await methods.numbers()).toEqual(ROWS.map(([id, flag, bits, , digits]) => ({ id, flag, bits, digits })));
      });
    } finally {
      off();
    }
  });
});
