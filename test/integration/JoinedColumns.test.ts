/**
 * A condition on a column of the model of a joined table compares its values as that column does, and a `Date` is compared in
 * the form it is written in, whichever way the condition is written.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { column, ColumnsOf, dbCast, dbIn, DBModel, Middleware, model, sql } from '../../src';
import { DIALECTS } from '../helpers/bound';
import { mysqlConfig, pgConfig } from '../helpers/setup';

@model('jc_orders')
class OrderModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
}
const Order = OrderModel as typeof OrderModel & ColumnsOf<OrderModel>;

@model('jc_lines')
class LineModel extends DBModel {
  @column.bigint({ primaryKey: true }) line?: bigint;
  @column.bigint() order_id?: bigint;
  @column.text() ref?: string;
  @column.decimal() price?: string;
  @column.date() due?: string;
  @column.datetime() at?: string;
}
const Line = LineModel as typeof LineModel & ColumnsOf<LineModel>;

@model('jc_read')
class ReadModel extends DBModel {
  @column.bigint({ primaryKey: true }) line?: bigint;
  @column.text() ref?: string;
  @column.date() due?: string;
  @column.datetime() at?: string;

  static QUERY = 'SELECT line, ref, due, at FROM jc_lines';
}
const Read = ReadModel as typeof ReadModel & ColumnsOf<ReadModel>;

const JOIN = { select: 'jc_orders.*', join: 'INNER JOIN jc_lines ON jc_lines.order_id = jc_orders.id', order: 'jc_orders.id' };
/** 5 June in Tokyo, 4 June in UTC: a column of days takes the text of its day. */
const AT = new Date('2026-06-04T20:00:00.000Z');
const OTHER = new Date('2026-07-04T20:00:00.000Z');

