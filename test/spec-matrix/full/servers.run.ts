/** The two checks of this folder on the databases with a server. Before a release, with `npm run matrix:full`. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAllPools, DBModel } from '../../../src';
import { mysqlConfig, pgConfig } from '../../helpers/setup';
import { boundSuite } from '../bound';
import { checkValues } from '../check-values';

for (const [dialect, config] of [['postgres', pgConfig], ['mysql', mysqlConfig]] as const) {
  // @verifies GEN-4
  describe(`every kind of value in every place, on ${dialect}`, () => {
    beforeAll(() => { DBModel.setConfig(config); });
    afterAll(async () => { await closeAllPools(); });
    it('does what the specification says, or what the published version does', async () => {
      const { wrong, told } = await checkValues(dialect);
      console.log(told);
      expect(wrong.join('\n')).toBe('');
    }, 120_000);
  });
  // @verifies FR-017-02, FR-014-03, FR-026-04, FR-030-09, FR-035-05
  describe(`a method and its generated code on ${dialect}`, () => {
    boundSuite(dialect, config);
  });
}
