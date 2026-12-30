/**
 * MySQL takes the records of a batch write and the values of a list as ONE JSON text. A value is stored, and found, as it
 * was written: by `DBModel` and by the statements of the generated code (the SQL the write compiler makes of the declared
 * column types, run through the leaf the generated module calls).
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as mysql from 'mysql2/promise';
import { DBModel, closeAllPools, column, model, dbRaw, dbDynamic, type ColumnsOf } from '../../src';
import { PooledAsyncContext, mysqlConnectionPool, mysqlDeboxPoolOptions, transaction } from '../../src/scp';
import { leafHandlersAsync } from '../../src/scp/leaves';
import { mysqlUpdateManyJson } from '../../src/scp/makesql/json-batch';
import { compileWriteNode } from '../../src/scp/makesql/tx';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';
import { request } from '../helpers/requests';

const pool = mysql.createPool({ ...mysqlConfig, ...mysqlDeboxPoolOptions } as never);
afterAll(async () => { await Promise.all([pool.end(), closeAllPools()]); });

const raw = async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => (await pool.query(sql, params))[0] as Record<string, unknown>[];

/** A statement of a generated module: its leaf, run with the arguments the module passes it. */
const generated = (sql: string, params: unknown[]): Promise<unknown> =>
  request(() => {
    const execAsync = new PooledAsyncContext(mysqlConnectionPool(pool as never));
    return transaction(execAsync, () => leafHandlersAsync({ execAsync, dialect: 'mysql' }).writeSQL(sql, params as never, '', '', 0n, 0n, null), {}, 'mysql');
  });

@model('mysql_numbers')
class NumberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.float() d?: number | null;
  @column.bigint() n?: bigint | null;
}
const Numbers = NumberModel as typeof NumberModel & ColumnsOf<NumberModel>;

/** MySQL rounds the second when it reads it out of JSON as a number. */
const FRACTIONS = [0.1 + 0.2, 123456789012345.67, 1 / 3, -1.5, 1e-7, 1e25];

