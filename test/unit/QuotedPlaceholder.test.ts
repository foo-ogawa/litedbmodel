/** A `?` inside quotes is text: it takes no value, and the conditions after it keep theirs. */
import 'reflect-metadata';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { DBModel, column, model, sql } from '../../src';
import { condsToRecord } from '../../src/Column';
import type { ColumnsOf } from '../../src';
import { DBConditions } from '../../src/DBConditions';
import { PostgresDriver, closeAllPools } from '../../src/drivers';
import { renderPlaceholders } from '../../src/scp/makesql/handler';

const Base = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite', max: 1 } as never);
@model('qp_item')
class ItemModel extends Base {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

// @verifies SQL-1, COND-1-02
describe('a ? inside quotes', () => {
  it.each<[string, unknown, string, unknown[]]>([
    ['text without a value', [`name LIKE '%?%'`], "name LIKE '%?%'", []],
    ['sql tag without a value', sql`${Item.name} LIKE '%?%'`, "name LIKE '%?%'", []],
    ['a quote escaped by a backslash (MySQL)', [String.raw`name = '\'?'`], String.raw`name = '\'?'`, []],
    ['a value beside it', [`name LIKE '%?%' AND age = ?`, 10], "name LIKE '%?%' AND age = ?", [10]],
    ['a list beside it', [`name <> '?' AND age IN (?)`, [10, 20]], "name <> '?' AND age IN (?, ?)", [10, 20]],
    ['a quoted name', [`"a?" = ?`, 10], '"a?" = ?', [10]],
  ])('%s', (_name, cond, text, bound) => {
    const params: unknown[] = [];
    const where = new DBConditions(condsToRecord([cond, [Item.id, 1]] as never) as never).compile(params);
    expect({ where, params }).toEqual({ where: `${text} AND id = ?::bigint`, params: [...bound, 1] });
  });

  it('leaves the rows of the next condition right', async () => {
    await Base.execute('CREATE TABLE qp_item (id INTEGER PRIMARY KEY, name TEXT)');
    await Base.execute("INSERT INTO qp_item VALUES (1, 'a?'), (2, 'b?')");
    expect((await Item.find([[`${Item.name} LIKE '%?%'`], [Item.id, 2]] as never)).map((r) => r.id)).toEqual([2n]);
  });
});

// @verifies SQL-1
describe('the PostgreSQL placeholders', () => {
  it.each([
    ["a = '?' AND b = ?", "a = '?' AND b = $1"],
    ["a = 'it''s ?' AND b = ?", "a = 'it''s ?' AND b = $1"],
    [`"a?" = ? AND "it's" = ?`, `"a?" = $1 AND "it's" = $2`],
    ["a = ? -- don't ask?\n AND b = ?", "a = $1 -- don't ask?\n AND b = $2"],
    ["/* it's ? */ a = ? /* ? */ AND b = ?", "/* it's ? */ a = $1 /* ? */ AND b = $2"],
    ["a = '-- ?' AND b = '/*' AND c = ? AND d = '*/'", "a = '-- ?' AND b = '/*' AND c = $1 AND d = '*/'"],
  ])('%s', (text, rendered) => {
    expect(renderPlaceholders(text, 'postgres')).toBe(rendered);
    expect(renderPlaceholders(text, 'mysql')).toBe(text);
  });

  it('are the ones a condition binds', () => {
    const params: unknown[] = [];
    const where = new DBConditions({ "name = ? /* it's ? */": 'x', '"a?" = ?': 1 }).compile(params);
    expect(params).toEqual(['x', 1]);
    expect(renderPlaceholders(where, 'postgres')).toBe(`name = $1 /* it's ? */ AND "a?" = $2`);
  });
});

// @verifies SQL-1
describe('the v1 PostgreSQL driver', () => {
  // The driver runs a statement on a pooled client (the request's connection): the fake stands in for that client.
  const { Pool } = createRequire(import.meta.url)('pg') as { Pool: { prototype: { connect: unknown } } };
  const original = Pool.prototype.connect;
  afterEach(async () => {
    Pool.prototype.connect = original;
    await closeAllPools();
  });

  it('numbers the placeholders and leaves a quoted ? as written', async () => {
    const sent: unknown[] = [];
    Pool.prototype.connect = async () => Object.assign(new EventEmitter(), {
      query: async (query: unknown, values?: unknown) => {
        sent.push(typeof query === 'string' ? { text: query, values } : query);
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    });
    const driver = new PostgresDriver({ config: { host: 'quoted.invalid', port: 1, database: 'd', user: 'u', password: 'p' } });
    await driver.execute("SELECT 1 FROM t WHERE a LIKE '%?%' AND b = ? AND c <> 'it''s ?' AND d = ?", [1, 2]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ text: "SELECT 1 FROM t WHERE a LIKE '%?%' AND b = $1 AND c <> 'it''s ?' AND d = $2", values: [1, 2] });
  });
});
