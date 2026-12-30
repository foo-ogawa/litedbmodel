/**
 * An update or a delete whose conditions can all be left out changes no row: it is not generated, in any language, and as it
 * is written it fails.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors } from '../../src';
import { CONFIG, DIALECTS } from '../helpers/bound';
import { EveryRow } from '../scp/every-row-repo';

const ROOT = resolve(__dirname, '../..');
const LANGUAGES = ['typescript', 'go', 'rust', 'python', 'php'] as const;
const METHODS = { deleteBy: 'DELETE', updateBy: 'UPDATE', deleteByOr: 'DELETE', updateByOr: 'UPDATE', deleteOwned: 'DELETE', updateOwned: 'UPDATE' } as const;
const NAMES = Object.keys(METHODS) as (keyof typeof METHODS)[];

// @verifies(ts) FR-025-04
// @verifies(go) FR-025-04
// @verifies(rust) FR-025-04
// @verifies(python) FR-025-04
// @verifies(php) FR-025-04
describe.each(DIALECTS)('every row of a table on %s', (dialect) => {
  const rows = async () => (await DBModel.execute('SELECT id, title FROM every_row_posts ORDER BY id')).rows.map((r) => `${r.id} ${r.title}`);

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    await DBModel.execute('DROP TABLE IF EXISTS every_row_posts');
    await DBModel.execute('CREATE TABLE every_row_posts (id INT PRIMARY KEY, title VARCHAR(20))');
    await DBModel.execute("INSERT INTO every_row_posts VALUES (1, 'a'), (2, 'b')");
  });
  afterAll(async () => {
    await DBModel.execute('DROP TABLE IF EXISTS every_row_posts');
    await closeAllPools();
  });

  it.each(LANGUAGES)(`is not generated for %s`, async (lang) => {
    const out = resolve(ROOT, 'conformance/.generated', `EveryRow-${dialect}-${lang}`, 'refused');
    const message = await generateBehaviors({ source: resolve(ROOT, 'test/scp/every-row-repo.ts'), behavior: 'EveryRow', dialect, lang, out, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js') })
      .then(() => '', (e: Error) => e.message);
    for (const name of NAMES) expect(message, name).toMatch(new RegExp(`EveryRow\\.${name}: .*${METHODS[name]} requires a condition that is never left out`));
  }, 120_000);

  it('fails as it is written for typescript, with every condition left out, and changes no row', async () => {
    for (const name of NAMES) {
      await expect(DBModel.transaction(() => EveryRow[name]()), name).rejects.toThrow(`${METHODS[name]} requires conditions`);
    }
    expect(await rows()).toEqual(['1 a', '2 b']);
  });
});