// @verifies SQL-2
describe.skipIf(skipIntegrationTests)('MySQL: a fraction in the JSON of a list', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  beforeEach(async () => {
    await raw('DROP TABLE IF EXISTS mysql_numbers');
    await raw('CREATE TABLE mysql_numbers (id INT PRIMARY KEY, d DOUBLE, n INT)');
  });
  afterAll(async () => { await raw('DROP TABLE IF EXISTS mysql_numbers'); });

  const saved = async (): Promise<unknown[]> => (await raw('SELECT d FROM mysql_numbers ORDER BY id')).map((r) => r.d);
  const ids = (rows: { id?: bigint }[]): number[] => rows.map((r) => Number(r.id));
  const all = FRACTIONS.map((_, i) => i);

  it('is stored and found with every digit', async () => {
    await Numbers.transaction(() => Numbers.createMany(FRACTIONS.map((d, i) => [[Numbers.id, BigInt(i)], [Numbers.d, d]])));
    expect(await saved()).toEqual(FRACTIONS);
    expect(ids(await Numbers.find([[Numbers.d, FRACTIONS]], { order: 'id' }))).toEqual(all);
    await raw('UPDATE mysql_numbers SET d = NULL');
    await Numbers.transaction(() => Numbers.updateMany(FRACTIONS.map((d, i) => [[Numbers.id, BigInt(i)], [Numbers.d, d]]), { keyColumns: Numbers.id }));
    expect(await saved()).toEqual(FRACTIONS);
    await Numbers.transaction(() => Numbers.updateMany(FRACTIONS.map((d, i) => [[Numbers.d, d], [Numbers.n, BigInt(i + 10)]]), { keyColumns: Numbers.d }));
    expect((await raw('SELECT n FROM mysql_numbers ORDER BY id')).map((r) => Number(r.n))).toEqual(all.map((i) => i + 10));
  });

  it('that is NaN or an infinity fails, and names the column', async () => {
    await raw('INSERT INTO mysql_numbers (id, d) VALUES (1, 1), (2, 2)');
    for (const v of [NaN, Infinity, -Infinity]) {
      await expect(Numbers.transaction(() => Numbers.createMany([[[Numbers.id, 3n], [Numbers.d, 1.5]], [[Numbers.id, 4n], [Numbers.d, v]]]))).rejects.toThrow('Unknown column');
      await expect(Numbers.transaction(() => Numbers.updateMany([[[Numbers.id, 1n], [Numbers.d, v]], [[Numbers.id, 2n], [Numbers.d, 3]]], { keyColumns: Numbers.id }))).rejects.toThrow('Unknown column');
      await expect(Numbers.find([[Numbers.d, [v, 1]]])).rejects.toThrow('Unknown column');
    }
    expect(await saved()).toEqual([1, 2]);
  });

  it('that is NaN or an infinity fails in a column of texts and in one of no type, as in a record written alone', async () => {
    await raw('ALTER TABLE mysql_numbers ADD COLUMN t VARCHAR(20), ADD COLUMN b VARBINARY(20)');
    @model('mysql_numbers')
    class OtherModel extends DBModel {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column.text() t?: string;
      @column.passthrough() b?: unknown;
    }
    const Other = OtherModel as typeof OtherModel & ColumnsOf<OtherModel>;
    await raw("INSERT INTO mysql_numbers (id, t, b) VALUES (1, 'a', 'a'), (2, 'b', 'b')");
    const row = (id: bigint, name: 't' | 'b', v: unknown) => [[Other.id, id], [Other[name], v]] as never;
    // A list of DBModel is written in the statement, as the published version does: MySQL refuses the word itself.
    const values = { 'values.id': 'id', 'values.t': 't' };
    const insert = compileWriteNode({ component: 'Insert', ports: { table: 'mysql_numbers', batch: 'true', ...values } } as never, 'mysql', (_table, column) => (column === 'id' ? 'BIGINT' : 'TEXT')).sql;
    for (const name of ['t', 'b'] as const) {
      for (const v of [NaN, Infinity, -Infinity]) {
        await expect(Other.transaction(() => Other.create(row(3n, name, v)))).rejects.toThrow();
        for (const beside of ['x', 1.5, true, null, v]) {
          const refused = `MySQL cannot store NaN or an infinity (in '${name}')`;
          if (name === 't') await expect(generated(insert, [[{ id: 3n, t: beside }, { id: 4n, t: v }]])).rejects.toThrow(refused);
          await expect(Other.transaction(() => Other.createMany([row(3n, name, beside), row(4n, name, v)]))).rejects.toThrow('Unknown column');
          await expect(Other.transaction(() => Other.createMany([row(1n, name, beside), row(2n, name, v)], { onConflict: Other.id, onConflictUpdate: 'all' }))).rejects.toThrow('Unknown column');
          await expect(Other.transaction(() => Other.updateMany([row(1n, name, beside), row(2n, name, v)], { keyColumns: Other.id }))).rejects.toThrow('Unknown column');
        }
      }
    }
    expect(await raw('SELECT id, t, CAST(b AS CHAR) AS b FROM mysql_numbers ORDER BY id')).toEqual([{ id: 1, t: 'a', b: 'a' }, { id: 2, t: 'b', b: 'b' }]);
  });

  it('[generated] is stored with every digit, and a document it holds is as it is', async () => {
    await raw('ALTER TABLE mysql_numbers ADD COLUMN doc JSON');
    const source = "JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d', doc JSON PATH '$.doc'))";
    const records = FRACTIONS.map((d, i) => ({ id: BigInt(i), d, doc: { f: 1.5 } }));
    await generated(`INSERT INTO mysql_numbers (id, d, doc) SELECT jt.id, jt.d, jt.doc FROM ${source} jt`, [records]);
    expect(await saved()).toEqual(FRACTIONS);
    expect(await raw("SELECT DISTINCT JSON_TYPE(JSON_EXTRACT(doc, '$.f')) AS t FROM mysql_numbers")).toEqual([{ t: 'DOUBLE' }]);
    await generated("DELETE FROM mysql_numbers WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt)", [FRACTIONS]);
    expect(await saved()).toEqual([]);
  });

  it('that is a key of no declared type stays a number, which the JSON value compares with', async () => {
    for (const [i, d] of [1.5, 1e25].entries()) await raw('INSERT INTO mysql_numbers (id, d) VALUES (?, ?)', [i, d]);
    const update = mysqlUpdateManyJson({ tableName: 'mysql_numbers', keyColumns: ['d'], updateColumns: ['n'], records: [{ d: 1.5, n: 7 }, { d: 1e25, n: 7 }] });
    await raw(update.sql, update.params as unknown[]);
    expect((await raw('SELECT n FROM mysql_numbers ORDER BY id')).map((r) => Number(r.n))).toEqual([7, 7]);
  });
});

