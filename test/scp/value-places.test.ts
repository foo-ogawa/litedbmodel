/**
 * Where a method hook of the generated code finds the values a write gives its columns: what the emitter writes after the
 * columns of the model. `name=2` is a param, `name=@` a field of the records, `!` a value that is read only.
 */

import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { lowerBehaviors, type LowerSpec } from '../../src';

const DOC = 'id,tenant_id,slug,title,at';
const MEMBER = 'tenant_id,user_id,role';

async function calls(dialect: LowerSpec['dialect'], language: LowerSpec['language']): Promise<string[]> {
  const source = fileURLToPath(new URL('./value-places-models.ts', import.meta.url));
  const made = await lowerBehaviors({ source, behavior: 'Writes', dialect, language, leafImport: '../../src/scp/leaf-transport.js' });
  return [...new Set([...made.source.matchAll(/"((?:Doc|Member)\.\w+:[^"]*)"/g)].map((m) => m[1]))].sort();
}

// @verifies GEN-13, GEN-13-1
describe('the places of the values a write gives', () => {
  it('PostgreSQL: a param each, a list for a column of a batch', async () => {
    expect(await calls('postgres', 'go')).toEqual([
      `Doc.create:${DOC};slug=0,tenant_id=1,title=2`, // `oneLeftOut` and `upsert`, in the order of the statement
      `Doc.create:${DOC};tenant_id=0,title=1`,
      `Doc.createMany:${DOC};tenant_id=0,title!1`, // a record may leave the title out
      `Doc.find:${DOC}`,
      `Doc.update:${DOC};title=0`, // `at` is SQL
      `Doc.updateMany:${DOC};id!0,tenant_id=1,title=2`,
      `Member.create:${MEMBER};role=0,tenant_id=1,user_id=2`,
      `Member.createMany:${MEMBER};tenant_id=1,user_id=2,role=0`,
    ]);
  });

  it('SQLite: a field of the records in a batch', async () => {
    expect((await calls('sqlite', 'python')).filter((c) => c.includes('Many'))).toEqual([
      `Doc.createMany:${DOC};tenant_id=@,title!@`,
      `Doc.updateMany:${DOC};id!@,tenant_id=@,title=@`,
      `Member.createMany:${MEMBER};tenant_id=@,user_id=@,role=@`,
    ]);
  });

  it('MySQL: the values the keys of the written rows are known by are read only', async () => {
    expect(await calls('mysql', 'rust')).toEqual([
      `Doc.create:${DOC};slug!0,tenant_id!1,title=2`, // `upsert`: its keys are read by the columns of the conflict
      `Doc.create:${DOC};slug=0,tenant_id=1,title=2`,
      `Doc.create:${DOC};tenant_id=0,title=1`,
      `Doc.createMany:${DOC};tenant_id=@,title!@`,
      `Doc.find:${DOC}`,
      `Doc.update:${DOC};title=0`,
      `Doc.updateMany:${DOC};id!@,tenant_id=@,title=@`,
      `Member.create:${MEMBER};role=0,tenant_id!1,user_id!2`,
      `Member.createMany:${MEMBER};tenant_id!@,user_id!@,role=@`,
    ]);
  });

  it('TypeScript has none: its hooks run on DBModel', async () => {
    expect((await calls('postgres', 'typescript')).filter((c) => c.includes(';'))).toEqual([]);
  });
});
