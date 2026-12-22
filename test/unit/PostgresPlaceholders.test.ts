/**
 * The statement sent to PostgreSQL: each placeholder is numbered, and a `?` inside quotes or a comment
 * stays as written. pg fake pool on a real DBHandler. No live DB.
 */
import 'reflect-metadata';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DBModel, closeAllPools, column, model, sql } from '../../src';
import type { ColumnsOf } from '../../src';
import { DBHandler } from '../../src/DBHandler';
import { fakePgPool } from '../helpers/fakePools';

const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
const handler = new DBHandler({ host: 'pg-placeholders.invalid', port: 1, database: 'd', user: 'u', password: 'p', driver: 'postgres' });
Object.assign(handler.getDriver(), { pool: fakePgPool(query) });

@model('pp_item')
class ItemModel extends DBModel {
  @column({ primaryKey: true }) id?: number;
  @column() tenant?: number;
  @column() age?: number;
  @column() name?: string;
  protected static getHandler() { return handler; }
}
const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;

afterAll(async () => { await closeAllPools(); });

/** The text and values of the last statement the pool got. */
function sent(): { text: string; values: unknown[] } {
  const [first, values] = query.mock.calls.at(-1) as [string | { text: string; values: unknown[] }, unknown[]];
  return typeof first === 'string' ? { text: first, values } : { text: first.text, values: first.values };
}

describe('a ? inside quotes is text', () => {
  it.each<[string, unknown[], string, unknown[]]>([
    ['no value (text)', [`name LIKE '%?%'`], "name LIKE '%?%' AND tenant = $1", []],
    ['no value (sql tag)', sql`${Item.name} LIKE '%?%'` as never, "name LIKE '%?%' AND tenant = $1", []],
    ['a value beside it', [`name LIKE '%?%' AND age = ?`, 10], "name LIKE '%?%' AND age = $1 AND tenant = $2", [10]],
    ['a list beside it', [`name <> '?' AND age IN (?)`, [10, 20]], "name <> '?' AND age IN ($1, $2) AND tenant = $3", [10, 20]],
    ['a quoted name', [`"a?" = ?`, 10], '"a?" = $1 AND tenant = $2', [10]],
    ['a doubled quote', [`name = 'it''s ?' AND age = ?`, 10], "name = 'it''s ?' AND age = $1 AND tenant = $2", [10]],
  ])('%s', async (_name, cond, where, values) => {
    await Item.find([cond, [Item.tenant, 1]] as never);
    expect(sent()).toEqual({ text: `SELECT * FROM pp_item WHERE ${where}`, values: [...values, 1] });
  });
});

describe('comments, escape and dollar-quoted strings', () => {
  it.each<[string, string, string]>([
    ['a quote in a line comment', "SELECT id -- it's\nFROM t WHERE a = ? AND b = 'x'", "SELECT id -- it's\nFROM t WHERE a = $1 AND b = 'x'"],
    ['a quote in a block comment', "SELECT id /* it's\n */ FROM t WHERE a = ? AND b = 'x'", "SELECT id /* it's\n */ FROM t WHERE a = $1 AND b = 'x'"],
    ['a ? in a comment', 'SELECT id /* ? */ -- ?\nFROM t WHERE a = ?', 'SELECT id /* ? */ -- ?\nFROM t WHERE a = $1'],
    ['comment marks inside quotes', "SELECT '--', '/*' FROM t WHERE a = ? AND b = '*/'", "SELECT '--', '/*' FROM t WHERE a = $1 AND b = '*/'"],
    ['an escape string', String.raw`SELECT E'it\'s ? \\' FROM t WHERE a = ? AND b = 'x'`, String.raw`SELECT E'it\'s ? \\' FROM t WHERE a = $1 AND b = 'x'`],
    ['a dollar-quoted string', "SELECT $$it's ?$$ FROM t WHERE a = ? AND b = 'x'", "SELECT $$it's ?$$ FROM t WHERE a = $1 AND b = 'x'"],
    ['a tagged dollar-quoted string', "SELECT $q$it's $$ ?$q$ FROM t WHERE a = ? AND b = 'x'", "SELECT $q$it's $$ ?$q$ FROM t WHERE a = $1 AND b = 'x'"],
    ['a $ in a name', 'SELECT * FROM t WHERE a$$ = ? AND b$$ > 0', 'SELECT * FROM t WHERE a$$ = $1 AND b$$ > 0'],
    ['a backslash before the closing quote', String.raw`SELECT * FROM t WHERE a LIKE'a\' AND b = ? AND c = 'x'`, String.raw`SELECT * FROM t WHERE a LIKE'a\' AND b = $1 AND c = 'x'`],
  ])('%s', async (_name, statement, text) => {
    await ItemModel.execute(statement, [1]);
    expect(sent()).toEqual({ text, values: [1] });
  });
});
