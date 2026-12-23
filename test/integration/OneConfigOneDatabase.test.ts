/**
 * Every model of one database config is on that config's database and in its transaction, whichever class is called
 * first and however often the config is given again.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { DBModel, Middleware, closeAllPools } from '../../src';
import { postgresPlaces, rowsOf, sqlitePlaces, type Place, type Places } from '../helpers/places';

class Passing extends Middleware {}

describe.each([
  ['sqlite', sqlitePlaces, false],
  ['postgres', postgresPlaces, false],
  ['postgres with a middleware', postgresPlaces, true],
] as const)('%s', (_, create, middleware) => {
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
  afterEach(async () => {
    DBModel.clearMiddlewares();
    await closeAllPools();
  });
  afterAll(() => places.drop());

  it('a model called before DBModel writes in the transaction DBModel opens', async () => {
    for (const base of [() => (DBModel.setConfig(a.config), DBModel), () => DBModel.createDBBase(a.config)]) {
      const Base = base();
      const [First, Second] = [rowsOf(Base), rowsOf(Base)];
      await First.names(); // before anything ran on Base itself
      await expect(Base.transaction(async () => {
        await First.add('undone');
        await Second.add('undone too');
        expect(await Second.names()).toEqual(['undone', 'undone too']);
        throw new Error('undo');
      })).rejects.toThrow('undo');
      expect(await a.stored()).toEqual([]);

      Base.setConfig(b.config);
      await Base.transaction(() => First.add('moved'));
      expect([await a.stored(), await b.stored()]).toEqual([[], ['moved']]);
      await places.reset();
    }
  });

  it('setConfig() without a writerConfig forgets the one of an earlier call', async () => {
    const Rows = rowsOf(DBModel);
    DBModel.setConfig(a.config, { writerConfig: b.config });
    DBModel.setConfig(c.config);
    await DBModel.transaction(() => Rows.add('kept'));
    expect([await a.stored(), await b.stored(), await c.stored()]).toEqual([[], [], ['kept']]);
    expect(await Rows.names()).toEqual(['kept']);
  });

  it('setConfig() on a model leaves DBModel where it was, and its write is not made on the side', async () => {
    DBModel.setConfig(a.config);
    const [Rows, Moved] = [rowsOf(DBModel), rowsOf(DBModel)];
    Moved.setConfig(b.config);
    await expect(DBModel.transaction(async () => {
      await Rows.add('undone');
      await Moved.add('on the side');
    })).rejects.toThrow('requires a transaction');
    expect([await a.stored(), await b.stored()]).toEqual([[], []]);
    await DBModel.transaction(() => Rows.add('root'));
    await Moved.transaction(() => Moved.add('moved'));
    expect([await a.stored(), await b.stored()]).toEqual([['root'], ['moved']]);
    expect([await Rows.names(), await Moved.names()]).toEqual([['root'], ['moved']]);
  });

  it('setConfig() on a createDBBase() base moves that base, and not DBModel', async () => {
    DBModel.setConfig(a.config);
    const Base = DBModel.createDBBase(b.config);
    const [Rows, BaseRows] = [rowsOf(DBModel), rowsOf(Base)];
    Base.setConfig(c.config);
    await DBModel.transaction(() => Rows.add('root'));
    await Base.transaction(() => BaseRows.add('base'));
    expect([await a.stored(), await b.stored(), await c.stored()]).toEqual([['root'], [], ['base']]);
    expect([await Rows.names(), await BaseRows.names()]).toEqual([['root'], ['base']]);
  });
});
