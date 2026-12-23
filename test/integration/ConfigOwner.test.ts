/**
 * What a database config owns: the handler, the pools, the open transactions, the `withWriter()` scopes. `DBModel` has
 * one, and so has every `createDBBase()` base and every class `setConfig()` was called on.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import type { Pool } from 'pg';
import {
  DBModel, Middleware, WriteInReadOnlyContextError, WriteOutsideTransactionError, closeAllPools, getDBHandler, type DBConfig, type DBHandler,
} from '../../src';
import { postgresPlaces, rowsOf, sqlitePlaces, type Place, type Places } from '../helpers/places';

/** PostgreSQL has two ways to run a statement of `DBModel`; a registered middleware selects the handler's. */
const ROUTES = [
  ['sqlite', sqlitePlaces, false],
  ['postgres', postgresPlaces, false],
  ['postgres with a middleware', postgresPlaces, true],
] as const;

class Passing extends Middleware {}

afterEach(() => DBModel.clearMiddlewares());

describe.each(ROUTES)('%s', (_, create, middleware) => {
  let places: Places;
  let a: Place, b: Place, c: Place;

  beforeAll(async () => {
    places = await create(3);
    [a, b, c] = places.all;
  });
  beforeEach(async () => {
    await places.reset();
    if (middleware) DBModel.use(Passing);
  });
  afterEach(() => closeAllPools());
  afterAll(() => places.drop());

  const own = (place: Place): typeof DBModel => {
    class OwnBase extends DBModel {}
    OwnBase.setConfig(place.config);
    return OwnBase;
  };
  /** A base with a config of its own, made in each of the two ways. */
  const WAYS: readonly (readonly [string, (place: Place) => typeof DBModel])[] = [
    ['createDBBase()', (place) => DBModel.createDBBase(place.config)],
    ['setConfig() on a class', own],
  ];

  describe.each(WAYS)('%s', (_way, make) => {
    it('setConfig() again changes the database of that base, and of no other', async () => {
      for (const baseFirst of [true, false]) {
        await places.reset();
        let Base: typeof DBModel;
        if (baseFirst) {
          Base = make(b);
          DBModel.setConfig(a.config);
        } else {
          DBModel.setConfig(a.config);
          Base = make(b);
        }
        const [Rows, BaseRows] = [rowsOf(DBModel), rowsOf(Base)];
        await DBModel.transaction(() => Rows.add('root'));
        await Base.transaction(() => BaseRows.add('base'));
        expect([await a.stored(), await b.stored()]).toEqual([['root'], ['base']]);

        Base.setConfig(c.config);
        await DBModel.transaction(() => Rows.add('root again'));
        await Base.transaction(() => BaseRows.add('base again'));
        expect([await a.stored(), await b.stored(), await c.stored()]).toEqual([['root', 'root again'], ['base'], ['base again']]);
        expect([await Rows.names(), await BaseRows.names()]).toEqual([['root', 'root again'], ['base again']]);

        DBModel.setConfig(b.config);
        expect([await Rows.names(), await BaseRows.names()]).toEqual([['base'], ['base again']]);
        await DBModel.transaction(() => Rows.add('root moved'));
        expect([await a.stored(), await b.stored(), await c.stored()]).toEqual([['root', 'root again'], ['base', 'root moved'], ['base again']]);
        await closeAllPools();
      }
    });

    it("a write needs its own config's transaction; another's does not hold it", async () => {
      DBModel.setConfig(a.config);
      const Base = make(b);
      const [Rows, BaseRows] = [rowsOf(DBModel), rowsOf(Base)];
      for (const [Outer, Inner] of [[DBModel, BaseRows], [Base, Rows]] as const) {
        for (const write of [() => Inner.add('x'), () => Inner.rename('x', 'y'), () => Inner.remove('x')]) {
          await expect(Outer.transaction(async () => write())).rejects.toBeInstanceOf(WriteOutsideTransactionError);
        }
      }
      expect([await a.stored(), await b.stored()]).toEqual([[], []]);
    });

    it('a transaction inside another config’s is one of its own', async () => {
      DBModel.setConfig(a.config);
      const Base = make(b);
      const [Rows, BaseRows] = [rowsOf(DBModel), rowsOf(Base)];
      await expect(DBModel.transaction(async () => {
        await Rows.add('undone');
        expect([DBModel.inTransaction(), Base.inTransaction()]).toEqual([true, false]);
        expect(Base.getCurrentConnection()).toBeNull();
        await Base.transaction(async () => {
          expect([DBModel.inTransaction(), Base.inTransaction()]).toEqual([true, true]);
          await BaseRows.add('kept');
          await Rows.add('undone too'); // on DBModel's transaction
        });
        expect([await Rows.names(), await BaseRows.names()]).toEqual([['undone', 'undone too'], ['kept']]);
        throw new Error('undo');
      })).rejects.toThrow('undo');
      expect([await a.stored(), await b.stored()]).toEqual([[], ['kept']]);
    });

    it('withWriter() refuses the writes of its own config', async () => {
      DBModel.setConfig(a.config);
      const Base = make(b);
      const [Rows, BaseRows] = [rowsOf(DBModel), rowsOf(Base)];
      await expect(DBModel.withWriter(() => DBModel.transaction(() => Rows.add('x')))).rejects.toBeInstanceOf(WriteInReadOnlyContextError);
      await expect(Base.withWriter(() => Base.transaction(() => BaseRows.add('x')))).rejects.toBeInstanceOf(WriteInReadOnlyContextError);
      expect([await a.stored(), await b.stored()]).toEqual([[], []]);
      // Inside a transaction of the same config it changes nothing.
      await Base.transaction(() => Base.withWriter(() => BaseRows.add('kept')));
      expect(await b.stored()).toEqual(['kept']);
    });

    it('withWriter() leaves the writes of the other configs alone', async () => {
      DBModel.setConfig(a.config);
      const Base = make(b);
      const [Rows, BaseRows] = [rowsOf(DBModel), rowsOf(Base)];
      await DBModel.withWriter(() => Base.transaction(() => BaseRows.add('base')));
      await Base.withWriter(() => DBModel.transaction(() => Rows.add('main')));
      expect([await a.stored(), await b.stored()]).toEqual([['main'], ['base']]);
    });

    it('a transaction open while setConfig() is called again stays open, and is seen', async () => {
      const Base = make(b);
      const BaseRows = rowsOf(Base);
      await expect(Base.transaction(async () => {
        await BaseRows.add('undone');
        Base.setConfig(b.config);
        expect(Base.inTransaction()).toBe(true);
        throw new Error('undo');
      })).rejects.toThrow('undo');
      expect(await b.stored()).toEqual([]);
    });

    it('its handler is what this.getHandler() gives in a class below it', async () => {
      const handlerOf = (Base: typeof DBModel): DBHandler => {
        class Below extends Base {
          static handler(): DBHandler {
            return this.getHandler();
          }
        }
        return Below.handler();
      };
      for (const baseFirst of [true, false]) {
        let Base: typeof DBModel | undefined;
        if (baseFirst) Base = make(b);
        DBModel.setConfig(a.config);
        Base ??= make(b);
        for (let i = 0; i < 2; i++) {
          const handler = handlerOf(Base);
          expect(handlerOf(Base)).toBe(handler); // not a new one per call
          expect(handler).not.toBe(getDBHandler());
          expect(handlerOf(DBModel)).toBe(getDBHandler());
          await handler.executeWrite("INSERT INTO place_rows (name) VALUES ('base')");
          await getDBHandler().executeWrite("INSERT INTO place_rows (name) VALUES ('root')");
          DBModel.setConfig(a.config);
          expect(handlerOf(Base)).toBe(handler);
          Base.setConfig(b.config);
          expect(handlerOf(Base)).not.toBe(handler);
        }
        expect([await a.stored(), await b.stored()]).toEqual([['root', 'root'], ['base', 'base']]);
        await places.reset();
        await closeAllPools();
      }
    });
  });
});

