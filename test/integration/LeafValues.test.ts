/** The generated code's leaf reads a JSON column as its text (it is declared a string); DBModel reads it parsed. */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'vitest';
import * as pg from 'pg';
import * as mysql from 'mysql2/promise';
import { DBModel, closeAllPools } from '../../src';
import { PooledAsyncContext, configurePgDeboxTypeParsers, mysqlConnectionPool, mysqlDeboxPoolOptions, pgConnectionPool } from '../../src/scp';
import { leafHandlersAsync } from '../../src/scp/leaves';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';
import { request } from '../helpers/requests';
import { AS_GIVEN } from '../helpers/leaf-rows';

configurePgDeboxTypeParsers(pg.types as never);
const pgPool = new pg.Pool(pgConfig);
const mysqlPool = mysql.createPool({ ...mysqlConfig, ...mysqlDeboxPoolOptions } as never);
afterAll(async () => { await Promise.all([pgPool.end(), mysqlPool.end(), closeAllPools()]); });

const DOCUMENT = '{"a": 1.5, "b": [true, null]}';

// @verifies COL-2-01, GEN-8-1
describe.skipIf(skipIntegrationTests)('a JSON column', () => {
  it.each([
    ['postgres', pgConnectionPool(pgPool as never), `'${DOCUMENT}'::jsonb`, pgConfig],
    ['mysql', mysqlConnectionPool(mysqlPool as never), `CAST('${DOCUMENT}' AS JSON)`, mysqlConfig],
  ] as const)('%s', async (dialect, pool, json, config) => {
    const sql = `SELECT ${json} AS doc, 1 AS n`;
    const read = (): Promise<unknown> => leafHandlersAsync({ execAsync: new PooledAsyncContext(pool), dialect }).query(sql, [], '', '', 0n, 0n, null, ...AS_GIVEN);
    expect(await request(read)).toEqual([{ doc: DOCUMENT, n: 1n }]);
    const Base = DBModel.createDBBase({ ...config, driver: dialect });
    expect((await request(() => Base.execute(sql))).rows[0]).toMatchObject({ doc: { a: 1.5, b: [true, null] } });
  });
});
