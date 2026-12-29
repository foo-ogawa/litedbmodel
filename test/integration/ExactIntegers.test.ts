/**
 * Integers that a JS number does not hold, in keys: a row that was read is updated, deleted and related by its own
 * key, not by the one next to it. Live PostgreSQL (:5433) and MySQL (:3307), and SQLite.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, belongsTo, column, hasMany, model, sql } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests, sqliteConfig } from '../helpers/setup';

const LOW = 9007199254740992n;
const HIGH = LOW + 1n;

const databases = [
  { name: 'SQLite', config: sqliteConfig, integer: 'INTEGER', serial: 'INTEGER PRIMARY KEY AUTOINCREMENT', skip: false },
  { name: 'MySQL', config: mysqlConfig, integer: 'BIGINT', serial: 'BIGINT AUTO_INCREMENT PRIMARY KEY', skip: skipIntegrationTests },
  { name: 'PostgreSQL', config: pgConfig, integer: 'BIGINT', serial: 'BIGSERIAL PRIMARY KEY', skip: skipIntegrationTests },
];

/** A key declared `bigint`, and one whose type is not declared, which is read as its text. */
const declarations = [
  { declared: '@column.bigint()', key: column.bigint, read: (v: bigint): unknown => v },
  { declared: '@column()', key: column, read: (v: bigint): unknown => String(v) },
];

