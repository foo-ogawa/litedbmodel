/** A transaction stays on the database it was opened on, whatever is configured while it is open. */
import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DBModel, Middleware, closeAllPools, initDBHandler } from '../../src';
import { postgresPlaces, rowsOf, sqlitePlaces, type Places } from '../helpers/places';

class Passing extends Middleware {}

describe.each([
  ['sqlite', sqlitePlaces, false],
  ['postgres', postgresPlaces, false],
  ['postgres with a middleware', postgresPlaces, true],
] as const)('%s', (_, create, middleware) => {
  let places: Places;
  beforeAll(async () => { places = await create(2); });
  beforeEach(() => places.reset());
  afterEach(async () => {
    DBModel.clearMiddlewares();
    await closeAllPools();
  });
  afterAll(() => places.drop());

  it.each([
    ['setConfig()', (to) => DBModel.setConfig(to)],
    ['initDBHandler()', (to) => void initDBHandler(to)],
  ] as [string, (to: Places['all'][number]['config']) => void][])('%s inside it leaves its writes in it', async (_way, reconfigure) => {
    const [a, b] = places.all;
    DBModel.setConfig(a.config);
    if (middleware) DBModel.use(Passing);
    const Rows = rowsOf(DBModel);
    for (const name of ['renamed', 'removed']) await DBModel.transaction(() => Rows.add(name));
    await expect(DBModel.transaction(async () => {
      reconfigure(b.config);
      await Rows.add('added');
      await Rows.rename('renamed', 'other');
      await Rows.remove('removed');
      expect(await Rows.names()).toEqual(['added', 'other']);
      throw new Error('undo');
    })).rejects.toThrow('undo');
    expect([await a.stored(), await b.stored()]).toEqual([['removed', 'renamed'], []]);

    await DBModel.transaction(() => Rows.add('later'));
    expect([await a.stored(), await b.stored()]).toEqual([['removed', 'renamed'], ['later']]);
  });
});