@model('mysql_wide_numbers')
class WideModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.float() d?: number | null;
  @column.bigint() u?: bigint | null;
  @column.decimal() w?: string | null;
  @column.bigint() bits?: bigint | null;
}
const Wide = WideModel as typeof WideModel & ColumnsOf<WideModel>;

// @verifies SQL-2
describe.skipIf(skipIntegrationTests)('MySQL: a batch write of numbers that a JSON_TABLE column of numbers does not hold', () => {
  const [DIGITS, OTHER] = ['1'.repeat(50), '2'.repeat(50)];
  const COLUMNS = { id: 'BIGINT', d: 'DOUBLE', w: 'DECIMAL(65,0)', bits: 'INTEGER' };
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  beforeEach(async () => {
    await raw('DROP TABLE IF EXISTS mysql_wide_numbers');
    await raw('CREATE TABLE mysql_wide_numbers (id INT PRIMARY KEY, d DOUBLE, u BIGINT UNSIGNED, w DECIMAL(65,0), bits BIT(8))');
  });
  afterAll(async () => { await raw('DROP TABLE IF EXISTS mysql_wide_numbers'); });

  const saved = async (): Promise<unknown[]> =>
    (await raw('SELECT d, CAST(u AS CHAR) AS u, CAST(w AS CHAR) AS w, bits + 0 AS bits FROM mysql_wide_numbers ORDER BY id')).map((r) => [r.d, r.u, r.w, r.bits === null ? null : Number(r.bits)]);

  it('saves each of them as it is', async () => {
    await Wide.transaction(() => Wide.createMany([
      [[Wide.id, 1n], [Wide.d, -1.7976931348623157e308], [Wide.u, 2n ** 64n - 1n], [Wide.w, DIGITS], [Wide.bits, 5n]],
      [[Wide.id, 2n], [Wide.d, 5e-324], [Wide.u, 2n ** 63n], [Wide.w, (10n ** 40n) as never], [Wide.bits, 255n]],
      [[Wide.id, 3n], [Wide.d, 1e40], [Wide.u, 1n], [Wide.w, -(2n ** 64n) as never], [Wide.bits, 0n]],
      [[Wide.id, 4n], [Wide.d, 1e-40], [Wide.u, 0n], [Wide.w, 1e38 as never], [Wide.bits, 1n]],
    ]));
    expect(await saved()).toEqual([
      [-1.7976931348623157e308, String(2n ** 64n - 1n), DIGITS, 5],
      [5e-324, String(2n ** 63n), String(10n ** 40n), 255],
      [1e40, '1', String(-(2n ** 64n)), 0],
      [1e-40, '0', `1${'0'.repeat(38)}`, 1],
    ]);
    await Wide.transaction(() => Wide.updateMany([[[Wide.id, 1n], [Wide.w, OTHER], [Wide.bits, 7n]], [[Wide.id, 2n], [Wide.w, DIGITS], [Wide.bits, 0n]]], { keyColumns: Wide.id }));
    expect((await saved()).slice(0, 2)).toEqual([[-1.7976931348623157e308, String(2n ** 64n - 1n), OTHER, 7], [5e-324, String(2n ** 63n), DIGITS, 0]]);
  });

  it('[generated] saves a decimal of a declared column as it is, and an integer in a BIT column', async () => {
    const columns = Object.keys(COLUMNS);
    const resolve = (_table: string, column: string): string => COLUMNS[column as keyof typeof COLUMNS];
    const ports = (family: string, names: readonly string[]): Record<string, unknown> => Object.fromEntries(names.map((c) => [`${family}.${c}`, c]));
    const node = (component: string, of: Record<string, unknown>): string => compileWriteNode({ component, ports: { table: 'mysql_wide_numbers', batch: 'true', ...of } } as never, 'mysql', resolve).sql;
    const insert = node('Insert', ports('values', columns));
    const update = node('Update', { ...ports('key', ['id']), ...ports('set', columns.slice(1)) });
    await generated(insert, [[{ id: 1n, d: 0.1 + 0.2, w: DIGITS, bits: 5n }, { id: 2n, d: null, w: null, bits: null }]]);
    expect(await saved()).toEqual([[0.1 + 0.2, null, DIGITS, 5], [null, null, null, null]]);
    await generated(update, [[{ id: 1n, d: 123456789012345.67, w: OTHER, bits: 255n }, { id: 2n, d: 1.5, w: DIGITS, bits: 0n }]]);
    expect(await saved()).toEqual([[123456789012345.67, null, OTHER, 255], [1.5, null, DIGITS, 0]]);
  });
});

