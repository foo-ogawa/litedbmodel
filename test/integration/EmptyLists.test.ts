/** PostgreSQL statements given a list with no values. */
import 'reflect-metadata';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as pg from 'pg';
import { PooledAsyncContext, pgConnectionPool } from '../../src/scp';
import { leafHandlersAsync } from '../../src/scp/leaves';
import { compileCompositeKeyStaticUnlimited } from '../../src/scp/makesql/compile-relation';
import { pgConfig, skipIntegrationTests } from '../helpers/setup';
import { AS_GIVEN } from '../helpers/leaf-rows';

/** Unique per run: other sessions share the database. */
const T = `ts_empty_lists_${process.pid}`;
const pgPool = new pg.Pool(pgConfig);
const leaves = () => leafHandlersAsync({ execAsync: new PooledAsyncContext(pgConnectionPool(pgPool as never)), dialect: 'postgres' });

beforeAll(async () => {
  if (skipIntegrationTests) return;
  await pgPool.query(`CREATE TABLE ${T} (tenant_id int, id int, at timestamp)`);
  await pgPool.query(`INSERT INTO ${T} (tenant_id, id) VALUES (1, 1)`);
});
afterAll(async () => {
  if (!skipIntegrationTests) await pgPool.query(`DROP TABLE IF EXISTS ${T}`);
  await pgPool.end();
});

// @verifies REL-5-01
it.skipIf(skipIntegrationTests)('a composite-key relation with no key is empty', async () => {
  const { query } = leaves();
  const key = ['tenant_id', 'id'];
  const { sql } = compileCompositeKeyStaticUnlimited({ dialect: 'postgres', tableName: T, targetKeys: key, keyTypes: ['INTEGER', 'INTEGER'] });
  expect(await query(sql, [[], []], '', '', 0, 0, null, ...AS_GIVEN)).toEqual([]);
});

// @verifies COND-10-1, SQL-2
it.skipIf(skipIntegrationTests)('`= ANY(?)` of no declared type takes an empty list against an integer column', async () => {
  const sql = `SELECT id FROM ${T} WHERE id = ANY(?)`;
  expect(await leaves().query(sql, [[]], '', '', 0, 0, null, ...AS_GIVEN)).toEqual([]);
});
