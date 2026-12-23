/** `initDBHandler()` is a way to start of its own: `DBModel` runs on its handler without a `setConfig()`. */
import 'reflect-metadata';
import { it, expect, afterAll } from 'vitest';
import { DBModel, closeAllPools, column, getDBHandler, initDBHandler, model } from '../../src';

@model('started')
class StartedModel extends DBModel {
  @column.number({ primaryKey: true }) id?: number;
  @column.text() name?: string;
}
const Started = StartedModel.asModel();

afterAll(() => closeAllPools());

it('a model reads and writes on the handler initDBHandler() made', async () => {
  const handler = initDBHandler({ driver: 'sqlite', database: ':memory:' });
  expect(getDBHandler()).toBe(handler);
  await handler.execute('CREATE TABLE started (id INTEGER PRIMARY KEY, name TEXT)');

  await DBModel.transaction(() => Started.create([[Started.id, 1], [Started.name, 'kept']]));
  await expect(DBModel.transaction(async () => {
    await Started.create([[Started.id, 2], [Started.name, 'undone']]);
    throw new Error('undo');
  })).rejects.toThrow('undo');
  expect((await Started.find([])).map((row) => row.name)).toEqual(['kept']);
  expect((await handler.execute('SELECT name FROM started')).rows).toEqual([{ name: 'kept' }]);
});
