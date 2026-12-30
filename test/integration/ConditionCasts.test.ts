/**
 * A condition or a value to write whose column or value has a type cast is written in the way of the database wherever it stands:
 * in the read that locks the rows of a write (MySQL has no RETURNING), in a subquery, and in the rows of a write.
 * PostgreSQL alone takes `?::bigint`. Tables are suffixed with the process id.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { DBModel, model, column, dbCast, dbUuid } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const BY_ID = `cc_by_id_${process.pid}`;
const BY_UUID = `cc_by_uuid_${process.pid}`;

const databases = [
  ['mysql', mysqlConfig, 'CHAR(36)'],
  ['postgres', pgConfig, 'UUID'],
  ['sqlite', { driver: 'sqlite', database: ':memory:' }, 'TEXT'],
] as const;

for (const [name, config, uuid] of databases) {
  describe.skipIf(skipIntegrationTests)(`conditions with a type cast on ${name}`, () => {
    const Base = DBModel.createDBBase(config);

    @model(BY_ID)
    class ByIdModel extends Base {
      @column.bigint({ primaryKey: true }) id?: bigint;
      @column() name?: string;
    }
    const ById = ByIdModel.asModel();

    @model(BY_UUID)
    class ByUuidModel extends Base {
      @column.uuid({ primaryKey: true }) id?: string;
      @column.bigint() owner?: bigint;
      @column() name?: string;
    }
    const ByUuid = ByUuidModel.asModel();

    const drop = () => Base.transaction(async () => {
      for (const table of [BY_ID, BY_UUID]) await Base.execute(`DROP TABLE IF EXISTS ${table}`);
    });

    beforeEach(async () => {
      await drop();
      await Base.transaction(async () => {
        await Base.execute(`CREATE TABLE ${BY_ID} (id BIGINT PRIMARY KEY, name VARCHAR(20) NOT NULL)`);
        await Base.execute(`CREATE TABLE ${BY_UUID} (id ${uuid} PRIMARY KEY, owner BIGINT NOT NULL, name VARCHAR(20) NOT NULL)`);
        await Base.execute(`INSERT INTO ${BY_ID} VALUES (1, 'a'), (2, 'b')`);
        await Base.execute(`INSERT INTO ${BY_UUID} VALUES ('${A}', 1, 'a'), ('${B}', 2, 'b')`);
      });
    });

    afterAll(drop);

    const names = async (table: string) =>
      (await Base.execute(`SELECT name FROM ${table} ORDER BY name`)).rows.map((row) => (row as { name: string }).name);

    it.each([true, false])('update by a bigint primary key (returning: %s)', async (returning) => {
      const result = await Base.transaction(() => ById.update([[ById.id, 1n]], [[ById.name, 'x']], { returning }));
      expect(result?.values.map(([id]) => BigInt(id as bigint)) ?? null).toEqual(returning ? [1n] : null);
      expect(await names(BY_ID)).toEqual(['b', 'x']);
    });

    it.each([true, false])('update by a UUID primary key (returning: %s)', async (returning) => {
      const result = await Base.transaction(() => ByUuid.update([[ByUuid.id, A]], [[ByUuid.name, 'x']], { returning }));
      expect(result?.values ?? null).toEqual(returning ? [[A]] : null);
      expect(await names(BY_UUID)).toEqual(['b', 'x']);
    });

    it.each([true, false])('delete by a list of bigint and of UUID primary keys (returning: %s)', async (returning) => {
      const ids = await Base.transaction(() => ById.delete([[ById.id, [1n, 3n]]], { returning }));
      expect(ids?.values.map(([id]) => BigInt(id as bigint)) ?? null).toEqual(returning ? [1n] : null);
      const uuids = await Base.transaction(() => ByUuid.delete([[ByUuid.id, [A]]], { returning }));
      expect(uuids?.values ?? null).toEqual(returning ? [[A]] : null);
      expect([await names(BY_ID), await names(BY_UUID)]).toEqual([['b'], ['b']]);
    });

    it('inSubquery, notInSubquery, exists and notExists take values with a cast', async () => {
      const read = async (condition: unknown) => (await ById.find([condition] as never, { order: 'id' })).map((row) => row.name);
      const pair = [ById.id, ByUuid.owner] as never;
      expect(await read(ById.inSubquery(pair, [[ByUuid.id, A]]))).toEqual(['a']);
      expect(await read(ById.inSubquery(pair, [[ByUuid.id, [A, B]]]))).toEqual(['a', 'b']);
      expect(await read(ById.inSubquery(pair, [[ByUuid.owner, 2n]]))).toEqual(['b']);
      expect(await read(ById.inSubquery(pair, [[ByUuid.id, [dbUuid(A)]]]))).toEqual(['a']);
      expect(await read(ById.notInSubquery(pair, [[ByUuid.id, dbUuid(A)]]))).toEqual(['b']);
      expect(await read(ById.exists([[ByUuid.owner, dbCast('2', 'bigint')]]))).toEqual(['a', 'b']);
      expect(await read(ById.notExists([[ByUuid.owner, 2n]]))).toEqual([]);
    });

    it('create, createMany and updateMany write values with a cast', async () => {
      const C = '33333333-3333-4333-8333-333333333333';
      await Base.transaction(async () => {
        await ByUuid.create([[ByUuid.id, dbUuid(C)], [ByUuid.owner, dbCast('3', 'bigint')], [ByUuid.name, 'c']] as never);
        await ById.createMany([[[ById.id, dbCast('3', 'bigint')], [ById.name, 'c']], [[ById.id, 4n], [ById.name, 'd']]] as never);
      });
      expect((await ByUuid.find([[ByUuid.id, C]])).map((row) => [String(row.owner), row.name])).toEqual([['3', 'c']]);
      expect(await names(BY_ID)).toEqual(['a', 'b', 'c', 'd']);
      // PostgreSQL takes the values of a column as one array, with no SQL value among them.
      const change = Base.transaction(() => ByUuid.updateMany([[[ByUuid.id, A], [ByUuid.owner, dbCast('9', 'bigint')]], [[ByUuid.id, B], [ByUuid.owner, 8n]]] as never, { keyColumns: ByUuid.id }));
      if (name === 'postgres') return expect(change).rejects.toThrow('is not taken here');
      await change;
      expect((await ByUuid.find([], { order: 'owner' })).map((row) => String(row.owner))).toEqual(['3', '8', '9']);
    });
  });
}
