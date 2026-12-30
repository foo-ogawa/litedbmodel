/**
 * A list given as the value of one column of one row, where a statement is for several rows: it fails before the statement
 * is sent, and no other row is read or written. A column of an array or JSON type holds lists, and a condition takes one,
 * but not one among its values.
 * Live PostgreSQL (:5433) and MySQL (:3307); tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, dbIn, model, column, parentRef, sql } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

/** A statement is built another way while a middleware is registered. */
const WAYS = [['postgres', false], ['postgres', true], ['mysql', false], ['mysql', true]] as const;
let statements = 0;
const Count = DBModel.createMiddleware({
  execute: async function (next, sql, params) {
    if (!/^\s*(BEGIN|START|SET|SAVEPOINT|RELEASE|COMMIT|ROLLBACK)\b/i.test(sql)) statements++;
    return next(sql, params);
  },
});

describe.skipIf(skipIntegrationTests).each(WAYS)('a list for one value on %s, with a middleware: %s', (kind, middleware) => {
  let remove = (): void => {};
  beforeAll(() => { if (middleware) remove = DBModel.use(Count); });
  afterAll(() => remove());

  const Base = DBModel.createDBBase(kind === 'postgres' ? pgConfig : mysqlConfig);
  const [ITEMS, SEATS] = [`list_items_${process.pid}`, `list_seats_${process.pid}`];

  @model(ITEMS)
  class ItemModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() name?: string;
    @column.bigint() size?: bigint;
    @column.intArray() marks?: number[];
    @column.json<{ n: number }[]>() doc?: { n: number }[];
  }
  const Item = ItemModel.asModel();

  @model(SEATS)
  class SeatModel extends Base {
    @column.bigint({ primaryKey: true }) hall?: bigint;
    @column.bigint({ primaryKey: true }) seat?: bigint;
    @column.text() name?: string;
    @column.text() size?: string;
  }
  const Seat = SeatModel.asModel();

  /** One value the types take for one, as a list from outside of them comes. */
  const list = (...values: number[]): bigint => values as unknown as bigint;
  const rows = async (table: string, columns: string) => (await Base.execute(`SELECT ${columns} FROM ${table} ORDER BY 1, 2`)).rows.map((row) => Object.values(row).map(String).join(' '));
  const ITEM_ROWS = ['1 a 10', '2 b 20', '3 c 30', '4 d 40'];
  const SEAT_ROWS = ['1 1 a', '1 2 b', '2 1 c', '2 2 d'];

  const drop = async () => { for (const table of [ITEMS, SEATS]) await Base.execute(`DROP TABLE IF EXISTS ${table}`); };
  beforeAll(() => Base.transaction(async () => {
    const [text, ints, json] = kind === 'postgres' ? ['TEXT', 'INT[]', 'JSONB'] : ['VARCHAR(50)', 'JSON', 'JSON'];
    await drop();
    await Base.execute(`CREATE TABLE ${ITEMS} (id BIGINT PRIMARY KEY, name ${text}, size BIGINT, marks ${ints}, doc ${json})`);
    await Base.execute(`CREATE TABLE ${SEATS} (hall BIGINT, seat BIGINT, name ${text}, size ${text}, PRIMARY KEY (hall, seat))`);
  }));
  beforeEach(() => Base.transaction(async () => {
    await Base.execute(`DELETE FROM ${ITEMS}`);
    await Base.execute(`DELETE FROM ${SEATS}`);
    await Base.execute(`INSERT INTO ${ITEMS} (id, name, size) VALUES (1, 'a', 10), (2, 'b', 20), (3, 'c', 30), (4, 'd', 40)`);
    await Base.execute(`INSERT INTO ${SEATS} (hall, seat, name) VALUES (1, 1, 'a'), (1, 2, 'b'), (2, 1, 'c'), (2, 2, 'd')`);
  }));
  afterAll(() => Base.transaction(drop));

  it.each<[string, string, () => Promise<unknown>]>([
    ['the key of updateMany', 'id', () => Item.updateMany([[[Item.id, list(1, 2)], [Item.name, 'x']], [[Item.id, list(3, 4)], [Item.name, 'y']]], { keyColumns: Item.id })],
    ['the key of one row of updateMany', 'id', () => Item.updateMany([[[Item.id, list(1, 2)], [Item.name, 'x']]], { keyColumns: Item.id })],
    ['a column of the key of updateMany', 'seat', () => Seat.updateMany([[[Seat.hall, 1n], [Seat.seat, list(1, 2)], [Seat.name, 'x']], [[Seat.hall, 2n], [Seat.seat, list(1, 2)], [Seat.name, 'y']]], { keyColumns: [Seat.hall, Seat.seat] })],
    ['a value of updateMany', 'size', () => Item.updateMany([[[Item.id, 1n], [Item.size, list(5, 6)]], [[Item.id, 2n], [Item.size, list(7, 8)]]], { keyColumns: Item.id })],
    ['the key of createMany', 'id', () => Item.createMany([[[Item.id, list(11, 12)], [Item.name, 'x']], [[Item.id, list(13, 14)], [Item.name, 'y']]])],
    ['the key of createMany, whose rows have other columns', 'id', () => Item.createMany([[[Item.id, list(11, 12)], [Item.name, 'x']], [[Item.id, list(13, 14)], [Item.name, 'y']], [[Item.id, 15n], [Item.size, 1n]]])],
    ['a value of createMany', 'size', () => Item.createMany([[[Item.id, 11n], [Item.size, list(5, 6)]], [[Item.id, 12n], [Item.size, list(7, 8)]]])],
    ['the key of createMany with onConflictUpdate', 'id', () => Item.createMany([[[Item.id, list(1, 2)], [Item.name, 'x']], [[Item.id, list(3, 4)], [Item.name, 'y']]], { onConflict: Item.id, onConflictUpdate: [Item.name] })],
    ['a key of findById', 'id', () => Item.findById({ values: [[list(1, 2)]] })],
    ['a column of a key of findById', 'seat', () => Seat.findById({ values: [[1n, list(1, 2)], [2n, list(1, 2)]] })],
  ])('fails as %s', async (_what, name, call) => {
    statements = 0;
    const failure = await Base.transaction(call, { retryOnError: false }).then(() => undefined, (e: unknown) => e);
    expect(statements, 'no statement is sent').toBe(0);
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as Error).message).toMatch(new RegExp(`^a list is no value of a column .*\\(in '${name}'\\)$`));
    expect(await rows(ITEMS, 'id, name, size')).toEqual(ITEM_ROWS);
    expect(await rows(SEATS, 'hall, seat, name')).toEqual(SEAT_ROWS);
    expect(statements > 0, 'the middleware is registered').toBe(middleware);
  });

  it('is written to a column of an array or JSON type', async () => {
    const values = (...ids: bigint[]) => ids.map((id) => [[Item.id, id], [Item.marks, [Number(id), 7]], [Item.doc, [{ n: Number(id) }, { n: 7 }]]] as const);
    await Base.transaction(() => Item.createMany(values(11n, 12n)));
    await Base.transaction(() => Item.updateMany(values(1n, 2n), { keyColumns: Item.id }));
    const written = await Item.findById({ values: [[1n], [2n], [11n], [12n]] }, { order: Item.id.asc() });
    expect(written.map((row) => [row.marks, row.doc])).toEqual([1, 2, 11, 12].map((id) => [[id, 7], [{ n: id }, { n: 7 }]]));
  });

  it.each([
    ['alone', () => [[Item.id, [list(1, 2)]]]],
    ['beside a value', () => [[Item.id, [3n, list(1, 2)]]]],
    ['of the ? of a text', () => [[sql`${Item.id} IN (?)`, [list(1, 2)]]]],
    ['of a text', () => [sql`${Item.id} IN (${[list(1, 2)]})`]],
    ['of a text, beside a value', () => [sql`${Item.id} IN (${[3n, list(1, 2)]})`]],
    ['of or()', () => [Item.or([[Item.id, [list(1, 2)]]], [[Item.id, 4n]])]],
    ['of a subquery', () => [Item.inSubquery([[Item.id, Seat.hall]], [[Seat.seat, [list(1, 2)]]])]],
  ] as [string, () => unknown][])('fails among the values of a condition: %s', async (_what, conditions) => {
    await expect((async () => Item.find(conditions() as never))()).rejects.toThrow(/^a list is no value of a column .*\(in '/);
    await expect(Base.transaction(() => Item.update(conditions() as never, [[Item.name, 'x']]), { retryOnError: false })).rejects.toThrow();
    await expect(Base.transaction(() => Item.delete(conditions() as never), { retryOnError: false })).rejects.toThrow();
    expect(await rows(ITEMS, 'id, name, size')).toEqual(ITEM_ROWS);
  });

  it('is one value of the condition of an array column on PostgreSQL, and of none elsewhere', async () => {
    await Base.transaction(() => Item.createMany([[[Item.id, 11n], [Item.marks, [1, 7]]], [[Item.id, 12n], [Item.marks, [2, 7]]], [[Item.id, 13n], [Item.marks, [3, 7]]]]));
    const found = async (condition: unknown) => (await Item.find([condition] as never, { order: Item.id.asc() })).map((row) => Number(row.id));
    if (kind === 'postgres') expect([await found([Item.marks, [[1, 7], [3, 7]]]), await found([sql`${Item.marks} = ?`, [[2, 7]]])]).toEqual([[11, 13], [12]]);
    else await expect(found([Item.marks, [[1, 7], [3, 7]]])).rejects.toThrow("on mysql (in 'marks')");
    for (const one of [[Item.marks, [1, 7]], [sql`${Item.marks} = ?`, [1, 7]]]) await expect(found(one)).rejects.toThrow("(in 'marks')");
  });

  it('is of the type of the column of the subquery, where the model outside has one of the same name', async () => {
    // `size` is a number of the items, and a text of the seats.
    await Base.execute(`UPDATE ${SEATS} SET size = CASE seat WHEN 1 THEN 'paid' ELSE '7' END`);
    const halls = async (condition: ReturnType<typeof Item.exists> | ReturnType<typeof Item.inSubquery>) => (await Item.find([condition], { order: 'id' })).map((item) => item.id);
    const at = (sizes: string[]) => [[Seat.hall, 1n], [Seat.size, sizes]] as const;
    expect(await halls(Item.inSubquery([[Item.id, Seat.seat]], [...at(['paid', 'shipped'])]))).toEqual([1n]);
    expect(await halls(Item.notInSubquery([[Item.id, Seat.seat]], [...at(['paid', 'shipped'])]))).toEqual([2n, 3n, 4n]);
    expect(await halls(Item.inSubquery([[Item.id, Seat.seat]], [...at(['007', '08'])]))).toEqual([]);
    expect(await halls(Item.exists([[Seat.seat, parentRef(Item.id)], ...at(['paid', 'shipped'])]))).toEqual([1n]);
  });

  it('is of the types its values have for a column of a joined table, written with its table', async () => {
    await Base.execute(`UPDATE ${SEATS} SET size = CASE seat WHEN 1 THEN 'paid' ELSE '7' END`);
    const join = `INNER JOIN ${SEATS} ON ${SEATS}.hall = 1 AND ${SEATS}.seat = ${ITEMS}.id`;
    const joined = async (sizes: string[]) => (await Item.find([[`${SEATS}.size`, sizes]], { select: `${ITEMS}.id`, join, order: `${ITEMS}.id` })).map((item) => item.id);
    expect(await joined(['paid', 'shipped'])).toEqual([1n]);
    expect(await joined(['007', '08'])).toEqual([]);
  });

  it('is refused among the values of dbIn() in a subquery', async () => {
    statements = 0;
    await expect((async () => Item.find([Item.inSubquery([[Item.id, Seat.hall]], [[Seat.seat, dbIn([1n, list(1, 2)])]])]))()).rejects.toThrow("a list is no value of a column declared @column.bigint()");
    expect(statements).toBe(0);
  });

  it('is each of its values in a condition', async () => {
    for (const condition of [[Item.id, [1n, 2n]], [sql`${Item.id} IN (?)`, [1n, 2n]], sql`${Item.id} IN (${[1n, 2n]})`]) {
      expect((await Item.find([condition] as never, { order: Item.id.asc() })).map((row) => row.name)).toEqual(['a', 'b']);
    }
    await Base.transaction(() => Item.update([[Item.id, [3n, 4n]]], [[Item.name, 'x']]));
    expect(await rows(ITEMS, 'id, name, size')).toEqual(['1 a 10', '2 b 20', '3 x 30', '4 x 40']);
  });
});