for (const { name, config, integer, serial, skip } of databases) {
  describe.skipIf(skip).each(declarations)(`${name}: keys over 2^53 declared $declared`, ({ key, read }) => {
    const Base = DBModel.createDBBase(config);
    const suffix = `${process.pid}_${key === column ? 'plain' : 'bigint'}`;
    const [OWNERS, ITEMS, COUNTED] = [`exact_owners_${suffix}`, `exact_items_${suffix}`, `exact_counted_${suffix}`];

    @model(ITEMS)
    class ItemModel extends Base {
      @key({ primaryKey: true }) id?: any;
      @key() owner_id?: any;
      @column() name?: string;
      @belongsTo(() => [Item.owner_id, Owner.id]) declare owner: Promise<OwnerModel | null>;
    }
    const Item = ItemModel.asModel();

    @model(OWNERS)
    class OwnerModel extends Base {
      @key({ primaryKey: true }) id?: any;
      @column() name?: string;
      @hasMany(() => [Owner.id, Item.owner_id]) declare items: Promise<ItemModel[]>;
    }
    const Owner = OwnerModel.asModel();

    @model(COUNTED)
    class CountedModel extends Base {
      @key({ primaryKey: true }) id?: any;
      @column() name?: string;
    }
    const Counted = CountedModel.asModel();

    const drop = () => Base.transaction(async () => {
      for (const table of [OWNERS, ITEMS, COUNTED]) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    });
    const names = async () => (await Owner.find([], { order: Owner.id.asc() })).map((o) => o.name);

    beforeAll(async () => {
      await drop();
      await Base.transaction(async () => {
        await Base.execute(`CREATE TABLE ${OWNERS} (id ${integer} PRIMARY KEY, name VARCHAR(20))`);
        await Base.execute(`CREATE TABLE ${ITEMS} (id ${integer} PRIMARY KEY, owner_id ${integer}, name VARCHAR(20))`);
        await Base.execute(`CREATE TABLE ${COUNTED} (id ${serial}, name VARCHAR(20))`);
      });
    });
    afterAll(drop);
    beforeEach(() => Base.transaction(async () => {
      for (const table of [OWNERS, ITEMS]) await Base.execute(`DELETE FROM ${table}`);
      await Base.execute(`INSERT INTO ${OWNERS} (id, name) VALUES (${LOW}, 'low'), (${HIGH}, 'high'), (7, 'seven')`);
      await Base.execute(`INSERT INTO ${ITEMS} (id, owner_id, name) VALUES (1, ${LOW}, 'of low'), (2, ${HIGH}, 'of high'), (${HIGH}, 7, 'of seven')`);
    }));

    it('reads the key as it is', async () => {
      expect((await Owner.find([], { order: Owner.id.asc() })).map((o) => o.id)).toEqual([
        name !== 'PostgreSQL' && key === column ? 7 : read(7n), read(LOW), read(HIGH),
      ]);
    });

    it('updates, and deletes, the row that was read', async () => {
      const high = (await Owner.findOne([[Owner.name, 'high']]))!;
      await Owner.transaction(() => Owner.update([[Owner.id, high.id]], [[Owner.name, 'changed']]));
      expect(await names()).toEqual(['seven', 'low', 'changed']);
      await Owner.transaction(() => Owner.delete([[Owner.id, high.id]]));
      expect(await names()).toEqual(['seven', 'low']);
    });

    it('updates, and deletes, the row that a condition names, and returns its key', async () => {
      const written = await Owner.transaction(() => Owner.update([[Owner.name, 'high']], [[Owner.name, 'changed']], { returning: true }));
      expect(written!.values.map((v) => v.map(String))).toEqual([[String(HIGH)]]);
      expect(await names()).toEqual(['seven', 'low', 'changed']);
      const deleted = await Owner.transaction(() => Owner.delete([[Owner.name, 'changed']], { returning: true }));
      expect(deleted!.values.map((v) => v.map(String))).toEqual([[String(HIGH)]]);
      expect(await names()).toEqual(['seven', 'low']);
    });

    // PostgreSQL refuses the text of a number for a `bigint` there.
    const typed = it.skipIf(name === 'PostgreSQL' && key === column);

    typed('updates the rows that were read in one statement, and finds them by their keys', async () => {
      const read = await Owner.find([[Owner.name, ['low', 'high']]], { order: Owner.id.asc() });
      await Owner.transaction(() => Owner.updateMany(read.map((o) => [[Owner.id, o.id], [Owner.name, `new ${o.name}`]]), { keyColumns: Owner.id }));
      expect(await names()).toEqual(['seven', 'new low', 'new high']);
      const [found] = await Owner.findById({ values: [[read[1].id]] });
      expect(found.name).toBe('new high');
    });

    typed('relates the rows that were read', async () => {
      const owners = await Owner.find([], { order: Owner.id.asc() });
      expect(await Promise.all(owners.map(async (o) => (await o.items).map((i) => i.name)))).toEqual([['of seven'], ['of low'], ['of high']]);
      const items = await Item.find([], { order: Item.id.asc() });
      expect(await Promise.all(items.map(async (i) => (await i.owner)?.name))).toEqual(['low', 'high', 'seven']);
    });

    it('returns the row that was written, of a key the database counts', async () => {
      await Base.transaction(async () => {
        await Base.execute(`DELETE FROM ${COUNTED}`);
        await Base.execute(`INSERT INTO ${COUNTED} (id, name) VALUES (${HIGH}, 'first')`);
        if (name === 'PostgreSQL') await Base.execute(`SELECT setval(pg_get_serial_sequence('${COUNTED}', 'id'), ${HIGH})`);
      });
      const second = (await Counted.transaction(() => Counted.create([[Counted.name, 'second']], { returning: true })))!;
      expect(second.values.map((v) => v.map(String))).toEqual([[String(HIGH + 1n)]]);
      await Counted.transaction(() => Counted.create([[Counted.name, 'third']]));
      const both = (await Counted.transaction(() => Counted.createMany([[[Counted.name, 'fourth']], [[Counted.name, 'fifth']]], { returning: true })))!;
      expect(both.values.map((v) => v.map(String))).toEqual([[String(HIGH + 3n)], [String(HIGH + 4n)]]);
    });

    it('returns the row that an upsert wrote', async () => {
      const upsert = (id: bigint, label: string) => Owner.transaction(() => Owner.create([[Owner.id, read(id)], [Owner.name, label]], { onConflict: Owner.id, onConflictUpdate: [Owner.name], returning: true }));
      expect((await upsert(HIGH, 'updated'))!.values.map((v) => v.map(String))).toEqual([[String(HIGH)]]);
      expect((await upsert(HIGH + 1n, 'inserted'))!.values.map((v) => v.map(String))).toEqual([[String(HIGH + 1n)]]);
      expect(await names()).toEqual(['seven', 'low', 'updated', 'inserted']);
    });

    typed('returns the rows that updateMany wrote', async () => {
      const written = await Owner.transaction(() => Owner.updateMany([[[Owner.id, read(HIGH)], [Owner.name, 'one']]], { keyColumns: Owner.id, returning: true }));
      expect(written!.values.map((v) => v.map(String))).toEqual([[String(HIGH)]]);
      expect(await names()).toEqual(['seven', 'low', 'one']);
    });
  });
}

