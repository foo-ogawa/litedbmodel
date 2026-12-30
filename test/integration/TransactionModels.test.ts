/**
 * A transaction covers every model of its config, whichever class was used first (live PG / MySQL).
 */
import 'reflect-metadata';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllPools, column, DBModel, Middleware, model } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

// @verifies FR-007-01
describe.skipIf(skipIntegrationTests)('one transaction, several models', () => {
  afterEach(() => closeAllPools());

  for (const [name, config] of [['PostgreSQL', pgConfig], ['MySQL', mysqlConfig]] as const) {
    it(name, () =>
      Middleware.run(async () => {
        @model('tx_models')
        class FirstModel extends DBModel {
          @column.text() label?: string;
        }
        @model('tx_models')
        class SecondModel extends DBModel {
          @column.text() label?: string;
        }
        const First = FirstModel.asModel();
        const Second = SecondModel.asModel();
        const labels = async () => (await First.find([])).map((r) => r.label);
        const rolledBack = (of: typeof DBModel) =>
          of.transaction(async () => {
            await First.create([[First.label, 'first']]);
            await Second.create([[Second.label, 'second']]);
            throw new Error('rollback');
          });

        DBModel.setConfig(config);
        await First.find([], { limit: 0 }).catch(() => undefined); // a model is the first to use the config
        await DBModel.execute('DROP TABLE IF EXISTS tx_models');
        await DBModel.execute('CREATE TABLE tx_models (label VARCHAR(20))');
        try {
          await expect(rolledBack(DBModel)).rejects.toThrow('rollback');
          await expect(rolledBack(First)).rejects.toThrow('rollback');
          expect(await labels()).toEqual([]);
        } finally {
          await DBModel.execute('DROP TABLE tx_models');
        }
      }));
  }
});
