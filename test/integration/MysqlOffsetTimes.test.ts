/**
 * A list of dates and times with offsets from UTC names, on a DATETIME or TIMESTAMP column of MySQL, the rows that each of
 * its values names alone.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBModel, model, column, sql, dbIn, type ColumnsOf } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

const HELD = [
  '2024-01-01 00:00:00', '2024-01-01 09:00:00', '2023-12-31 15:00:00', '2024-06-01 12:00:00',
  '2024-06-01 21:00:00', '2024-06-01 03:00:00', '2024-01-02 00:00:00', '2025-03-03 03:03:03',
];
const LISTS: Readonly<Record<string, readonly (string | Date)[]>> = {
  'two of +09:00': ['2024-01-01T09:00:00+09:00', '2024-06-01T21:00:00+09:00'],
  'of +09:00 and +00:00': ['2024-01-01T09:00:00+09:00', '2024-06-01T12:00:00+00:00'],
  'of -03:00 and no offset': ['2023-12-31T21:00:00-03:00', '2024-06-01 12:00:00'],
  'of +00:00': ['2024-01-01T00:00:00+00:00', '2024-06-01T12:00:00+00:00'],
  'of Date objects': [new Date('2024-01-01T09:00:00+09:00'), new Date('2024-06-01T12:00:00+00:00')],
};
const ZULU = ['2024-01-01T00:00:00Z', '2024-06-01T12:00:00Z'];
class Back extends Error {}

describe.skipIf(skipIntegrationTests).each(['DATETIME', 'DATETIME(3)', 'TIMESTAMP'])('times with offsets for a %s column', (type) => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const name = `offset_${type.replace(/\W/g, '').toLowerCase()}_${process.pid}`;

  @model(`${name}_plain`)
  class PlainModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetime() at?: string;
    @column.bigint() n?: bigint;
  }
  @model(`${name}_keyed`)
  class KeyedModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.datetime() at?: string;
    @column.bigint() n?: bigint;
  }
  @model(`${name}_plain`)
  class TextModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() at?: string;
  }
  const Plain = PlainModel.asModel() as typeof PlainModel & ColumnsOf<PlainModel>;
  const Keyed = KeyedModel.asModel() as typeof KeyedModel & ColumnsOf<KeyedModel>;
  const Text = TextModel.asModel() as typeof TextModel & ColumnsOf<TextModel>;
  const all = HELD.map((_, i) => i);

  beforeAll(() => Base.transaction(async () => {
    for (const [table, key] of [[`${name}_plain`, ''], [`${name}_keyed`, ', KEY (at)']]) {
      await Base.execute(`DROP TABLE IF EXISTS ${table}`);
      await Base.execute(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, at ${type} NULL, n BIGINT${key})`);
      await Base.execute(`INSERT INTO ${table} (id, at) VALUES ${HELD.map((v, i) => `(${i}, '${v}')`).join(', ')}`);
    }
  }));
  afterAll(() => Base.transaction(async () => {
    for (const table of [`${name}_plain`, `${name}_keyed`]) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
  }));

  /** `run` in a session of the time zone `zone`, its writes rolled back. */
  async function inZone(zone: string, run: () => Promise<void>): Promise<void> {
    await expect(Base.transaction(async () => {
      await Base.execute(`SET time_zone = '${zone}'`);
      try {
        await run();
      } finally {
        await Base.execute('SET time_zone = @@global.time_zone');
      }
      throw new Back();
    })).rejects.toThrow(Back);
  }
  const ids = async (table: string, where = '1', params: unknown[] = []): Promise<number[]> =>
    ((await Base.execute(`SELECT id FROM ${table} WHERE ${where} ORDER BY id`, params)).rows as { id: unknown }[]).map((r) => Number(r.id));
  /** The rows each value names alone. */
  const namedAlone = async (table: string, values: readonly (string | Date)[]): Promise<number[]> => {
    const named = new Set<number>();
    for (const value of values) for (const id of await ids(table, 'at = ?', [value])) named.add(id);
    return [...named].sort((a, b) => a - b);
  };
  const idsOf = (rows: readonly { id?: bigint }[]): number[] => rows.map((r) => Number(r.id)).sort((a, b) => a - b);

  const cases = ['+00:00', '+09:00'].flatMap((zone) => Object.keys(LISTS).map((list) => [zone, list] as const));

  describe.each([['no index', Plain, `${name}_plain`], ['an index', Keyed, `${name}_keyed`]] as const)('with %s', (_index, Row, table) => {
    const listed = (not: boolean, values: readonly (string | Date)[]) =>
      (not ? [sql`${Row.at} NOT IN (?)`, [...values]] : [Row.at, [...values]]) as never;

    it.each(cases)('finds, updates and deletes by IN and NOT IN, in %s, a list %s', async (zone, list) => {
      const values = LISTS[list];
      for (const not of [false, true]) {
        await inZone(zone, async () => {
          const named = await namedAlone(table, values);
          expect(named.length, 'the list names rows').toBeGreaterThan(0);
          const want = not ? all.filter((id) => !named.includes(id)) : named;
          expect(idsOf(await Row.find([listed(not, values)])), 'find').toEqual(want);
          await Row.update([listed(not, values)], [[Row.n, 1n]]);
          expect(await ids(table, 'n = 1'), 'update').toEqual(want);
          await Row.delete([listed(not, values)]);
          expect(await ids(table), 'delete').toEqual(all.filter((id) => !want.includes(id)));
        });
      }
    });

    // MySQL reads a text ending in Z as it does alone: it fails an UPDATE or a DELETE, one value or several.
    it('leaves a list of texts ending in Z to MySQL, as one value alone', async () => {
      await inZone('+00:00', async () => {
        const named = await namedAlone(table, ZULU);
        expect(idsOf(await Row.find([listed(false, ZULU)])), 'find').toEqual(named);
        for (const condition of [listed(false, ZULU), [Row.at, ZULU[0]] as never]) {
          await expect(Row.delete([condition])).rejects.toThrow('Incorrect datetime value');
        }
        expect(await ids(table)).toEqual(all);
      });
    });

    it.each(['+00:00', '+09:00'])('reads a list of pairs, of keys and a range as each value alone, in %s', async (zone) => {
      const values = LISTS['two of +09:00'];
      await inZone(zone, async () => {
        const named = await namedAlone(table, values);
        const pairs = await Promise.all(values.map(async (v) => [v, BigInt((await namedAlone(table, [v]))[0])]));
        expect(idsOf(await Row.find([[[Row.at, Row.id], pairs]] as never)), 'pairs').toEqual(named);
        expect(idsOf(await Row.findById({ values: pairs.map(([, id]) => [id]) })), 'keys').toEqual(named);
        const range = await ids(table, 'at >= ? AND at <= ?', [...values]);
        expect(idsOf(await Row.find([[sql`${Row.at} BETWEEN ? AND ?`, [...values]]] as never)), 'between').toEqual(range);
        expect(idsOf(await Row.find([[Row.at, dbIn([...values])]] as never)), 'dbIn').toEqual(named);
      });
    });
  });

  it('leaves the statement of every other list as it was', async () => {
    const statements: string[] = [];
    const Seen = DBModel.createMiddleware({
      execute: async function (next, text, params) {
        statements.push(text);
        return next(text, params);
      },
    });
    const off = DBModel.use(Seen);
    try {
      await Base.transaction(async () => {
        await Plain.find([[Plain.at, ['2024-01-01 00:00:00', '2024-06-01 12:00:00']]]);
        await Plain.find([[Plain.at, ['2024-01-01T09:00:00+09:00']]]);
        await Plain.find([[Plain.at, ZULU]]);
        await Text.find([[Text.at, [...(LISTS['two of +09:00'] as string[])]]]);
        await Plain.find([[[Plain.at, Plain.id], [['2024-01-01 00:00:00', 0n], ['2024-06-01 12:00:00', 3n]]]] as never);
      });
    } finally {
      off();
    }
    expect(statements.filter((s) => s.startsWith('SELECT'))).toHaveLength(5);
    // A list of one is written as one of several is.
    expect(statements.filter((s) => s.includes('CAST('))).toEqual([expect.stringContaining('IN (CAST(? AS DATETIME(6)))')]);
  });
});