@model('mysql_text_numbers')
class TextNumberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() i?: bigint | null;
  @column.boolean() ok?: boolean | null;
  @column.float() f?: number | null;
  @column.bigint() bits?: bigint | null;
}
const TextNumbers = TextNumberModel as typeof TextNumberModel & ColumnsOf<TextNumberModel>;

// @verifies SQL-2
describe.skipIf(skipIntegrationTests)('MySQL: a batch write of a text that is no number into a column of numbers', () => {
  const COLUMNS = { id: 'BIGINT', i: 'INTEGER', ok: 'BOOLEAN', f: 'FLOAT', bits: 'INTEGER' };
  const set = ['i', 'ok', 'f', 'bits'];
  const resolve = (_table: string, column: string): string => COLUMNS[column as keyof typeof COLUMNS];
  const ports = (family: string, names: readonly string[]): Record<string, unknown> => Object.fromEntries(names.map((c) => [`${family}.${c}`, c]));
  const node = (component: string, of: Record<string, unknown>): string => compileWriteNode({ component, ports: { table: 'mysql_text_numbers', batch: 'true', ...of } } as never, 'mysql', resolve).sql;
  const insert = node('Insert', ports('values', Object.keys(COLUMNS)));
  const update = node('Update', { ...ports('key', ['id']), ...ports('set', set), 'skip.f': 'f' });
  const record = (id: bigint, over: Record<string, unknown> = {}): Record<string, unknown> => ({ id, i: null, ok: null, f: null, bits: null, _skip_f: false, ...over });

  beforeAll(() => DBModel.setConfig(mysqlConfig));
  beforeEach(async () => {
    await raw('DROP TABLE IF EXISTS mysql_text_numbers');
    await raw('CREATE TABLE mysql_text_numbers (id INT PRIMARY KEY, i INT, ok BOOLEAN, f FLOAT, bits BIT(8))');
    await raw("INSERT INTO mysql_text_numbers VALUES (1, 1, 1, 1.2345678, b'1')");
  });
  afterAll(async () => { await raw('DROP TABLE IF EXISTS mysql_text_numbers'); });

  const saved = async (): Promise<unknown[]> =>
    (await raw('SELECT id, i, ok, f * 1 AS f, bits + 0 AS bits FROM mysql_text_numbers ORDER BY id')).map((r) => [r.id, r.i, r.ok, r.f, r.bits].map((v) => (v === null ? null : Number(v))));
  const SEEDED = [1, 1, 1, Math.fround(1.2345678), 1];

  it('[generated] fails', async () => {
    for (const col of set) {
      for (const text of ['abc', '', '12abc', 'true']) {
        await expect(generated(insert, [[record(2n, { [col]: text })]]), `insert ${col} '${text}'`).rejects.toThrow('Invalid JSON value for CAST');
        await expect(generated(update, [[record(1n, { [col]: text })]]), `update ${col} '${text}'`).rejects.toThrow('Invalid JSON value for CAST');
      }
    }
    expect(await saved()).toEqual([SEEDED]);
  });

  it('[generated] saves a number, the text of one, a boolean, a null and a column left out as before', async () => {
    await generated(insert, [[record(2n, { i: '7', ok: true, f: '2.5', bits: '7' }), record(3n), { id: 4n, ok: false, bits: true }]]);
    expect((await saved()).slice(1)).toEqual([[2, 7, 1, 2.5, 7], [3, null, null, null, null], [4, null, 0, null, 1]]);
    await generated(update, [[record(1n, { i: 5n, ok: false, f: 9, bits: 255n, _skip_f: true }), record(2n, { f: 0.1 + 0.2 })]]);
    expect((await saved()).slice(0, 2)).toEqual([[1, 5, 0, Math.fround(1.2345678), 255], [2, null, null, Math.fround(0.1 + 0.2), null]]);
  });

  it('[DBModel] updateMany fails', async () => {
    for (const col of set) {
      for (const text of ['abc', '', '12abc']) {
        // As create() does: an empty text in a BIT column is stored as 0.
        if (col === 'bits' && text === '') continue;
        await expect(TextNumbers.transaction(() => TextNumbers.updateMany([[[TextNumbers.id, 1n], [TextNumbers[col as 'i'], text as never]]], { keyColumns: TextNumbers.id })), `${col} '${text}'`).rejects.toThrow(/Incorrect|truncated|too long/);
      }
    }
    expect(await saved()).toEqual([SEEDED]);
  });
});

