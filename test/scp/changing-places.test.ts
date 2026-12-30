/** No value that may change is kept in the generated code, wherever it comes from; a constant is. */
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lowerModule } from '../../src/scp/emit/lower';
import * as M from './changing-places';

const spec = { source: resolve(__dirname, 'changing-places.ts'), leafImport: './x.js' } as const;
const methodsOf = (c: object): string[] => Object.getOwnPropertyNames(c).filter((name) => typeof (c as Record<string, unknown>)[name] === 'function');

// @verifies GEN-19-1, FR-026-04, FR-014-03
describe('the places a value of a statement comes from', () => {
  it('one that may change is refused, by its method', async () => {
    const failed = await lowerModule({ ...spec, behavior: 'Changing', dialect: 'sqlite', language: 'go' }).then(() => '', (e: Error) => e.message);
    const refused = new Set([...failed.matchAll(/changing-places\.ts:\d+:\d+ Changing\.(\w+)/g)].map((m) => m[1]));
    expect([...refused].sort()).toEqual(methodsOf(M.Changing).sort());
  });

  it('one that cannot is kept', async () => {
    const { source, skipped, changing } = await lowerModule({ ...spec, behavior: 'Staying', dialect: 'sqlite' }, true);
    expect([skipped, changing]).toEqual([[], []]);
    const statements = Object.fromEntries(methodsOf(M.Staying).filter((name) => name !== 'otherTransaction').map((name) => {
      const at = source.indexOf(`static ${name}(`);
      const [, text, params] = /Db\.query<\w+>\("[^"]*?FROM places ?([^"]*)", (\[.*?\]), "/.exec(source.slice(at)) ?? [];
      return [name, [text, params]];
    }));
    expect(source).toContain('Db.transaction('); // of a base made by createDBBase
    expect(statements).toEqual({
      named: ['WHERE (status = ? AND group_id = ?) ORDER BY id DESC', '["live", 5]'],
      objects: ['WHERE (group_id > ? AND status = ?)', '[1, "live"]'],
      pieces: ['WHERE (((status = ?) OR (status = ?)) AND group_id IS NOT NULL AND status IN (SELECT +value FROM json_each(?)))', '["a", "b", "[\\"a\\",\\"b\\"]"]'],
      ownStatic: ['WHERE (group_id = ?)', '[3]'],
      noFilter: ['', '[]'],
      computed: ['WHERE (group_id = ? AND status = ? AND (status = ?))', '[1439, "live", "live"]'],
      sharing: ['WHERE (group_id = ?)', '[1]'],
      here: ['WHERE status = ? AND ((status = ?) OR (status = ?)) ORDER BY id DESC', '[status, "a", "b"]'],
    });
  });
});
