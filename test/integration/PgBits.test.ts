/**
 * A PostgreSQL `BIT(n)` column declared a number or a boolean is read as the number its bits are, whichever way the row is
 * read; one declared a text is read as its bits.
 *
 * Requires live PG (:5433).
 */

import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, hasMany, model, type ColumnsOf, type ExecuteResult } from '../../src';

const skip = process.env.SKIP_INTEGRATION_TESTS === '1';

@model('pg_bits')
class BitsModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.boolean() flag?: boolean | null;
  @column.bigint() eight?: bigint | null;
  @column.bigint() wide?: bigint | null;
  @column.text() digits?: string | null;
  @hasMany(() => [Bits.id, Bits.id]) declare same: Promise<BitsModel[]>;
}
const Bits = BitsModel as typeof BitsModel & ColumnsOf<BitsModel>;

@model('pg_bits')
class NumbersModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.number() eight?: number | null;
  @column.decimal() digits?: string | null;
}
const Numbers = NumbersModel as typeof NumbersModel & ColumnsOf<NumbersModel>;

@model('pg_bits')
class VaryingModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() varying?: bigint | null;
}
const Varying = VaryingModel as typeof VaryingModel & ColumnsOf<VaryingModel>;

@model('pg_bits')
class ListModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.intArray() list?: number[] | null;
}
const List = ListModel as typeof ListModel & ColumnsOf<ListModel>;

@model('pg_bits')
class TextModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() eight?: string | null;
  @column.text() varying?: string | null;
}
const Text = TextModel as typeof TextModel & ColumnsOf<TextModel>;

describe.skipIf(skip)('the bits of PostgreSQL', () => {
  beforeAll(async () => {
    DBModel.setConfig({
      driver: 'postgres',
      host: process.env.TEST_DB_HOST || 'localhost',
      port: parseInt(process.env.TEST_DB_PORT || '5433'),
      database: process.env.TEST_DB_NAME || 'testdb',
      user: process.env.TEST_DB_USER || 'testuser',
      password: process.env.TEST_DB_PASSWORD || 'testpass',
    });
    await DBModel.execute('DROP TABLE IF EXISTS pg_bits');
    await DBModel.execute('CREATE TABLE pg_bits (id BIGINT PRIMARY KEY, flag BIT(1), eight BIT(8), wide BIT(64), digits BIT(8), varying VARBIT, list BIT(2)[])');
  });
  beforeEach(async () => {
    await DBModel.execute('DELETE FROM pg_bits');
    await DBModel.execute(`INSERT INTO pg_bits VALUES
      (1, B'1', B'00000101', 9223372036854775807::bit(64), B'00000101', B'101', ARRAY[B'11']),
      (2, B'0', B'00000000', B'0'::bit(64), B'00000000', B'', NULL),
      (3, NULL, NULL, NULL, NULL, NULL, NULL)`);
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS pg_bits');
    await closeAllPools();
  });

  const rows = [
    { id: 1n, flag: true, eight: 5n, wide: 9223372036854775807n, digits: '00000101' },
    { id: 2n, flag: false, eight: 0n, wide: 0n, digits: '00000000' },
    { id: 3n, flag: null, eight: null, wide: null, digits: null },
  ];
  const seen = (read: BitsModel[]) => read.map(({ id, flag, eight, wide, digits }) => ({ id, flag, eight, wide, digits }));
  const select = 'id, flag, eight, wide, digits';

  it('a number and a boolean are read as the value of the database', async () => {
    const order = Bits.id.asc();
    expect(seen(await Bits.find([], { order, select }))).toEqual(rows);
    expect(seen([(await Bits.findOne([[Bits.id, 1n]], { select }))!])).toEqual([rows[0]]);
    expect(seen(await Bits.query(`SELECT ${select} FROM pg_bits ORDER BY id`))).toEqual(rows);
    expect(seen(await DBModel.transaction(() => Bits.find([], { order, select })))).toEqual(rows);
    expect(seen((await Bits.findById({ values: [[1n], [2n]] })).sort((a, b) => Number(a.id! - b.id!)))).toEqual(rows.slice(0, 2));
    expect(seen(await (await Bits.find([[Bits.id, 1n]], { select }))[0].same)).toEqual([rows[0]]);
    expect((await Numbers.find([], { order: Numbers.id.asc(), select: 'id, eight, digits' })).map(({ eight, digits }) => [eight, digits])).toEqual([[5, '00000101'], [0, '00000000'], [null, null]]);
  });

  it('a text is read as the bits, and so is a column of raw SQL', async () => {
    expect((await Text.find([], { order: Text.id.asc(), select: 'id, eight, varying' })).map(({ eight, varying }) => [eight, varying])).toEqual([['00000101', '101'], ['00000000', ''], [null, null]]);
    expect((await DBModel.execute('SELECT eight, varying FROM pg_bits ORDER BY id')).rows[0]).toEqual({ eight: '00000101', varying: '101' });
  });

  it.each([
    ['in a result of its own', (result: ExecuteResult) => ({ ...result, rows: result.rows.map((row) => ({ ...row })) })],
    ['in the result', (result: ExecuteResult) => Object.assign(result, { rows: result.rows.map((row) => ({ ...row })) })],
    ['in the list', (result: ExecuteResult) => { result.rows.forEach((row, i) => { result.rows[i] = { ...row }; }); return result; }],
  ])('a middleware may give rows of its own, %s', async (_, give) => {
    const off = DBModel.use(DBModel.createMiddleware({ execute: async (next, sql, params) => give(await next(sql, params)) }));
    try {
      expect(seen(await Bits.find([], { order: Bits.id.asc(), select }))).toEqual(rows);
      expect((await DBModel.execute('SELECT eight FROM pg_bits WHERE id = 1')).rows).toEqual([{ eight: '00000101' }]);
    } finally {
      off();
    }
  });

  it('a value past 63 bits fails, as one of an integer column does', async () => {
    await DBModel.execute("UPDATE pg_bits SET wide = B'1' || substring(wide from 2)::bit(63) WHERE id = 1");
    await expect(Bits.find([[Bits.id, 1n]], { select })).rejects.toThrow('i64');
  });

  it('bits PostgreSQL has no number of are no number', async () => {
    await expect(Varying.find([[Varying.id, 1n]], { select: 'id, varying' })).rejects.toThrow("the column 'varying' holds a bit string");
    await expect(List.find([[List.id, 1n]], { select: 'id, list' })).rejects.toThrow("the column 'list' holds a bit string");
  });

  it('what was read is written back as the same bits, or not at all', async () => {
    const [row] = await Bits.find([[Bits.id, 1n]], { select });
    await DBModel.transaction(() => Bits.update([[Bits.id, 1n]], [[Bits.eight, row.eight]])).catch(() => undefined);
    expect((await DBModel.execute('SELECT eight FROM pg_bits WHERE id = 1')).rows).toEqual([{ eight: '00000101' }]);
    const [text] = await Text.find([[Text.id, 1n]], { select: 'id, eight' });
    await DBModel.transaction(() => Text.update([[Text.id, 1n]], [[Text.eight, text.eight]]));
    expect((await DBModel.execute('SELECT eight FROM pg_bits WHERE id = 1')).rows).toEqual([{ eight: '00000101' }]);
  });
});
