/** Two modules each declare a model of the same name: the generated code of each gives rows of its own class. */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors, Middleware } from '../../src';
import { Item as A, ItemsA } from './same-name/a';
import { Item as B, ItemsB } from './same-name/b';

const ROOT = resolve(__dirname, '../..');
afterAll(closeAllPools);

// @verifies GEN-8
it('a model is the class its own module exports, whichever of its name was declared last', async () => {
  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
  const own = [ItemsA.all, ItemsB.all];
  for (const name of ['a', 'b']) {
    const out = resolve(ROOT, `conformance/.generated/same-name/${name}.ts`);
    mkdirSync(dirname(out), { recursive: true });
    await generateBehaviors({
      source: resolve(ROOT, `test/scp/same-name/${name}.ts`), behavior: `Items${name.toUpperCase()}`, dialect: 'sqlite', lang: 'typescript', out,
      leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
    });
    await import(out);
  }
  expect([ItemsA.all, ItemsB.all]).not.toEqual(own); // the generated code is in their place
  await Middleware.run(async () => {
    await DBModel.execute('CREATE TABLE same_name_items (id INTEGER PRIMARY KEY)');
    await DBModel.execute('INSERT INTO same_name_items VALUES (1)');
    const [[a], [b]] = [await ItemsA.all(), await ItemsB.all()];
    expect([a.constructor, a.where(), b.constructor, b.where()]).toEqual([A, 'a', B, 'b']);
  });
}, 60_000);