@model('mysql_other_numbers')
class OtherNumberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() text_int?: bigint | null;
  @column.boolean() text_flag?: boolean | null;
  @column.float() text_float?: number | null;
  @column.float() decimal_float?: number | null;
  @column.bigint() double_int?: bigint | null;
  @column.float() wide_float?: number | null;
  @column.bigint() bits?: bigint | null;
}
const OtherNumbers = OtherNumberModel as typeof OtherNumberModel & ColumnsOf<OtherNumberModel>;

// @verifies SQL-2, COL-3, FR-002-12
describe.skipIf(skipIntegrationTests)('MySQL: a number in a column of another type than the one declared', () => {
  const VALUES: Readonly<Record<string, readonly unknown[]>> = {
    text_int: [5n, -7n, 2n ** 64n, 1.5],
    text_flag: [true, false],
    text_float: [1.5, 5, 1e20, 0.1 + 0.2, 1e-7],
    decimal_float: [Number(2n ** 64n - 1n), 7],
    double_int: [1e-31, 5n, 2n ** 53n],
    wide_float: [Number(2n ** 63n), 7],
    bits: [5n, 2n ** 63n, 2n ** 64n - 1n],
  };
  const COLUMNS = Object.keys(VALUES);
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  beforeEach(async () => {
    await raw('DROP TABLE IF EXISTS mysql_other_numbers');
    await raw('CREATE TABLE mysql_other_numbers (id INT PRIMARY KEY, text_int VARCHAR(80), text_flag VARCHAR(80), text_float VARCHAR(80), decimal_float DECIMAL(65,0), double_int DOUBLE, wide_float BIGINT UNSIGNED, bits BIT(64))');
  });
  afterAll(async () => { await raw('DROP TABLE IF EXISTS mysql_other_numbers'); });

  const read = async (column: string): Promise<unknown[]> =>
    (await raw(`SELECT CAST(${column === 'bits' ? 'bits + 0' : column} AS CHAR) AS v FROM mysql_other_numbers ORDER BY id`)).map((r) => r.v);
  const rows = (column: string, values: readonly unknown[]) => values.map((v, i) => [[OtherNumbers.id, BigInt(i)], [OtherNumbers[column as 'bits'], v]]) as never[];

  // A column of texts declared as one of numbers: as the published version, the table of values of updateMany takes one
  // type for the column, so a list that mixes the forms of a number stores each number as that type writes it (`5.0`).
  const mixes = (values: readonly unknown[]): boolean => {
    const numbers = values.filter((v) => typeof v === 'number' || typeof v === 'bigint').map(Number);
    return (numbers.some(Number.isInteger) && !numbers.every(Number.isInteger)) || (numbers.some((v) => Math.abs(v % 1) === 0.5) && numbers.some((v) => String(v).includes('e')));
  };
  const asUpdated = (got: unknown[], text: boolean, values: readonly unknown[]): unknown[] => (text && mixes(values) ? got.map((v) => (v === null ? null : Number(v))) : got);

  it.each(COLUMNS)('%s: every way of writing it saves what create() saves', async (column) => {
    const saved = async (values: readonly unknown[], write: (made: never[]) => Promise<unknown>): Promise<unknown[]> => {
      await OtherNumbers.transaction(() => write(rows(column, values)));
      const got = await read(column);
      await raw('DELETE FROM mysql_other_numbers');
      return got;
    };
    const update = async (made: never[]): Promise<void> => {
      await OtherNumbers.createMany((made as unknown[][]).map(([id]) => [id]) as never);
      await OtherNumbers.updateMany(made, { keyColumns: OtherNumbers.id });
    };
    for (const values of [VALUES[column], ...VALUES[column].map((v) => [v, null, v])]) {
      const alone = await saved(values, async (made) => { for (const row of made) await OtherNumbers.create(row); });
      expect(await saved(values, (made) => OtherNumbers.createMany(made)), 'createMany').toEqual(alone);
      expect(await saved(values, (made) => OtherNumbers.createMany(made, { onConflict: OtherNumbers.id, onConflictUpdate: [OtherNumbers[column as 'bits']] })), 'upsert').toEqual(alone);
      expect(asUpdated(await saved(values, update), column.startsWith('text_'), values), 'updateMany').toEqual(asUpdated(alone, column.startsWith('text_'), values));
    }
  });

  // @verifies CRUD-6, CRUD-5-1
  it.each(['INT', 'BIGINT', 'DECIMAL(10,0)', 'DECIMAL(65,30)', 'DOUBLE', 'FLOAT', 'BIT(8)', 'VARCHAR(80)', 'TEXT'])('a number halfway between two integers in a column of %s is what create() saves', async (type) => {
    const POSITIVE = [[2.5, 1], [0.5, 1.5, 3.5], [2.5, 0.1, 3, null], [2.5, 1e-7, 0.1 + 0.2, 0], [126.5, 5n]];
    const lists = type === 'BIT(8)' ? POSITIVE : [...POSITIVE, [-2.5, -0.5, 7], [123456789.5, -1.25e-10], [-0.5, -5n]];
    for (const column of ['bits', 'text_float'] as const) {
      await raw('DROP TABLE IF EXISTS mysql_other_numbers');
      await raw(`CREATE TABLE mysql_other_numbers (id INT PRIMARY KEY, ${column} ${type})`);
      const read = async () => (await raw(`SELECT CAST(${type === 'BIT(8)' ? `${column} + 0` : column} AS CHAR) AS v FROM mysql_other_numbers ORDER BY id`)).map((r) => r.v);
      for (const values of lists) {
        const made = rows(column, values);
        const saved = async (write: () => Promise<unknown>): Promise<unknown[]> => {
          await raw('DELETE FROM mysql_other_numbers');
          await OtherNumbers.transaction(write);
          return read();
        };
        const empty = () => OtherNumbers.createMany((made as unknown[][]).map(([id]) => [id]) as never);
        const alone = await saved(async () => { for (const row of made) await OtherNumbers.create(row); });
        const what = `${column} ${values}`;
        expect(await saved(async () => { await empty(); for (const [id, pair] of made as unknown[][]) await OtherNumbers.update([id] as never, [pair] as never); }), `update ${what}`).toEqual(alone);
        expect(await saved(() => OtherNumbers.createMany(made)), `createMany ${what}`).toEqual(alone);
        expect(await saved(() => OtherNumbers.createMany(made, { onConflict: OtherNumbers.id, onConflictUpdate: [OtherNumbers[column]] })), `upsert ${what}`).toEqual(alone);
        const text = type === 'TEXT' || type.startsWith('VARCHAR');
        expect(asUpdated(await saved(async () => { await empty(); await OtherNumbers.updateMany(made, { keyColumns: OtherNumbers.id }); }), text, values), `updateMany ${what}`).toEqual(asUpdated(alone, text, values));
      }
    }
  });

  it.each(['VARCHAR(30)', 'CHAR(30)', 'TEXT', 'BIGINT', 'DECIMAL(65,30)', 'DOUBLE', 'BIT(8)'])('[generated] an integer and a boolean in a column of %s are what a row written alone saves', async (type) => {
    await raw('DROP TABLE IF EXISTS mysql_other_numbers');
    await raw(`CREATE TABLE mysql_other_numbers (id INT PRIMARY KEY, n ${type}, ok ${type})`);
    const resolve = (_table: string, column: string): string => (column === 'ok' ? 'BOOLEAN' : 'BIGINT');
    const compiled = (component: string, batch: string, of: Record<string, unknown>) => compileWriteNode({ component, ports: { table: 'mysql_other_numbers', batch, ...of } } as never, 'mysql', resolve).sql;
    const insert = compiled('Insert', 'true', { 'values.id': 'id', 'values.n': 'n', 'values.ok': 'ok' });
    const update = compiled('Update', 'true', { 'key.id': 'id', 'set.n': 'n', 'set.ok': 'ok' });
    const values: [bigint, boolean][] = type === 'BIT(8)' ? [[5n, true], [0n, false], [255n, true]] : [[5n, true], [0n, false], [-1n, true], [2n ** 53n + 1n, false]];
    const records = values.map(([n, ok], i) => ({ id: BigInt(i), n, ok }));
    const saved = () => raw('SELECT n + 0 AS number, ok + 0 AS flag, HEX(n) AS n, HEX(ok) AS ok FROM mysql_other_numbers ORDER BY id');
    for (const { id, n, ok } of records) await raw('INSERT INTO mysql_other_numbers (id, n, ok) VALUES (?, ?, ?)', [id, n, ok]);
    const alone = await saved();
    await raw('DELETE FROM mysql_other_numbers');
    await generated(insert, [records]);
    expect(await saved(), 'insert').toEqual(alone);
    await raw('UPDATE mysql_other_numbers SET n = NULL, ok = NULL');
    await generated(update, [records]);
    expect(await saved(), 'update').toEqual(alone);
  });

  it('is the text of the number in a column of texts', async () => {
    await OtherNumbers.transaction(() => OtherNumbers.createMany([[[OtherNumbers.id, 1n]], [[OtherNumbers.id, 2n]]]));
    await OtherNumbers.transaction(() => OtherNumbers.updateMany([
      [[OtherNumbers.id, 1n], [OtherNumbers.text_int, 5n], [OtherNumbers.text_flag, true]],
      [[OtherNumbers.id, 2n], [OtherNumbers.text_int, -7n], [OtherNumbers.text_flag, false]],
    ], { keyColumns: OtherNumbers.id }));
    expect([await read('text_int'), await read('text_flag')]).toEqual([['5', '-7'], ['1', '0']]);
  });
});