/**
 * The keys of a column whose type is not declared, as they are read: a number, and the text of an integer past 2^53.
 * Without an index, MySQL compares a list of both with a column of integers as DOUBLEs.
 */
for (const { name, config, integer, skip } of databases.filter((d) => d.name !== 'PostgreSQL')) {
  describe.skipIf(skip).each([integer, 'VARCHAR(30)'])(`${name}: small and large keys together, in a column %s without an index`, (type) => {
    const Base = DBModel.createDBBase(config);
    const TABLE = `exact_mixed_${process.pid}_${type.replace(/\W/g, '')}`;
    @model(TABLE)
    class MixedModel extends Base {
      @column({ primaryKey: true }) id?: any;
      @column() name?: string;
    }
    const Mixed = MixedModel.asModel();
    const keys = [7, String(LOW), String(HIGH), String(HIGH + 1n)];
    const names = ['small', 'low', 'middle', 'high'];
    /** All the rows but `middle`, as they are read. */
    const read = async () => (await Mixed.find([[`${Mixed.name} <> ?`, 'middle']])).map((m) => m.id);
    const changed = async () => (await Mixed.find([[Mixed.name, 'changed']])).length;
    const middle = () => Mixed.count([[Mixed.name, 'middle']]);

    const drop = () => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${TABLE}`));
    beforeEach(async () => {
      await drop();
      await Base.transaction(async () => {
        await Base.execute(`CREATE TABLE ${TABLE} (id ${type}, name VARCHAR(20))`);
        for (const [i, key] of keys.entries()) await Base.execute(`INSERT INTO ${TABLE} (id, name) VALUES ('${key}', '${names[i]}')`);
      });
    });
    afterAll(drop);

    it.each<[string, (ids: any[]) => Promise<unknown>]>([
      ['update by a list', (ids) => Mixed.update([[Mixed.id, ids]], [[Mixed.name, 'changed']])],
      ['update by IN (?)', (ids) => Mixed.update([[`${Mixed.id} IN (?)`, ids]], [[Mixed.name, 'changed']])],
      ['update by IN (?, ?, ?)', (ids) => Mixed.update([[`${Mixed.id} IN (?, ?, ?)`, ids]], [[Mixed.name, 'changed']])],
      ['update by an sql condition', (ids) => Mixed.update([sql`${Mixed.id} IN (${ids})`], [[Mixed.name, 'changed']])],
      ['update of other columns, with returning', () => Mixed.update([[Mixed.name, ['small', 'low', 'high']]], [[Mixed.name, 'changed']], { returning: true })],
    ])('%s writes the rows it names', async (_form, write) => {
      const ids = await read();
      await Base.transaction(() => write(ids));
      expect([await changed(), await middle()]).toEqual([3, 1]);
    });

    it('delete with returning, and findById, take the rows they name', async () => {
      const ids = await read();
      expect((await Mixed.findById({ values: ids.map((id) => [id]) })).map((m) => m.name).sort()).toEqual(['high', 'low', 'small']);
      const deleted = await Base.transaction(() => Mixed.delete([[Mixed.name, ['small', 'low', 'high']]], { returning: true }));
      expect(deleted!.values).toHaveLength(3);
      expect((await Mixed.find([])).map((m) => m.name)).toEqual(['middle']);
    });
  });
}

describe.skipIf(skipIntegrationTests)('MySQL: the text of an integer past 2^53 for a key of another type of numbers', () => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const TABLE = `exact_decimal_${process.pid}`;
  @model(TABLE)
  class DecimalModel extends Base {
    @column({ primaryKey: true }) id?: any;
    @column({ primaryKey: true }) part?: number;
    @column() name?: string;
  }
  const Decimal = DecimalModel.asModel();
  const drop = () => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${TABLE}`));
  afterAll(drop);

  it.each(['DECIMAL(20,2)', 'BIGINT(20) UNSIGNED ZEROFILL'])('names the row of a key %s', async (type) => {
    await drop();
    await Base.transaction(async () => {
      await Base.execute(`CREATE TABLE ${TABLE} (id ${type}, part INT, name VARCHAR(20))`);
      await Base.execute(`INSERT INTO ${TABLE} VALUES (7, 1, 'small'), (${HIGH}, 1, 'high')`);
    });
    const key = String(HIGH);
    expect((await Decimal.findById({ values: [[key, 1]] })).map((d) => d.name)).toEqual(['high']);
    await Base.transaction(() => Decimal.updateMany([[[Decimal.id, key], [Decimal.name, 'changed']]], { keyColumns: Decimal.id }));
    expect((await Decimal.find([], { order: Decimal.id.asc() })).map((d) => d.name)).toEqual(['small', 'changed']);
  });

  it.each([
    ['texts with more digits than a number type has', [String(HIGH), '1'.repeat(70)], 2],
    ['a text of digits beside one that is no number', [String(HIGH), 'ORD-1'], 1],
  ])('names the rows of %s', async (_name, keys, count) => {
    await drop();
    await Base.transaction(async () => {
      await Base.execute(`CREATE TABLE ${TABLE} (id VARCHAR(80), part INT, name VARCHAR(20))`);
      for (const key of keys) await Base.execute(`INSERT INTO ${TABLE} VALUES ('${key}', 1, 'old')`);
    });
    await Base.transaction(() => Decimal.updateMany(keys.slice(0, count).map((key) => [[Decimal.id, key], [Decimal.name, 'changed']]), { keyColumns: Decimal.id }));
    expect((await Decimal.find([[Decimal.name, 'changed']])).map((d) => d.id).sort()).toEqual(keys.slice(0, count).sort());
  });
});