describe.each(['Asia/Tokyo', 'UTC'])('in %s', (zone) => {
  const [DAY, LATER] = zone === 'UTC' ? ['2026-06-04', '2026-07-04'] : ['2026-06-05', '2026-07-05'];
  const before = process.env.TZ;
  beforeAll(() => { process.env.TZ = zone; });
  afterAll(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });

  describe.each(DIALECTS)('%s', (dialect) => {
    const text = (n: number): string => (dialect === 'sqlite' ? 'TEXT' : `VARCHAR(${n})`);
    beforeEach(async () => {
      DBModel.setConfig({ postgres: pgConfig, mysql: mysqlConfig, sqlite: { driver: 'sqlite' as const, database: ':memory:' } }[dialect]);
      await Middleware.run(() => DBModel.transaction(async () => {
        for (const t of ['jc_lines', 'jc_orders']) await DBModel.execute(`DROP TABLE IF EXISTS ${t}`);
        await DBModel.execute('CREATE TABLE jc_orders (id BIGINT PRIMARY KEY)');
        await DBModel.execute(`CREATE TABLE jc_lines (line BIGINT PRIMARY KEY, order_id BIGINT, ref ${text(9)}, price ${dialect === 'sqlite' ? 'TEXT' : 'DECIMAL(30,17)'}, due DATE, at ${dialect === 'sqlite' ? 'TEXT' : dialect === 'mysql' ? 'DATETIME(3)' : 'TIMESTAMP(3)'})`);
        await Order.createMany([[[Order.id, 1n]], [[Order.id, 2n]]]);
        await Line.create([[Line.line, 1n], [Line.order_id, 1n], [Line.ref, '7'], [Line.price, '0.10000000000000001'], [Line.due, LATER], [Line.at, OTHER]]);
        await Line.create([[Line.line, 2n], [Line.order_id, 2n], [Line.ref, 'paid'], [Line.price, '0.1'], [Line.due, DAY], [Line.at, AT]]);
      }));
    });
    const ids = async (where: unknown): Promise<bigint[]> => (await Order.find(where as never, JOIN)).map((r) => r.id!);
    const lines = async (where: unknown): Promise<bigint[]> => (await Line.find(where as never)).map((r) => r.line!);

    // @verifies COND-2, SQL-2
    it('compares a list as the column of the joined table does', () => Middleware.run(async () => {
      expect(await ids([[Line.ref, ['007', 'paid']]])).toEqual([2n]);
      expect(await ids([[Line.price, ['0.10000000000000001']]])).toEqual([1n]);
      expect(await ids([Order.or([[Line.ref, ['007', 'paid']]], [[Order.id, 99n]])])).toEqual([2n]);
      expect(await ids([[Line.due, [DAY]]])).toEqual([2n]);
      expect(await ids([[Line.at, [AT]]])).toEqual([2n]);
      expect(await ids([[sql`${Line.due} BETWEEN ? AND ?`, [DAY, DAY]]])).toEqual([2n]);
      expect(await ids([[sql`${Line.ref} LIKE ? ESCAPE ?`, ['pa%', '!']]])).toEqual([2n]);
    }));

    // @verifies COND-2, SQL-2
    it('compares a composite key with a column of the joined table', () => Middleware.run(async () => {
      expect(await ids([[[Order.id, Line.ref], [[1n, '007'], [2n, 'paid']]]])).toEqual([2n]);
      expect(await ids([[[Order.id, Line.price], [[1n, '0.10000000000000001'], [2n, '0.10000000000000001']]]])).toEqual([1n]);
      expect(await ids([[[Line.order_id, Line.at], [[1n, AT], [2n, AT]]]])).toEqual([2n]);
    }));

    // @verifies COND-2
    it('updates and deletes the rows of a composite key, compared as the columns do', () => Middleware.run(async () => {
      const keys = [[[Line.line, Line.ref], [[1n, '007'], [2n, 'paid']]], [[Line.line, Line.due], [[1n, DAY], [2n, DAY]]], [[Line.line, Line.at], [[1n, AT], [2n, AT]]], [[Line.line, Line.price], [[1n, '0.1'], [2n, '0.1']]]];
      for (const [i, key] of keys.entries()) {
        await DBModel.transaction(async () => {
          await Line.update([key] as never, [[Line.order_id, BigInt(10 + i)]]);
          expect(await lines([[Line.order_id, BigInt(10 + i)]]), String(i)).toEqual([2n]);
        });
      }
      for (const key of keys) {
        await DBModel.transaction(async () => {
          await Line.delete([key] as never);
          expect(await lines([])).toEqual([1n]);
        }, { rollbackOnly: true });
      }
    }));

    // @verifies COND-10, COND-14, SQL-2
    it('compares the value of a method of a column of the joined table as that column does', () => Middleware.run(async () => {
      expect(await ids({ ...Line.price.in(['0.1']) })).toEqual([2n]);
      expect(await ids({ ...Line.price.notIn(['0.1']) })).toEqual([1n]);
      expect(await ids({ ...Line.ref.in(['007', 'paid']) })).toEqual([2n]);
      for (const [c, at, other] of [[Line.due, DAY, LATER], [Line.at, AT, OTHER]] as const) {
        for (const [where, found] of [
          [c.eq(at as never), [2n]], [c.in([at] as never), [2n]], [c.between(at as never, at as never), [2n]], [c.notIn([at] as never), [1n]], [c.ne(at as never), [1n]],
          [c.gt(at as never), [1n]], [c.gte(at as never), [1n, 2n]], [c.lte(at as never), [2n]], [c.lt(other as never), [2n]], [c.isNull(), []], [c.isNotNull(), [1n, 2n]],
        ] as const) {
          expect(await ids({ ...where }), `${String(c)} ${JSON.stringify(Object.keys(where))}`).toEqual(found);
          // Among others, before and after them, and in an `or()`
          expect(await ids({ ...where, ...Order.id.lt(9n) })).toEqual(found);
          expect(await ids({ ...Order.id.lt(9n), ...where })).toEqual(found);
          expect(await ids([Order.or({ ...where }, { ...Order.id.gt(9n) })])).toEqual(found);
        }
      }
    }));

    // @verifies COL-4-02, FR-024-05
    it('takes no number for a text of the joined table, and no Date for a day', () => Middleware.run(async () => {
      for (const where of [[Line.ref, 7], [Line.ref, [7, 8]], [Line.ref, dbIn([7, 8])], [sql`${Line.ref} = ?`, 7], [sql`${Line.ref} IN (?)`, [7, 8]], [[Order.id, Line.ref], [[1n, 7]]]]) await expect(ids([where])).rejects.toThrow("(in 'ref')");
      for (const where of [[Line.due, AT], [Line.due, [AT]], [sql`${Line.due} >= ?`, AT]]) await expect(ids([where])).rejects.toThrow("(in 'due')");
    }));

    // @verifies FR-002-11
    it('compares a value by its own type where the column of the joined table is written as text', () => Middleware.run(async () => {
      expect(await ids([['jc_lines.price', ['0.1']]])).toEqual([2n]);
      expect(await ids([[Line.price, ['0.1']]])).toEqual([2n]);
      // The time is on 4 June in UTC, which PostgreSQL compares; no day equals it on the two others.
      expect(await ids([['jc_lines.due = ?', AT]])).toEqual(dialect === 'postgres' && zone === 'UTC' ? [2n] : []);
      expect(await ids([[sql`${Line.due} = ?`, DAY]])).toEqual([2n]);
      expect(await ids([['jc_lines.due = ?', zone === 'UTC' ? '2026-06-04' : '2026-06-05']])).toEqual([2n]);
    }));

    // @verifies COND-14
    it('finds a row by the Date it is written with, whichever way the condition is written', () => Middleware.run(async () => {
      for (const [c, at, other] of [[Line.due, DAY, LATER], [Line.at, AT, OTHER]] as const) {
        for (const where of [[[c, at]], [[c, [at]]], [[c, dbIn([at])]], { ...c.eq(at as never) }, { ...c.in([at] as never) }, { ...c.between(at as never, at as never) }, [sql`${c} = ${at}`], [sql`${c} IN (${[at]})`]]) {
          expect(await lines(where), String(c)).toEqual([2n]);
        }
        for (const [where, found] of [
          [c.notIn([at] as never), [1n]], [c.ne(at as never), [1n]], [c.gt(at as never), [1n]], [c.gte(at as never), [1n, 2n]], [c.lte(at as never), [2n]], [c.lt(other as never), [2n]],
        ] as const) {
          expect(await lines({ ...where }), `${String(c)} ${JSON.stringify(Object.keys(where))}`).toEqual(found);
        }
        for (const day of [at, [at], dbIn([at])]) expect((await Order.find([Order.inSubquery([[Order.id, Line.order_id]], [[c, day as never]])])).map((r) => r.id), String(c)).toEqual([2n]);
      }
      expect(await lines([[Line.due, dbCast(AT, 'date')]])).toEqual([2n]);
      expect(await lines([[Line.at, dbCast(AT, 'timestamp')]])).toEqual([2n]);
    }));

    // @verifies QM-1, SQL-2
    it('compares a composite key of a model of a query, whose name no table has', () => Middleware.run(async () => {
      for (const Made of [Read, Read.withQuery({ sql: 'SELECT line, ref, due, at FROM jc_lines' })]) {
        const found = async (key: unknown): Promise<unknown[]> => (await Made.find([key] as never)).map((r) => (r as { line?: bigint }).line);
        expect(await found([[Read.line, Read.ref], [[1n, 'paid'], [2n, 'paid']]])).toEqual([2n]);
        expect(await found([[Read.line, Read.due], [[1n, DAY], [2n, DAY]]])).toEqual([2n]);
        expect(await found([[Read.line, Read.at], [[1n, AT], [2n, AT]]])).toEqual([2n]);
        expect(await found([Read.ref, ['paid', '007']])).toEqual([2n]);
      }
    }));
  });
});

