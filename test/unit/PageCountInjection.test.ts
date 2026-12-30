/**
 * #356 — a `limit` / `offset` is a non-negative integer, whatever a request value is at run time: any other fails before a
 * statement is sent. `find()` writes the limit into its text and binds the offset, and `buildSelectSQL()` writes both.
 */
import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { DBModel, model, column } from '../../src';
import { PooledAsyncContext, type AsyncConnection, type AsyncConnectionPool } from '../../src/scp';

const sent: [sql: string, params: readonly unknown[]][] = [];
const conn: AsyncConnection = {
  async execute(sql, params) {
    sent.push([sql, params]);
    return [{ id: 1 }];
  },
  async run(sql, params) {
    sent.push([sql, params]);
    return { changes: 0, lastInsertRowid: 0 };
  },
};
const pool: AsyncConnectionPool = { async acquire() { return conn; }, async release() {} };
const runtime = { ctx: new PooledAsyncContext(pool), dialect: 'postgres', close: async () => {} } as never;
class Base extends DBModel {
  protected static _getScpRuntime() { return runtime; }
}
@model('page_items')
class ItemModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
}
const Item = ItemModel.asModel();

const injected = ['1; DELETE FROM page_items', '(SELECT 1)', -1, 1.5, Number.NaN];

// @verifies SEC-1, COND-3
describe('page counts are checked before a statement is sent (#356)', () => {
  it.each(injected)('find() rejects limit %j before sending anything', async (limit) => {
    sent.length = 0;
    await expect(Item.find([], { limit: limit as number })).rejects.toBeInstanceOf(TypeError);
    expect(sent).toEqual([]);
  });

  it.each(injected)('find() rejects offset %j before sending anything', async (offset) => {
    sent.length = 0;
    await expect(Item.find([], { limit: 10, offset: offset as number })).rejects.toBeInstanceOf(TypeError);
    expect(sent).toEqual([]);
  });

  it('buildSelectSQL() rejects a non-integer limit', () => {
    expect(() => Item.buildSelectSQL({}, { limit: '1; SELECT 1' as unknown as number })).toThrow(TypeError);
  });

  it('find() writes the limit and binds the offset after the values of the rest of the statement, and buildSelectSQL() writes both', async () => {
    sent.length = 0;
    const options = { limit: 10, offset: 0, joinParams: ['joined'], join: 'JOIN j ON j.v = ?', cte: { name: 'c', sql: 'SELECT ?', params: ['with'] }, append: 'FOR SHARE' };
    await Item.find([['id', 7]] as never, options);
    expect(sent).toEqual([['WITH c AS (SELECT $1) SELECT * FROM page_items JOIN j ON j.v = $2 WHERE id = $3 LIMIT 10 OFFSET $4 FOR SHARE', ['with', 'joined', 7, 0]]]);
    expect(Item.buildSelectSQL({ id: 7 }, { limit: 10, offset: 0 })).toEqual({ sql: 'SELECT * FROM page_items WHERE id = ? LIMIT 10 OFFSET 0', params: [7] });
  });
});
