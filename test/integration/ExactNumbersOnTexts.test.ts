/**
 * A column that a model declares as DECIMAL or BIGINT and that holds texts: '001', '1' and '1.0' are three of them, as in
 * the statement without the declaration. Live MySQL (:3307); the tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, model, column, dbIn, dbTupleIn, hasMany, sql, type Conds } from '../../src';
import { mysqlConfig, skipIntegrationTests } from '../helpers/setup';

const TYPES = ['VARCHAR(20)', 'CHAR(20)', 'TEXT', 'VARBINARY(20)', "ENUM('2','001','1','1.0','ORD-1')"];
const cases = TYPES.flatMap((type) => (['decimal', 'bigint'] as const).map((family) => [type, family] as const));

describe.skipIf(skipIntegrationTests).each(cases)('a %s column declared as %s, on mysql', (type, family) => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const [ROWS, LINKS] = ['rows', 'links'].map((name) => `on_texts_${name}_${cases.findIndex(([t, f]) => t === type && f === family)}_${process.pid}`);
  const declared = (options?: { primaryKey?: boolean }) => (family === 'decimal' ? column.decimal(options) : column.bigint(options));

  @model(ROWS)
  class RowModel extends Base {
    @(declared({ primaryKey: true })) code?: never;
    @column({ primaryKey: true }) grp?: string;
    @column() note?: string;
    /** The text of the code, which a bigint is not. */
    @column() name?: string;
  }
  const Row = RowModel.asModel();

  @model(LINKS)
  class LinkModel extends Base {
    @column.number({ primaryKey: true }) id?: number;
    @column() code?: string;
    @column() grp?: string;
    @hasMany(() => [Link.code, Row.code]) declare rows: Promise<RowModel[]>;
    @hasMany(() => [[Link.code, Row.code], [Link.grp, Row.grp]]) declare pairs: Promise<RowModel[]>;
  }
  const Link = LinkModel.asModel();

  const run = (text: string) => Base.execute(text);
  const drop = async () => { for (const table of [ROWS, LINKS]) await run(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    await drop();
    await run(`CREATE TABLE ${ROWS} (code ${type}, grp VARCHAR(5), note VARCHAR(10), name VARCHAR(20))`);
    await run(`CREATE TABLE ${LINKS} (id INT, code VARCHAR(20), grp VARCHAR(5))`);
  }));
  beforeEach(() => Base.transaction(async () => {
    await run(`DELETE FROM ${ROWS}`);
    await run(`DELETE FROM ${LINKS}`);
    await run(`INSERT INTO ${ROWS} VALUES ${['001', '1', '1.0', '2', 'ORD-1'].map((code) => `('${code}', 'g', '-', '${code}')`).join(', ')}`);
    await run(`INSERT INTO ${LINKS} VALUES (1, '1', 'g'), (2, '2', 'g')`);
  }));
  afterAll(() => Base.transaction(drop));

  const of = (rows: readonly object[]) => rows.map((row) => String((row as { name: unknown }).name)).sort();
  const left = async (where = '1 = 1') => of((await run(`SELECT name FROM ${ROWS} WHERE ${where}`)).rows);
  const texts = (...values: unknown[]) => values as never[];

  it.each<[string, () => Conds, string[]]>([
    ['a list', () => [[Row.code, texts('1', '2')]], ['1', '2']],
    ['a list of one', () => [[Row.code, texts('1')]], ['1']],
    ['one value', () => [[Row.code, '1' as never]], ['1']],
    ['a list with a text that is no number', () => [[Row.code, texts('ORD-1', '1')]], ['1', 'ORD-1']],
    ['a list with NULL', () => [[Row.code, texts('1', '2', null)]], ['1', '2']],
    ['dbIn()', () => [[Row.code, dbIn(texts('1', '2'))]], ['1', '2']],
    ['IN (?)', () => [['code IN (?)', texts('1', '2')]], ['1', '2']],
    ['IN (?, ?)', () => [['code IN (?, ?)', texts('1', '2')]], ['1', '2']],
    ['a list beside another ?', () => [['grp = ? AND code IN (?)', ['g', texts('1', '2')]]], ['1', '2']],
    ['sql', () => [sql`${Row.code} IN (${texts('1', '2')})`], ['1', '2']],
    ['a composite key', () => [[[Row.code, Row.grp], [texts('1', 'g')]]], ['1']],
    ['composite keys', () => [[[Row.code, Row.grp], [texts('1', 'g'), texts('2', 'g')]]], ['1', '2']],
    ['rows of one column', () => [['__tuple__', dbTupleIn(['code'], [['1'], ['2']])]], ['1', '2']],
    ['notIn()', () => [Object.entries(Row.code.notIn(texts('1', '2')))[0] as never], ['001', '1.0', 'ORD-1']],
    ['NOT IN (?)', () => [['code NOT IN (?)', texts('1', '2')]], ['001', '1.0', 'ORD-1']],
    ['NOT (… IN (?))', () => [['NOT (code IN (?))', texts('1', '2')]], ['001', '1.0', 'ORD-1']],
    ['NOT IN with NULL', () => [['code NOT IN (?)', texts('1', '2', null)]], []],
    ['NOT (… IN (?)) with NULL', () => [['NOT (code IN (?))', texts('1', null)]], []],
  ])('%s names the rows of its texts: found, changed and deleted', async (_what, conditions, named) => {
    expect(of(await Row.find(conditions()))).toEqual(named);
    await Base.transaction(() => Row.update(conditions(), [[Row.note, 'x']]).then(() => {}));
    expect(await left("note = 'x'")).toEqual(named);
    await Base.transaction(() => Row.delete(conditions()).then(() => {}));
    expect(await left()).toEqual(['001', '1', '1.0', '2', 'ORD-1'].filter((code) => !named.includes(code)));
  });

  it('updateMany, findById and the relations name the rows of their keys', async () => {
    await Base.transaction(() => Row.updateMany([[[Row.code, '1' as never], [Row.note, 'x']]], { keyColumns: Row.code }).then(() => {}));
    expect(await left("note = 'x'")).toEqual(['1']);
    await Base.transaction(() => Row.updateMany(['1', '2'].map((code) => [[Row.code, code as never], [Row.grp, 'g'], [Row.note, 'y']]), { keyColumns: [Row.code, Row.grp] }).then(() => {}));
    expect(await left("note = 'y'")).toEqual(['1', '2']);
    expect(of(await Row.findById({ values: [['1', 'g'], ['2', 'g']] }))).toEqual(['1', '2']);
    const links = await Link.find([], { order: 'id' });
    expect(of(await links[0].rows)).toEqual(['1']);
    expect(of(await links[1].pairs)).toEqual(['2']);
  });
});
