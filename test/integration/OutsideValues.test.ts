/**
 * A value that the body of a method reads from outside is the one at the call, with the generated TypeScript imported: a
 * find, an update and a delete read and write the rows of the value they are called with.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';
import { current, Outside } from '../scp/said-models';

const ROOT = resolve(__dirname, '../..');
const REFUSED = ['found', 'queried', 'retitled', 'removed'] as const;

// @verifies(ts) FR-014-03, FR-035-05
describe.each(DIALECTS)('a value read from outside the method on %s', (dialect) => {
  const own = { ...Object.fromEntries([...REFUSED, 'constant'].map((name) => [name, Outside[name as keyof typeof Outside]])) };
  const warned: string[] = [];
  const rows = async () => (await DBModel.execute('SELECT id, status FROM said_posts ORDER BY id')).rows.map((r) => `${r.id} ${r.status}`);

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    const out = resolve(ROOT, `conformance/.generated/said-outside-${dialect}/outside.ts`);
    mkdirSync(dirname(out), { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation((text: string) => void warned.push(text));
    await generateBehaviors({ source: resolve(ROOT, 'test/scp/said-models.ts'), behavior: 'Outside', dialect, lang: 'typescript', out, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js') });
    warn.mockRestore();
    await import(out);
    await DBModel.execute('DROP TABLE IF EXISTS said_posts');
    await DBModel.execute('CREATE TABLE said_posts (id INT PRIMARY KEY, author_id INT, group_id INT, status VARCHAR(20))');
    await DBModel.execute("INSERT INTO said_posts VALUES (1, 1, 1, 'live'), (2, 1, 2, 'live'), (3, 1, 1, 'old'), (4, 1, 2, 'live')");
  }, 120_000);
  afterAll(async () => {
    current.group = 1n;
    Object.assign(Outside, own);
    await DBModel.execute('DROP TABLE IF EXISTS said_posts');
    await closeAllPools();
  });

  it('is the one of the call, of a find, an update and a delete', async () => {
    expect(warned.map((w) => /Outside\.(\w+)/.exec(w)?.[1]).sort()).toEqual([...REFUSED].sort());
    expect(Outside.constant).not.toBe(own.constant);
    const ids = async (method: () => Promise<unknown>) => ((await method()) as { id?: bigint }[]).map((p) => p.id);

    current.group = 2n;
    expect(await ids(Outside.found)).toEqual([2n, 4n]);
    expect(await ids(Outside.constant)).toEqual([1n, 3n]);
    await DBModel.transaction(() => Outside.retitled());
    expect(await rows()).toEqual(['1 live', '2 seen', '3 old', '4 seen']);
    await DBModel.transaction(() => Outside.removed());
    expect(await rows()).toEqual(['1 live', '3 old']);

    current.group = 1n;
    expect(await ids(Outside.found)).toEqual([1n, 3n]);
  });

  it('is the one of the call, in the query of a model', async () => {
    await DBModel.execute("INSERT INTO said_posts VALUES (12, 1, 12, 'live'), (13, 1, 13, 'live')");
    for (const group of [12n, 13n]) {
      current.group = group;
      expect(((await Outside.queried()) as { id?: bigint }[]).map((p) => p.id)).toEqual([group]);
    }
  });
});
