/** An `undefined` value leaves its column out of a write, as SKIP does, whatever the column and the database. */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, SKIP, closeAllPools, column, model } from '../../src';
import type { ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';

const configs = { sqlite: sqliteConfig, postgres: { ...pgConfig, driver: 'postgres' as const }, mysql: mysqlConfig };

// Every column has a default, so a column left out reads as it and one written as NULL does not
const DDL = {
  sqlite: `t TEXT DEFAULT 'd', n INTEGER DEFAULT 7, b INTEGER DEFAULT 1, at TEXT DEFAULT '2024-01-01 00:00:00', m TEXT DEFAULT '1.50', j TEXT DEFAULT '{"k":1}', c TEXT DEFAULT 'c'`,
  postgres: `t text DEFAULT 'd', n int DEFAULT 7, b boolean DEFAULT true, at timestamp DEFAULT '2024-01-01', m numeric(9,2) DEFAULT 1.50, j jsonb DEFAULT '{"k":1}', c text DEFAULT 'c'`,
  mysql: `t VARCHAR(20) DEFAULT 'd', n INT DEFAULT 7, b TINYINT(1) DEFAULT 1, at DATETIME DEFAULT '2024-01-01', m DECIMAL(9,2) DEFAULT 1.50, j JSON DEFAULT (JSON_OBJECT('k', 1)), c VARCHAR(20) DEFAULT 'c'`,
};
const NAMES = ['t', 'n', 'b', 'at', 'm', 'j', 'c'] as const;

function defineModel(db: keyof typeof configs) {
  const Base = DBModel.createDBBase(configs[db]);
  @model('uv_row')
  class RowModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.text() t?: string;
    @column.number() n?: number;
    @column.boolean() b?: boolean;
    @column.datetime() at?: string;
    @column.decimal() m?: string;
    @column.json<unknown>() j?: unknown;
    @column.custom((v) => v as string, (v) => (v === undefined ? null : v)) c?: string;
  }
  return { Base, Row: RowModel as typeof RowModel & ColumnsOf<RowModel> };
}

afterAll(() => closeAllPools());

describe.each(['sqlite', 'postgres', 'mysql'] as const)('%s', (db) => {
  let m: ReturnType<typeof defineModel>;
  const drop = () => m.Base.execute('DROP TABLE IF EXISTS uv_row');
  beforeAll(async () => {
    m = defineModel(db);
    await drop();
    await m.Base.execute(`CREATE TABLE uv_row (id INT PRIMARY KEY, ${DDL[db]})`);
    return async () => { await drop(); };
  });
  beforeEach(() => m.Base.execute('DELETE FROM uv_row'));

  /** The columns of row `id` that are NULL. */
  const nulls = async (id: number) => {
    const row = (await m.Row.findOne([[m.Row.id, id]]))! as unknown as Record<string, unknown>;
    return NAMES.filter((n) => row[n] === null);
  };
  const all = (value: unknown) => NAMES.map((n) => [m.Row[n], value]);

  // @verifies FR-604
  it('create and createMany give the column its default', async () => {
    const { Base, Row } = m;
    await Base.transaction(async () => {
      await Row.create([[Row.id, 1], ...all(undefined)] as never);
      await Row.createMany([[[Row.id, 2], ...all(undefined)], [[Row.id, 3], ...all(undefined)]] as never);
      await Row.createMany([[[Row.id, 4], ...all(undefined)], [[Row.id, 5], ...all(null)]] as never);
    });
    for (const id of [1, 2, 3, 4]) expect(await nulls(id)).toEqual([]);
    expect(await nulls(5)).toEqual(NAMES);
  });

  // @verifies FR-604
  it('update and updateMany keep what the column holds', async () => {
    const { Base, Row } = m;
    await Base.transaction(async () => {
      await Row.createMany([1, 2, 3].map((id) => [[Row.id, id]]) as never);
      await Row.update([[Row.id, 1]] as never, all(undefined) as never);
      await Row.update([[Row.id, 1]] as never, [...all(undefined).slice(1), [Row.t, 'new']] as never);
      // `n` declares no type, and takes it from a value
      await Row.updateMany([[[Row.id, 2], ...all(undefined)], [[Row.id, 3], ...all(null).filter(([c]) => c !== Row.n), [Row.n, 9]]] as never, { keyColumns: Row.id } as never);
    });
    expect(await nulls(1)).toEqual([]);
    expect((await Row.findOne([[Row.id, 1]]))!.t).toBe('new');
    expect(await nulls(2)).toEqual([]);
    expect(await nulls(3)).toEqual(NAMES.filter((n) => n !== 'n'));
  });

  // @verifies FR-605
  it('an updateMany row without its key is refused, whether undefined or SKIP', async () => {
    const { Base, Row } = m;
    for (const missing of [undefined, SKIP]) {
      await expect(Base.transaction(() => Row.updateMany([[[Row.id, missing], [Row.t, 'x']]] as never, { keyColumns: Row.id } as never)))
        .rejects.toThrow(/missing required key column/);
    }
  });
});
