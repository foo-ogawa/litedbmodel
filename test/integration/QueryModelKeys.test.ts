/**
 * The types of a composite key of a model of `withQuery()` are those the model declares: no table of the database has its name.
 *
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */

import { describe, expect, it } from 'vitest';
import { DBModel, Middleware } from '../../src';
import { boundAndDirect, DIALECTS } from '../helpers/bound';
import { QueryModelRepo } from './authored/query-model-repo';

// @verifies FR-024-01, FR-035-01, QM-1, SQL-2
describe.each(DIALECTS)('a model of withQuery() on %s', (dialect) => {
  const { methods, own, seed } = boundAndDirect({
    source: 'test/integration/authored/query-model-repo.ts',
    behavior: 'QueryModelRepo',
    target: QueryModelRepo,
    tables: ['qm_items'],
    schema: () => ['DROP TABLE IF EXISTS qm_items', 'CREATE TABLE qm_items (id BIGINT PRIMARY KEY, name VARCHAR(9))', "INSERT INTO qm_items (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'b')"],
    calls: { keyed: [[2n, 1n, 2n, 'b']], named: [[2n, ['a', 'b']]] },
  }, dialect);

  it('is read by a composite key and by a list', async () => {
    for (const m of [own, methods]) {
      await Middleware.run(async () => {
        await DBModel.transaction(() => seed());
        const ids = async (name: string, ...args: unknown[]): Promise<unknown[]> => ((await m[name](...args)) as { id: bigint }[]).map((r) => r.id);
        expect(await ids('keyed', 2n, 1n, 2n, 'b')).toEqual([2n]);
        expect((await ids('named', 2n, ['a', 'b'])).sort()).toEqual([2n, 3n]);
      });
    }
  });
});
