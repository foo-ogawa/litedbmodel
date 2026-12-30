/**
 * A transaction whose function catches the failure of a statement and goes on, after the database undid the
 * transaction: `transaction` fails with TransactionRolledBackError, and nothing of it is saved.
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */
import 'reflect-metadata';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import pg from 'pg';
import { DBModel, TransactionRolledBackError, closeAllPools } from '../../src';
import { pgConfig, skipIntegrationTests } from '../helpers/setup';

const outcome = (run: Promise<unknown>): Promise<unknown> => run.then((value) => ({ value }), (error: unknown) => error);

// @verifies TX-13, TX-13-01
describe.skipIf(skipIntegrationTests)('postgres: the COMMIT answered ROLLBACK', () => {
  const admin = new pg.Pool({ host: pgConfig.host, port: pgConfig.port, user: pgConfig.user, password: pgConfig.password, database: pgConfig.database });
  beforeAll(async () => {
    await admin.query('DROP TABLE IF EXISTS rolled_back_rows');
    await admin.query('CREATE TABLE rolled_back_rows (id INT PRIMARY KEY)');
    await admin.query('INSERT INTO rolled_back_rows (id) VALUES (1)');
    DBModel.setConfig({ ...pgConfig, max: 1 });
  });
  afterAll(async () => {
    await closeAllPools();
    await admin.query('DROP TABLE rolled_back_rows');
    await admin.end();
  });

  it('fails, and saves nothing', async () => {
    const result = await outcome(DBModel.transaction(async () => {
      await DBModel.execute('INSERT INTO rolled_back_rows (id) VALUES (2)');
      await DBModel.execute('INSERT INTO rolled_back_rows (id) VALUES (1)').catch(() => undefined);
      return 'saved';
    }, { retryOnError: false }));
    expect(result).toBeInstanceOf(TransactionRolledBackError);
    expect((result as Error).cause).toMatchObject({ code: '23505' });
    expect((await admin.query('SELECT id FROM rolled_back_rows WHERE id > 1')).rows).toEqual([]);
  });
});

// @verifies TX-13, TX-13-01
describe('sqlite: the failure of a statement ended the transaction', () => {
  const file = path.join(os.tmpdir(), `litedbmodel-rolled-back-${process.pid}.sqlite`);
  beforeAll(() => {
    const db = new Database(file);
    db.exec('DROP TABLE IF EXISTS rolled_back_rows; CREATE TABLE rolled_back_rows (id INTEGER PRIMARY KEY); INSERT INTO rolled_back_rows (id) VALUES (1)');
    db.close();
    DBModel.setConfig({ database: file, driver: 'sqlite' });
  });
  afterAll(async () => {
    await closeAllPools();
    fs.unlinkSync(file);
  });

  it('fails, does not send the statements after it, and saves nothing', async () => {
    let refused: unknown;
    const result = await outcome(DBModel.transaction(async () => {
      await DBModel.execute('INSERT INTO rolled_back_rows (id) VALUES (2)');
      await DBModel.execute('INSERT OR ROLLBACK INTO rolled_back_rows (id) VALUES (1)').catch(() => undefined);
      refused = await outcome(DBModel.execute('INSERT INTO rolled_back_rows (id) VALUES (3)'));
      return 'saved';
    }, { retryOnError: false }));
    expect(refused).toBeInstanceOf(TransactionRolledBackError);
    expect(result).toBeInstanceOf(TransactionRolledBackError);
    const db = new Database(file, { readonly: true });
    expect(db.prepare('SELECT id FROM rolled_back_rows WHERE id > 1').all()).toEqual([]);
    db.close();
  });
});

// @verifies TX-13, TX-13-01
