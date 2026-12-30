/** A generated TypeScript module fails when it is imported, once a model has changed since it was generated. */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { column, DBModel, generateBehaviors } from '../../src';
import { Key, KeysRepo } from '../integration/authored/keys-repo';

const ROOT = resolve(__dirname, '../..');

// GEN-8: "it fails at start-up when the models differ from those it was generated from"
// @verifies GEN-8-01
it('the generated code of a model whose column has another name now fails at its import, and binds nothing', async () => {
  DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
  const out = resolve(ROOT, 'conformance/.generated/changed-model/keys.ts');
  mkdirSync(dirname(out), { recursive: true });
  await generateBehaviors({
    source: resolve(ROOT, 'test/integration/authored/keys-repo.ts'), behavior: 'KeysRepo', dialect: 'sqlite', lang: 'typescript', out,
    leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
  });
  const own = KeysRepo.read;
  column.text('renamed')(Key.prototype as never, 't');
  await expect(import(out)).rejects.toThrow(/the models have changed/);
  expect(KeysRepo.read).toBe(own);
}, 60_000);
