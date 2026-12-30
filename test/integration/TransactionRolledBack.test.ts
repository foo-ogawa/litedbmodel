/**
 * A transaction whose function catches the failure of a statement and goes on, after the database undid the
 * transaction: `transaction` fails with TransactionRolledBackError, and nothing of it is saved.
 * Requires live PG (:5433) and MySQL (:3307): `npm run docker:livedb:up`.
 */
import 'reflect-metadata';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { DBModel, TransactionRolledBackError, closeAllPools } from '../../src';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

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
describe.skipIf(skipIntegrationTests)('mysql: the database undid the transaction', () => {
  const TBL = 'rolled_back_mysql';
  const server: mysql.ConnectionOptions = {
    host: mysqlConfig.host,
    port: mysqlConfig.port,
    user: mysqlConfig.user,
    password: mysqlConfig.password,
    database: mysqlConfig.database,
    ...(mysqlConfig.mysql2 as mysql.ConnectionOptions),
  };
  const admin = mysql.createPool(server);
  beforeAll(async () => {
    await admin.query(`DROP TABLE IF EXISTS ${TBL}`);
    await admin.query(`CREATE TABLE ${TBL} (id INT PRIMARY KEY, v INT NOT NULL)`);
    DBModel.setConfig({ ...mysqlConfig, max: 1 });
  });
  beforeEach(async () => {
    await admin.query(`DELETE FROM ${TBL}`);
    await admin.query(`INSERT INTO ${TBL} (id, v) VALUES (1, 0), (2, 0)`);
  });
  afterAll(async () => {
    await closeAllPools();
    await admin.query(`DROP TABLE ${TBL}`);
    await admin.end();
  });

  it('deadlock: fails, saves nothing, and its connection runs the next statement outside it', async () => {
    const other = await mysql.createConnection(server);
    let inside: unknown;
    let blocked: Promise<unknown> | undefined;
    try {
      // The other transaction has written more rows: the database undoes this one, the smaller
      await other.query('BEGIN');
      await other.query(`INSERT INTO ${TBL} (id, v) VALUES ${Array.from({ length: 50 }, (_, i) => `(${-1 - i}, 2)`).join(', ')}`);
      await other.query(`UPDATE ${TBL} SET v = 2 WHERE id = 2`);
      const result = await outcome(DBModel.transaction(async () => {
        inside = (await DBModel.execute('SELECT CONNECTION_ID() AS id')).rows[0].id;
        await DBModel.execute(`UPDATE ${TBL} SET v = 1 WHERE id = 1`);
        // Both have written their first row: each now writes the row the other holds
        blocked = outcome(other.query(`UPDATE ${TBL} SET v = 2 WHERE id = 1`));
        await DBModel.execute(`UPDATE ${TBL} SET v = 1 WHERE id = 2`).catch(() => undefined);
        await DBModel.execute(`INSERT INTO ${TBL} (id, v) VALUES (3, 1)`).catch(() => undefined);
        return 'saved';
      }, { retryOnError: false }));
      expect(result).toBeInstanceOf(TransactionRolledBackError);
      expect((result as Error).cause).toMatchObject({ errno: 1213 });
      expect(await blocked).toHaveProperty('value');
      expect((await DBModel.execute('SELECT CONNECTION_ID() AS id')).rows).toEqual([{ id: inside }]);
    } finally {
      await blocked;
      await other.query('ROLLBACK');
      await other.end();
    }
    const [saved] = await admin.query(`SELECT id FROM ${TBL} WHERE v = 1`);
    expect(saved).toEqual([]);
  });

  it('lock wait timeout (innodb_rollback_on_timeout off): the transaction goes on and commits', async () => {
    const other = await mysql.createConnection(server);
    let waited: unknown;
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE ${TBL} SET v = 2 WHERE id = 1`);
      const result = await outcome(DBModel.transaction(async () => {
        await DBModel.execute('SET SESSION innodb_lock_wait_timeout = 1');
        await DBModel.execute(`INSERT INTO ${TBL} (id, v) VALUES (3, 1)`);
        waited = await outcome(DBModel.execute(`UPDATE ${TBL} SET v = 1 WHERE id = 1`));
        await DBModel.execute(`INSERT INTO ${TBL} (id, v) VALUES (4, 1)`);
        await DBModel.execute('SET SESSION innodb_lock_wait_timeout = DEFAULT');
        return 'saved';
      }, { retryOnError: false }));
      expect(waited).toMatchObject({ errno: 1205 });
      expect(result).toEqual({ value: 'saved' });
    } finally {
      await other.query('ROLLBACK');
      await other.end();
    }
    const [saved] = await admin.query(`SELECT id FROM ${TBL} WHERE v = 1 ORDER BY id`);
    expect(saved).toEqual([{ id: 3 }, { id: 4 }]);
  });
});