describe.skipIf(skipIntegrationTests)('MySQL: small and large keys declared @column.bigint(), in a column without an index', () => {
  const Base = DBModel.createDBBase(mysqlConfig);
  const TABLE = `exact_declared_${process.pid}`;
  @model(TABLE)
  class DeclaredModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column({ primaryKey: true }) part?: number;
    @column() name?: string;
  }
  const Declared = DeclaredModel.asModel();
  const drop = () => Base.transaction(() => Base.execute(`DROP TABLE IF EXISTS ${TABLE}`));
  beforeAll(async () => {
    await drop();
    await Base.transaction(async () => {
      await Base.execute(`CREATE TABLE ${TABLE} (id BIGINT, part INT, name VARCHAR(20))`);
      await Base.execute(`INSERT INTO ${TABLE} VALUES (7, 1, 'small'), (${LOW}, 1, 'low'), (${HIGH}, 1, 'middle'), (${HIGH + 1n}, 1, 'high')`);
    });
  });
  afterAll(drop);

  it('findById of a composite key, and updateMany, take the rows they name', async () => {
    const read = await Declared.find([[`${Declared.name} <> ?`, 'middle']]);
    expect((await Declared.findById({ values: read.map((d) => [d.id, d.part]) })).map((d) => d.name).sort()).toEqual(['high', 'low', 'small']);
    await Base.transaction(() => Declared.updateMany(read.map((d) => [[Declared.id, d.id], [Declared.name, 'changed']]), { keyColumns: Declared.id }));
    expect((await Declared.find([], { order: Declared.id.asc() })).map((d) => d.name)).toEqual(['changed', 'changed', 'middle', 'changed']);
  });
});
