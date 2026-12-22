/** A model reads its rows by its own database's rules, whichever other databases the process opened. */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { DBModel, column, model } from '../../src';
import type { DBConfig } from '../../src';

function defineRow(config: DBConfig) {
  const Base = DBModel.createDBBase(config);
  @model('td_row')
  class Row extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column.stringArray() tags?: string[];
    @column.json<unknown>() data?: unknown;
    @column.custom((v, extra: unknown = 'default') => `${String(v)}/${String(extra)}`) note?: string;
  }
  return Row;
}
const sqlite: DBConfig = { database: ':memory:', driver: 'sqlite' };
const postgres: DBConfig = { host: 'two-dialects.invalid', database: 'd', driver: 'postgres' };

describe.each([
  ['SQLite first', [sqlite, postgres]],
  ['PostgreSQL first', [postgres, sqlite]],
])('%s', (_name, configs) => {
  it('each model casts as its own driver returns values', () => {
    const rows = configs.map(defineRow);
    const S = rows[configs.indexOf(sqlite)];
    const P = rows[configs.indexOf(postgres)];
    // better-sqlite3 returns JSON text; pg returns the parsed value, for which a string is the value itself
    expect(S.fromObject({ tags: '["a","b"]', data: '{"k":1}' })).toMatchObject({ tags: ['a', 'b'], data: { k: 1 } });
    expect(P.fromObject({ tags: ['a', 'b'], data: 'hello' })).toMatchObject({ tags: ['a', 'b'], data: 'hello' });
    expect(P.fromObject({ tags: '{a,"b c"}', data: { k: 1 } })).toMatchObject({ tags: ['a', 'b c'], data: { k: 1 } });
  });

  it("calls a custom converter with the value alone", () => {
    expect(defineRow(configs[0]).fromObject({ note: 'n' })).toMatchObject({ note: 'n/default' });
  });
});
