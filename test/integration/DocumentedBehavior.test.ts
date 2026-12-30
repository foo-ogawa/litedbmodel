/**
 * Behavior the documentation promises, on SQLite, PostgreSQL (:5433) and MySQL (:3307): query-based
 * models are read-only, a model without a declared key is keyed by an auto-increment `id`, the types of
 * computed values, a `filter` under `updateMany` / composite `findById`, `onConflictIgnore` skipping only
 * a duplicate, the text of a `TIME` column (PostgreSQL, MySQL), SQLite decimals and the idle close of a
 * PostgreSQL connection.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from 'pg';
import { DBModel, model, column, sql } from '../../src';
import { closeAllPools } from '../../src/DBHandler';
import type { PostgresDriver } from '../../src/drivers/postgres';
import { pgConfig, mysqlConfig, sqliteConfig } from '../helpers/setup';
import { request } from '../helpers/requests';

const DIALECTS = [
  { name: 'sqlite', config: sqliteConfig, serial: 'INTEGER PRIMARY KEY', double: 'DOUBLE', toBigint: 'INTEGER' },
  { name: 'postgres', config: pgConfig, serial: 'SERIAL PRIMARY KEY', double: 'DOUBLE PRECISION', toBigint: 'BIGINT' },
  { name: 'mysql', config: mysqlConfig, serial: 'INT AUTO_INCREMENT PRIMARY KEY', double: 'DOUBLE', toBigint: 'SIGNED' },
] as const;

const ITEMS = 'docb_items';
const ENTRIES = 'docb_entries';
const AMOUNTS = 'docb_amounts';
const CODES = 'docb_codes';
const SHIFTS = 'docb_shifts';

const isInteger = (value: unknown): boolean => typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value));

afterAll(async () => {
  await closeAllPools();
});

// @verifies COL-5, QM-1, COL-9, MODEL-3-1, COL-2-1
describe.each(DIALECTS)('documented behavior ($name)', ({ name, config, serial, double, toBigint }) => {
  const Base = DBModel.createDBBase(config);

  // No primary key is declared: the key is `id`.
  @model(ITEMS)
  class ItemModel extends Base {
    @column.bigint() id?: bigint;
    @column.text() label?: string;
  }
  const Item = ItemModel.asModel();

  @model(ENTRIES, { filter: () => [[Entry.deleted, false]] })
  class EntryModel extends Base {
    @column.bigint({ primaryKey: true }) tenant_id?: bigint;
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() title?: string;
    @column.boolean() deleted?: boolean;
  }
  const Entry = EntryModel as typeof EntryModel & import('../../src').ColumnsOf<EntryModel>;

  @model(AMOUNTS)
  class AmountModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.decimal() d?: string;
  }
  const Amount = AmountModel.asModel();

  @model(CODES)
  class CodeModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() code?: string;
    @column.text() label?: string;
  }
  const Code = CodeModel as typeof CodeModel & import('../../src').ColumnsOf<CodeModel>;

  @model(SHIFTS)
  class ShiftModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.text() part?: string;
    @column.text() whole?: string;
  }
  const Shift = ShiftModel as typeof ShiftModel & import('../../src').ColumnsOf<ShiftModel>;

  beforeAll(async () => {
    for (const table of [ITEMS, ENTRIES, AMOUNTS, CODES]) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    await Base.execute(`CREATE TABLE ${ITEMS} (id ${serial}, label VARCHAR(32))`);
    await Base.execute(`CREATE TABLE ${ENTRIES} (tenant_id INTEGER, id INTEGER, title VARCHAR(32), deleted BOOLEAN, PRIMARY KEY (tenant_id, id))`);
    await Base.execute(`CREATE TABLE ${AMOUNTS} (id INTEGER PRIMARY KEY, i INTEGER, b BIGINT, d DECIMAL(30,20), r ${double})`);
    await Base.execute(`CREATE TABLE ${CODES} (id INTEGER PRIMARY KEY, code VARCHAR(32) NOT NULL UNIQUE, label VARCHAR(32) NOT NULL)`);
    await Base.execute(`INSERT INTO ${ENTRIES} VALUES (1, 1, 'kept', FALSE), (1, 2, 'gone', TRUE)`);
    await Base.execute(`INSERT INTO ${AMOUNTS} VALUES (1, 2, 3, 0.1234567890123456789, 1.5), (2, 4, 5, 0.1, 2.5)`);
  });

  afterAll(async () => {
    for (const table of [ITEMS, ENTRIES, AMOUNTS, CODES]) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
  });

  it('keys a model that declares no primary key by its auto-increment id', async () => {
    await Base.transaction(async () => {
      const first = await Item.create([[Item.label, 'a']], { returning: true });
      expect(first?.key.map((column) => column.columnName)).toEqual(['id']);
      expect(first?.values).toEqual([[1n]]);
      const more = await Item.createMany([[[Item.label, 'b']], [[Item.label, 'c']]], { returning: true });
      expect(more?.values).toEqual([[2n], [3n]]);
      expect((await Item.update([[Item.label, 'b']], [[Item.label, 'B']], { returning: true }))?.values).toEqual([[2n]]);
      expect((await Item.delete([[Item.label, 'c']], { returning: true }))?.values).toEqual([[3n]]);
    });
    const found = await Item.findById({ values: [[1n], [2n], [3n]] });
    expect(found.map((row) => row.label).sort()).toEqual(['B', 'a']);
  });

  // @verifies FR-035-04
  it('does not create, update or delete through a query-based model', async () => {
    const Listed = Item.withQuery(sql`SELECT id, label FROM ${Item}`);
    const writes = [
      () => Listed.create([[Item.label, 'x']]),
      () => Listed.createMany([[[Item.label, 'x']]]),
      () => Listed.update([[Item.id, 1n]], [[Item.label, 'x']]),
      () => Listed.updateMany([[[Item.id, 1n], [Item.label, 'x']]], { keyColumns: Item.id }),
      () => Listed.delete([[Item.id, 1n]]),
    ];
    for (const write of writes) {
      await expect(Base.transaction(async () => write())).rejects.toThrow('Query-based models cannot be updated or deleted directly');
    }
  });

  it('gives a computed value the type the database gives it', async () => {
    const { rows } = await Base.execute(
      `SELECT COUNT(*) AS c, SUM(i) AS si, SUM(b) AS sb, SUM(d) AS sd, AVG(d) AS ad, AVG(r) AS ar, CAST(SUM(b) AS ${toBigint}) AS cb FROM ${AMOUNTS}`,
    );
    const row = rows[0];
    expect(isInteger(row.c)).toBe(true);
    expect(isInteger(row.cb)).toBe(true);
    if (name === 'sqlite') {
      expect([isInteger(row.si), isInteger(row.sb)]).toEqual([true, true]);
      expect([typeof row.sd, typeof row.ad, typeof row.ar]).toEqual(['number', 'number', 'number']);
    } else if (name === 'postgres') {
      expect(isInteger(row.si)).toBe(true);
      expect([typeof row.sb, typeof row.sd, typeof row.ad, typeof row.ar]).toEqual(['string', 'string', 'string', 'number']);
    } else {
      expect([typeof row.si, typeof row.sb, typeof row.sd, typeof row.ad]).toEqual(['string', 'string', 'string', 'string']);
      expect(typeof row.ar).toBe('number');
    }
  });

  // @verifies CRUD-5, CRUD-5-1
  it('skips only a duplicate with onConflictIgnore: another violation of a constraint fails the create', async () => {
    const create = (id: bigint, code: string, label: string | null, returning: boolean) =>
      Base.transaction(() =>
        Code.create([[Code.id, id], [Code.code, code], [Code.label, label as string]], { onConflict: Code.code, onConflictIgnore: true, returning } as never),
      );
    await create(1n, 'a', 'kept', false);
    for (const returning of [false, true]) {
      await create(2n, 'a', 'again', returning); // a duplicate of `code` is skipped
      await expect(create(3n, 'b', null, returning)).rejects.toThrow(/null/i);
    }
    const stored = await Base.execute(`SELECT code, label FROM ${CODES}`);
    expect(stored.rows).toEqual([{ code: 'a', label: 'kept' }]);
  });

  it('applies an unqualified filter column to updateMany and to a composite-key findById', async () => {
    const updated = await Base.transaction(() =>
      Entry.updateMany(
        [
          [[Entry.tenant_id, 1n], [Entry.id, 1n], [Entry.title, 'new']],
          [[Entry.tenant_id, 1n], [Entry.id, 2n], [Entry.title, 'new']],
        ],
        { keyColumns: [Entry.tenant_id, Entry.id], returning: true },
      ),
    );
    expect(updated?.values.map((row) => row.map(Number))).toEqual([[1, 1]]);
    const found = await Entry.findById({ values: [[1n, 1n], [1n, 2n]] });
    expect(found.map((row) => row.title)).toEqual(['new']);
    const stored = await Base.execute(`SELECT title FROM ${ENTRIES} ORDER BY id`);
    expect(stored.rows.map((row) => row.title)).toEqual(['new', 'gone']);
  });

  // SQLite has no TIME type.
  if (name !== 'sqlite') {
    // @verifies GEN-12
    it('reads a TIME column as a string in the form of the database', async () => {
      // A TIME of MySQL is a span, which may be negative and pass a day.
      const second = name === 'mysql' ? '-26:00:01' : '23:59:59';
      await Base.execute(`DROP TABLE IF EXISTS ${SHIFTS}`);
      await Base.execute(`CREATE TABLE ${SHIFTS} (id INTEGER PRIMARY KEY, part TIME(2), whole TIME)`);
      try {
        await Base.execute(`INSERT INTO ${SHIFTS} VALUES (1, '08:05:00.25', '${second}')`);
        const found = await Shift.findOne([[Shift.id, 1n]]);
        expect([found?.part, found?.whole]).toEqual(['08:05:00.25', second]);
      } finally {
        await Base.execute(`DROP TABLE IF EXISTS ${SHIFTS}`);
      }
    });
  }

  if (name === 'sqlite') {
    it('rounds a decimal in SQLite, which has no fixed-precision type, before it is read', async () => {
      const raw = await Base.execute(`SELECT d FROM ${AMOUNTS} WHERE id = 1`);
      expect(raw.rows[0].d).toBe(0.12345678901234568);
      const found = await Amount.findOne([[Amount.id, 1n]]);
      expect(found?.d).toBe('0.12345678901234568');
    });
  }
});

// @verifies CONF-11
// @verifies FR-041-07
describe('idle connections (PostgreSQL)', () => {
  it('closes a connection nobody has used for idleTimeoutMillis, 10000 when not given', async () => {
    const admin = new Client({ host: pgConfig.host, port: pgConfig.port, database: pgConfig.database, user: pgConfig.user, password: pgConfig.password });
    await admin.connect();
    const Default = DBModel.createDBBase({ ...pgConfig, max: 1 });
    const Limited = DBModel.createDBBase({ ...pgConfig, max: 1, idleTimeoutMillis: 500 });
    const pidOf = async (Base: typeof DBModel): Promise<number> =>
      Number((await request(() => Base.execute('SELECT pg_backend_pid() AS pid'))).rows[0].pid);
    const isOpen = async (pid: number): Promise<boolean> =>
      (await admin.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid])).rowCount === 1;
    try {
      const [byDefault, limited] = [await pidOf(Default), await pidOf(Limited)];
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(await isOpen(limited)).toBe(false);
      expect(await isOpen(byDefault)).toBe(true);
      const pool = (Default as unknown as { getHandler(): { getDriver(): PostgresDriver } }).getHandler().getDriver().getPool();
      expect(pool.options.idleTimeoutMillis).toBe(10000);
    } finally {
      await admin.end();
    }
  });
});
