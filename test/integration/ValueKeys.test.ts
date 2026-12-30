/**
 * Values as keys and as batch rows: a DOUBLE past the integers a double holds, a Date as a primary key, a CHAR key with
 * trailing spaces, an ENUM and a JSONB as a key, and a text of a TIMESTAMP with its offset.
 */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'vitest';
import { DBModel, Middleware, closeAllPools, column, hasMany, model, type ColumnsOf, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const T = `ts_value_keys_${process.pid}`;
const SQLITE: DBConfig = { driver: 'sqlite', database: ':memory:' };

@model(`${T}_double`)
class DoubleModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.float() v?: number;
}
const Double = DoubleModel as typeof DoubleModel & ColumnsOf<DoubleModel>;

@model(`${T}_time`)
class TimeModel extends DBModel {
  @column.datetime({ primaryKey: true }) v?: string;
  @column.bigint() n?: bigint;
}
const Time = TimeModel as typeof TimeModel & ColumnsOf<TimeModel>;

@model(`${T}_day`)
class DayModel extends DBModel {
  @column.date({ primaryKey: true }) v?: string;
  @column.bigint() n?: bigint;
}
const Day = DayModel as typeof DayModel & ColumnsOf<DayModel>;

@model(`${T}_parent`)
class ParentModel extends DBModel {
  @column.text({ primaryKey: true }) code?: string;

  @hasMany(() => [Parent.code, Kid.code], { order: () => Kid.id.asc() })
  declare kids: Promise<KidModel[]>;
}
const Parent = ParentModel as typeof ParentModel & ColumnsOf<ParentModel>;

@model(`${T}_kid`)
class KidModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() code?: string;
}
const Kid = KidModel as typeof KidModel & ColumnsOf<KidModel>;

@model(`${T}_doc`)
class DocModel extends DBModel {
  @column.json<{ a: number }>() doc?: { a: number };
  @column.bigint() n?: bigint;
}
const Doc = DocModel as typeof DocModel & ColumnsOf<DocModel>;

@model(`${T}_stamp`)
class StampModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() at?: string;
}
const Stamp = StampModel as typeof StampModel & ColumnsOf<StampModel>;

const run = async (config: DBConfig, ddl: string[], body: () => Promise<void>): Promise<void> => {
  DBModel.setConfig(config);
  try {
    await Middleware.run(async () => {
      await DBModel.transaction(async () => {
        for (const statement of ddl) await DBModel.execute(statement);
      });
      await body();
    });
  } finally {
    await closeAllPools();
  }
};
const table = (name: string, columns: string): string[] => [`DROP TABLE IF EXISTS ${T}_${name}`, `CREATE TABLE ${T}_${name} (${columns})`];