describe.skipIf(skipIntegrationTests).each([false, true])('a list for a JSON column whose model declares no type, on postgres, with a middleware: %s', (middleware) => {
  let remove = (): void => {};
  beforeAll(() => { if (middleware) remove = DBModel.use(Count); });
  afterAll(() => remove());

  const Base = DBModel.createDBBase(pgConfig);
  const NOTES = `list_notes_${process.pid}`;

  @model(NOTES)
  class NoteModel extends Base {
    @column.float({ primaryKey: true }) id?: number;
    @column.passthrough() body?: unknown;
  }
  const Note = NoteModel.asModel();

  beforeAll(() => Base.transaction(async () => {
    await Base.execute(`DROP TABLE IF EXISTS ${NOTES}`);
    await Base.execute(`CREATE TABLE ${NOTES} (id SERIAL PRIMARY KEY, body JSONB)`);
  }));
  afterAll(() => Base.transaction(async () => { await Base.execute(`DROP TABLE IF EXISTS ${NOTES}`); }));

  it('is no value of it: it is written by its text, or by a column declared json()', async () => {
    statements = 0;
    await expect(Base.transaction(() => Note.createMany([[[Note.body, [{ n: 1 }, { n: 2 }]]], [[Note.body, [{ n: 3 }]]]]), { retryOnError: false })).rejects.toThrow(/^a list is no value of a column declared @column\.passthrough\(\).*\(in 'body'\)$/);
    expect(statements).toBe(0);
    await Base.transaction(() => Note.createMany([[[Note.body, '[{"n": 1}]']], [[Note.body, '[]']]]));
    expect((await Base.execute(`SELECT body::text AS body FROM ${NOTES} ORDER BY id`)).rows.map((row) => row.body)).toEqual(['[{"n": 1}]', '[]']);
  });
});
