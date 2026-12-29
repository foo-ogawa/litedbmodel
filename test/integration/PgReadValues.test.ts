/**
 * What a model reads of the dates before the year 1000 and of the `BIT(n)` columns of PostgreSQL. Live (:5433).
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, column, model, createMiddleware } from '../../src';
import { pgConfig, skipIntegrationTests } from '../helpers/setup';

const Base = DBModel.createDBBase(pgConfig);

describe.skipIf(skipIntegrationTests)('PostgreSQL: a DATE before the year 1000', () => {
  const DAYS = `pg_read_days_${process.pid}`;
  @model(DAYS)
  class DayModel extends Base {
    @column({ primaryKey: true }) id?: number;
    @column.date() day?: string;
    @column.date() copy?: string;
  }
  const Day = DayModel.asModel();
  const days = ['0001-01-01', '0099-12-31', '0100-01-01', '0999-12-31', '1000-01-01', '2024-02-29', '9999-12-31'];

  beforeAll(() => Base.transaction(async () => {
    await Base.execute(`DROP TABLE IF EXISTS ${DAYS}`);
    await Base.execute(`CREATE TABLE ${DAYS} (id INT PRIMARY KEY, day DATE, copy DATE)`);
    for (const [i, day] of days.entries()) await Base.execute(`INSERT INTO ${DAYS} VALUES (${i}, '${day}', NULL)`);
  }));
  afterAll(() => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${DAYS}`)));

  it('is read with the four digits of its year, and written back as the same day', async () => {
    const read = await Day.find([], { order: Day.id.asc() });
    expect(read.map((d) => d.day)).toEqual(days);
    await Day.transaction(async () => {
      for (const d of read) await Day.update([[Day.id, d.id]], [[Day.copy, d.day]]);
    });
    const { rows } = await Base.execute(`SELECT id FROM ${DAYS} WHERE copy IS DISTINCT FROM day`);
    expect(rows).toEqual([]);
  });

  it('is written as the same day, of a Date', async () => {
    const [first] = (await Base.execute(`SELECT day FROM ${DAYS} WHERE id = 1`)).rows as { day: Date }[];
    expect(first.day).toBeInstanceOf(Date);
    await Day.transaction(() => Day.update([[Day.id, 1]], [[Day.copy, first.day as unknown as string]]));
    expect((await Base.execute(`SELECT copy::text AS copy FROM ${DAYS} WHERE id = 1`)).rows).toEqual([{ copy: '0099-12-31' }]);
  });
});

describe.skipIf(skipIntegrationTests)('PostgreSQL: a BIT(n) column', () => {
  const BITS = `pg_read_bits_${process.pid}`;
  @model(BITS)
  class BitsModel extends Base {
    @column({ primaryKey: true }) id?: number;
    @column.bigint() big?: bigint | null;
    @column.number() num?: number | null;
    @column() plain_num?: number;
    @column() plain_text?: string;
    @column.boolean() flag?: boolean | null;
    @column.boolean() more?: boolean | null;
    @column.decimal() digits?: string | null;
    @column.bigint() wide?: bigint | null;
  }
  const Bits = BitsModel.asModel();
  const TEXTS = { big: '00000101', num: '00001010', plain_num: '11111111', plain_text: '00000101', flag: '1', more: '00000100', digits: '00000101', wide: `1${'0'.repeat(62)}1` };

  beforeAll(() => Base.transaction(async () => {
    await Base.execute(`DROP TABLE IF EXISTS ${BITS}`);
    await Base.execute(`CREATE TABLE ${BITS} (id INT PRIMARY KEY, big BIT(8), num BIT(8), plain_num BIT(8), plain_text BIT(8), flag BIT(1), more BIT(8), digits BIT(8), wide BIT(64))`);
    await Base.execute(`INSERT INTO ${BITS} VALUES (1, ${Object.values(TEXTS).map((t) => `B'${t}'`).join(', ')}), (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`);
  }));
  afterAll(() => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${BITS}`)));

  const cells = (b: object) => Object.fromEntries(['id', ...Object.keys(TEXTS)].map((k) => [k, (b as Record<string, unknown>)[k]]));
  const numbers = { id: 1, big: 5n, num: 10, plain_num: 255, plain_text: '00000101', flag: true, more: true, digits: '00000101', wide: 2n ** 63n + 1n };
  const nulls = { id: 2, big: null, num: null, plain_num: null, plain_text: null, flag: null, more: null, digits: null, wide: null };

  it('is the number that its digits write, where it is declared a number', async () => {
    expect((await Bits.find([], { order: Bits.id.asc() })).map(cells)).toEqual([numbers, nulls]);
    expect(cells((await Bits.findOne([[Bits.id, 1]]))!)).toEqual(numbers);
    expect((await Bits.query(`SELECT * FROM ${BITS} ORDER BY id`)).map(cells)).toEqual([numbers, nulls]);
    await Bits.transaction(async () => {
      expect((await Bits.find([], { order: Bits.id.asc() })).map(cells)).toEqual([numbers, nulls]);
    });
  });

  type Rows = { rows: Record<string, unknown>[]; rowCount: number };
  it.each<[string, (result: Rows) => Rows]>([
    ['gives a copy of the result', (r) => ({ ...r, rows: r.rows.map((row) => ({ ...row })) })],
    ['puts other rows into the result', (r) => { r.rows = r.rows.map((row) => ({ ...row })); return r; }],
    ['puts another row into the rows', (r) => { r.rows[0] = { ...r.rows[0] }; return r; }],
  ])('is the same number where a middleware %s', async (_name, change) => {
    const remove = Base.use(createMiddleware({
      execute: async function (next, sql, params) {
        return change(await next(sql, params));
      },
    }));
    try {
      expect((await Bits.find([], { order: Bits.id.asc() })).map(cells)).toEqual([numbers, nulls]);
      expect((await Bits.execute(`SELECT * FROM ${BITS} WHERE id = 1`)).rows).toEqual([{ id: 1, ...TEXTS }]);
    } finally {
      remove();
    }
  });

  it('is its text in the rows of execute(), and a bigint is refused as a value of it, as before', async () => {
    expect((await Bits.execute(`SELECT * FROM ${BITS} WHERE id = 1`)).rows).toEqual([{ id: 1, ...TEXTS }]);
    await expect(Bits.transaction(() => Bits.update([[Bits.id, 1]], [[Bits.big, 5n]]))).rejects.toThrow(/column "big" is of type bit but expression is of type bigint/);
    await Bits.transaction(() => Bits.execute(`UPDATE ${BITS} SET big = ? WHERE id = 1`, ['00000101']));
  });
});