// @verifies COL-8, SQL-2
describe.skipIf(skipIntegrationTests)('values as keys and as batch rows', () => {
  afterAll(async () => {
    DBModel.setConfig(pgConfig);
    await Middleware.run(() => DBModel.transaction(async () => {
      for (const name of ['double', 'time', 'day', 'kid', 'parent', 'doc', 'stamp']) await DBModel.execute(`DROP TABLE IF EXISTS ${T}_${name}`);
      await DBModel.execute(`DROP TYPE IF EXISTS ${T}_enum`);
    }));
    await closeAllPools();
  });

  it('postgres: createMany of a DOUBLE past 2^53', () => run(pgConfig, table('double', 'id INT PRIMARY KEY, v DOUBLE PRECISION'), async () => {
    await DBModel.transaction(() => Double.createMany([[[Double.id, 1n], [Double.v, 1e25]], [[Double.id, 2n], [Double.v, -1.5]]]));
    expect((await Double.find([], { order: Double.id.asc() })).map((r) => r.v)).toEqual([1e25, -1.5]);
  }));

  for (const [dialect, config, day] of [['postgres', pgConfig, 'DATE'], ['sqlite', SQLITE, 'TEXT']] as const) {
    it(`${dialect}: findById() takes the day of a date key`, () => run(config, [...table('day', `v ${day} PRIMARY KEY, n INT`), `INSERT INTO ${T}_day VALUES ('2026-02-28', 1)`], async () => {
      expect((await Day.findById({ values: [['2026-02-28']] })).map((r) => r.n)).toEqual([1n]);
    }));
  }

  it('postgres: findById() takes a Date of a timestamp key', () => run(pgConfig, [...table('time', 'v TIMESTAMP(3) PRIMARY KEY, n INT'), `INSERT INTO ${T}_time VALUES ('2026-01-02 03:04:05.123', 1)`], async () => {
    expect((await Time.findById({ values: [[new Date('2026-01-02T03:04:05.123Z')]] })).map((r) => r.n)).toEqual([1n]);
  }));

  it('postgres: a relation of a CHAR key loads the rows of a key that ends with spaces', () => run(pgConfig, [
    ...table('parent', 'code CHAR(4) PRIMARY KEY'), ...table('kid', 'id INT PRIMARY KEY, code CHAR(4)'),
    `INSERT INTO ${T}_parent VALUES ('b  ')`, `INSERT INTO ${T}_kid VALUES (1, 'b  ')`,
  ], async () => {
    const [parent] = await Parent.find([]);
    expect((await parent.kids).map((k) => k.id)).toEqual([1n]);
  }));

  it('postgres: a relation of an ENUM key loads its rows', () => run(pgConfig, [
    `DROP TABLE IF EXISTS ${T}_kid`, `DROP TABLE IF EXISTS ${T}_parent`, `DROP TYPE IF EXISTS ${T}_enum`, `CREATE TYPE ${T}_enum AS ENUM ('x', 'y')`,
    `CREATE TABLE ${T}_parent (code ${T}_enum PRIMARY KEY)`, `CREATE TABLE ${T}_kid (id INT PRIMARY KEY, code ${T}_enum)`,
    `INSERT INTO ${T}_parent VALUES ('y')`, `INSERT INTO ${T}_kid VALUES (1, 'y')`,
  ], async () => {
    const [parent] = await Parent.find([]);
    expect((await parent.kids).map((k) => k.id)).toEqual([1n]);
  }));

  it('postgres: updateMany() takes no JSON column as a key', () => run(pgConfig, [...table('doc', 'doc JSONB, n INT'), `INSERT INTO ${T}_doc VALUES ('{"a": 1}', 0), ('{"a": 2}', 0)`], async () => {
    await expect(DBModel.transaction(() => Doc.updateMany([[[Doc.doc, { a: 1 }], [Doc.n, 7n]]], { keyColumns: Doc.doc }))).rejects.toThrow("a column declared @column.json() cannot be used as a key (in 'doc')");
    expect((await Doc.find([])).map((r) => r.n)).toEqual([0n, 0n]);
  }));

  it('mysql: a list of texts of a TIMESTAMP with offsets finds its rows', () => run(mysqlConfig, [
    ...table('stamp', 'id INT PRIMARY KEY, at TIMESTAMP(6) NULL'),
    `INSERT INTO ${T}_stamp VALUES (1, '2026-01-02 03:04:05.123456+00:00'), (2, '2026-03-29 01:30:00+09:00')`,
  ], async () => {
    const [one, two] = ['2026-01-02 03:04:05.123456+00:00', '2026-03-29 01:30:00+09:00'];
    const ids = async (conditions: unknown): Promise<unknown> => (await Stamp.find(conditions as never, { order: Stamp.id.asc() })).map((r) => r.id);
    expect(await ids([[Stamp.at, [one, two]]])).toEqual([1n, 2n]);
    expect(await ids([[Stamp.at, [one, '2030-01-01 00:00:00']]])).toEqual([1n]);
    expect([await ids(Stamp.at.notIn([one, '2030-01-01 00:00:00'] as never)), await ids(Stamp.at.notIn([one, two] as never)), await ids(Stamp.at.notIn([one, null] as never))]).toEqual([[2n], [], []]);
    expect(await ids([[[Stamp.id, Stamp.at], [[1n, one], [2n, one], [2n, two]]]])).toEqual([1n, 2n]);
  }));
});