@model('mysql_sql_values')
class SqlValueModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() n?: bigint;
  @column.bigint() m?: bigint;
  @column.bigint() kept?: bigint;
}
const SqlValues = SqlValueModel as typeof SqlValueModel & ColumnsOf<SqlValueModel>;

// @verifies CRUD-6
describe.skipIf(skipIntegrationTests)('MySQL: SQL values of updateMany', () => {
  beforeAll(() => DBModel.setConfig(mysqlConfig));
  beforeEach(async () => {
    await raw('DROP TABLE IF EXISTS mysql_sql_values');
    await raw('CREATE TABLE mysql_sql_values (id BIGINT PRIMARY KEY, n BIGINT, m BIGINT, kept BIGINT)');
    await raw('INSERT INTO mysql_sql_values VALUES (1, 10, 1, 7), (2, 20, 1, 8), (3, 30, 1, 9)');
  });
  afterAll(async () => { await raw('DROP TABLE IF EXISTS mysql_sql_values'); });

  it('may name a column of the row, one it writes or one it leaves, beside SQL that names none', async () => {
    await SqlValues.transaction(() => SqlValues.updateMany([
      [[SqlValues.id, 1n], [SqlValues.n, dbRaw('n + 1')], [SqlValues.m, dbDynamic('ABS(?)', [-4])]],
      [[SqlValues.id, 2n], [SqlValues.n, dbRaw('kept + 1')], [SqlValues.m, 5n]],
      [[SqlValues.id, 3n], [SqlValues.n, dbDynamic('ABS(?)', [-6])], [SqlValues.m, dbDynamic('n + ?', [100])]],
    ], { keyColumns: SqlValues.id }));
    expect((await raw('SELECT n, m FROM mysql_sql_values ORDER BY id')).map((r) => [Number(r.n), Number(r.m)])).toEqual([[11, 4], [9, 5], [6, 130]]);
  });
});
