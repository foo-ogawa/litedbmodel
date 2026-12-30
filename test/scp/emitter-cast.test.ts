/**
 * A BOOLEAN on MySQL / SQLite and a DECIMAL on SQLite arrive as numbers: the lowering names those columns in the
 * statement's `cast`, for the transport to read as declared. The transports are tested in `select-star.test.ts`.
 */
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { lowerBehaviors } from '../../src';

const lines = async (dialect: 'postgres' | 'mysql' | 'sqlite'): Promise<string[]> =>
  (await lowerBehaviors({ source: fileURLToPath(new URL('./cast-models.ts', import.meta.url)), behavior: 'Items', dialect })).source
    .split('\n')
    .filter((l) => /Db\.(query<|write)/.test(l));

// @verifies COL-8
it('names the columns the dialect has no value of, on every statement that reads them', async () => {
  const casts = async (dialect: 'mysql' | 'sqlite'): Promise<(string | undefined)[]> => (await lines(dialect)).map((l) => /cast: (\{[^}]*\})/.exec(l)?.[1]);
  const bool = '{ bool: ["active"], text: null, passthrough: null }';
  const both = '{ bool: ["active"], text: ["price"], passthrough: null }';
  // all, ids, withParent (the parents, then the related rows), create
  expect(await casts('sqlite')).toEqual([both, undefined, undefined, both, undefined]);
  expect(await casts('mysql')).toEqual([bool, undefined, undefined, bool, undefined]);
});

// @verifies COL-8
it('writes nothing where every column arrives as declared', async () => {
  expect((await lines('postgres')).join('\n')).not.toContain('cast:');
  // a plain read keeps no options at all
  expect((await lines('sqlite'))[1]).toMatch(/"Item\.find:[^"]+", " WHERE ", \d+, 0\);$/);
});