describe('the pools of a handler (postgres)', () => {
  let places: Places;
  let writer: Place, reader: Place, baseWriter: Place, baseReader: Place;

  beforeAll(async () => {
    places = await postgresPlaces(4);
    [writer, reader, baseWriter, baseReader] = places.all;
  });
  beforeEach(() => {
    DBModel.use(Passing);
    return places.reset();
  });
  afterEach(() => closeAllPools());
  afterAll(() => places.drop());

  type WithPools = { getPool(): Pool; getWriterPool(): Pool | null };
  const pools = (handler: DBHandler): [reader: Pool, writer: Pool] => {
    const driver = handler.getDriver() as unknown as WithPools;
    expect(handler.getPool()).toBe(driver.getPool());
    return [driver.getPool(), driver.getWriterPool()!];
  };
  const handlerOf = (Base: typeof DBModel): DBHandler => (Base as unknown as { getHandler(): DBHandler }).getHandler();
  /** How many connections `body` takes from each pool. */
  const taken = async (watched: readonly Pool[], body: () => Promise<unknown>): Promise<number[]> => {
    const counts = watched.map(() => 0);
    const listeners = watched.map((_, i) => () => void counts[i]++);
    watched.forEach((pool, i) => pool.on('acquire', listeners[i]));
    await body();
    watched.forEach((pool, i) => pool.off('acquire', listeners[i]));
    return counts;
  };

  it('they are the ones its statements run on with a middleware registered, whatever the order of the calls', async () => {
    const root = (): void => DBModel.setConfig(reader.config, { writerConfig: writer.config, useWriterAfterTransaction: false });
    const base = (): typeof DBModel => DBModel.createDBBase(baseReader.config, { writerConfig: baseWriter.config, useWriterAfterTransaction: false });
    const orders: readonly (() => typeof DBModel)[] = [
      () => { root(); return base(); },
      () => { const Base = base(); root(); return Base; },
      () => { root(); const Base = base(); root(); return Base; },
      () => { root(); const Base = base(); Base.setConfig(baseReader.config, { writerConfig: baseWriter.config, useWriterAfterTransaction: false }); return Base; },
    ];
    for (const order of orders) {
      const Base = order();
      const [Rows, BaseRows] = [rowsOf(DBModel), rowsOf(Base)];
      const all = [...pools(getDBHandler()), ...pools(handlerOf(Base))];
      expect(new Set(all).size).toBe(4);
      expect(await taken(all, () => Rows.names())).toEqual([1, 0, 0, 0]);
      expect(await taken(all, () => DBModel.transaction(() => Rows.add('root')))).toEqual([0, 1, 0, 0]);
      expect(await taken(all, () => BaseRows.names())).toEqual([0, 0, 1, 0]);
      expect(await taken(all, () => Base.transaction(() => BaseRows.add('base')))).toEqual([0, 0, 0, 1]);
      expect(await Promise.all([writer, reader, baseWriter, baseReader].map((p) => p.stored()))).toEqual([['root'], [], ['base'], []]);
      await closeAllPools();
      await places.reset();
    }
  });

  it('closeAllPools() ends the reader and the writer of every config, and setConfig() makes new ones', async () => {
    const configure = (Base: typeof DBModel, from: DBConfig, to: DBConfig): void => Base.setConfig(from, { writerConfig: to });
    configure(DBModel, reader.config, writer.config);
    const Base = DBModel.createDBBase(baseReader.config, { writerConfig: baseWriter.config });
    const before = [...pools(getDBHandler()), ...pools(handlerOf(Base))];
    await rowsOf(DBModel).names();
    await rowsOf(Base).names();
    await closeAllPools();
    expect(before.map((pool) => pool.ended)).toEqual([true, true, true, true]);
    expect((await getDBHandler().execute('SELECT 1 AS one')).rows).toHaveLength(1); // opened again

    configure(DBModel, reader.config, writer.config);
    configure(Base, baseReader.config, baseWriter.config);
    const after = [...pools(getDBHandler()), ...pools(handlerOf(Base))];
    expect(after.filter((pool) => before.includes(pool) || pool.ended)).toEqual([]);
    expect([await rowsOf(DBModel).names(), await rowsOf(Base).names()]).toEqual([[], []]);
  });
});