// Names that are both columns of the model and something else in its conditions: a column of another table in a subquery, a type.
@model('jc_people')
class PersonModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() status?: bigint;
  @column.bigint() n?: bigint;
  @column.datetime() at?: string;
  @column.bigint() date?: bigint;
  @column.bigint() text?: bigint;
}
const Person = PersonModel as typeof PersonModel & ColumnsOf<PersonModel>;

// @verifies COL-4-02, FR-024-07
describe.each(DIALECTS)('a name of the model that stands for something else in a condition on %s', (dialect) => {
  const config = { postgres: pgConfig, mysql: mysqlConfig, sqlite: { driver: 'sqlite', database: ':memory:' } as const }[dialect];
  const inRequest = (run: () => Promise<void>) => () => Middleware.run(async () => {
    DBModel.setConfig(config);
    const drop = async (): Promise<void> => { for (const table of ['jc_people', 'jc_paid']) await DBModel.execute(`DROP TABLE IF EXISTS ${table}`); };
    await DBModel.transaction(async () => {
      await drop();
      await DBModel.execute(`CREATE TABLE jc_people (id INT PRIMARY KEY, status BIGINT, n BIGINT, at ${dialect === 'postgres' ? 'TIMESTAMP' : 'DATETIME'}, date BIGINT, text BIGINT)`);
      await DBModel.execute('CREATE TABLE jc_paid (user_id INT, status VARCHAR(8))');
      await DBModel.execute("INSERT INTO jc_people VALUES (1, 5, 7, '2026-01-02 03:04:05', 0, 0), (2, 5, 8, '2026-01-03 03:04:05', 0, 0)");
      await DBModel.execute("INSERT INTO jc_paid VALUES (1, 'paid'), (2, 'open')");
    });
    try { await run(); } finally { await DBModel.transaction(drop); }
  });
  const found = async (where: unknown): Promise<unknown[]> => (await Person.find([where] as never, { order: 'id' })).map(({ id }) => id);

  const SUBQUERIES = ['id IN (SELECT user_id FROM jc_paid WHERE status = ?)', 'EXISTS (SELECT 1 FROM jc_paid p WHERE p.user_id = jc_people.id AND status = ?)', 'id IN (SELECT user_id FROM jc_paid WHERE (status = ? OR 1 = 0))'];
  it('is a column of the other table in a subquery, in a read, an update and a delete', inRequest(async () => {
    for (const condition of SUBQUERIES) {
      expect(await found([condition, 'paid']), condition).toEqual([1n]);
      await expect(DBModel.transaction(async () => {
        await Person.update([[condition, 'paid']] as never, [[Person.n, 70n]]);
        expect(await found([Person.n, 70n])).toEqual([1n]);
        await Person.delete([[condition, 'paid']] as never);
        expect(await found(['id > ?', 0])).toEqual([2n]);
        throw new Error('back');
      })).rejects.toThrow('back');
    }
    await expect(found(['id IN (SELECT user_id FROM jc_paid) AND status = ?', 'paid'])).rejects.toThrow("(in 'status')");
    await expect(found(['id IN (SELECT user_id FROM jc_paid WHERE jc_people.status = ?)', 'paid'])).rejects.toThrow("(in 'status')");
  }));

  if (dialect === 'postgres') it('is a type after ::', inRequest(async () => {
    expect(await found(['at::date = ?', '2026-01-02'])).toEqual([1n]);
    expect(await found(['n::text = ?', '7'])).toEqual([1n]);
    expect(await found(['n = ?::bigint', '7'])).toEqual([1n]);
    expect(await found(['n IN (?::bigint, ?::bigint)', ['7', '9']])).toEqual([1n]);
    await expect(found(['n = ?', '7'])).rejects.toThrow("(in 'n')");
  }));
});
