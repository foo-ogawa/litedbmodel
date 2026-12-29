/**
 * The table the cells read, in the database of the TEST_* variables:
 *
 *   tsx benchmark/many/setup.ts <postgres|mysql> [rows]    # default 100000
 *   tsx benchmark/many/setup.ts <postgres|mysql> drop
 */

import mysql from 'mysql2/promise';
import pg from 'pg';
import { MYSQL_CONFIG, PG_CONFIG } from '../crosslang/ts-cell/cell.js';

// @implements BENCH-1
const [dialect, count = '100000'] = process.argv.slice(2);
// @implements BENCH-1
const columns = (big: string, real: string, flag: string, time: string): string =>
  `id INT PRIMARY KEY, group_id INT NOT NULL, title VARCHAR(255) NOT NULL, note TEXT, big ${big} NOT NULL, body TEXT NOT NULL, amount DECIMAL(12,2) NOT NULL, score ${real} NOT NULL, flag ${flag} NOT NULL, at ${time} NOT NULL`;
/** The row `i`. A third of the notes are NULL, and `big` is over 2^53. */
// @implements BENCH-1
const row = (text: (before: string) => string, at: string): string =>
  `i, 1 + i % 100, ${text('Title ')}, CASE WHEN i % 3 = 0 THEN NULL ELSE ${text('Note of row ')} END, 9007199254740993 + i, ${text('Body of the row, as long as a short comment is: ')}, i + 0.25, i / 8.0, i % 2 = 0, ${at}`;
// @implements BENCH-1
const drop = 'DROP TABLE IF EXISTS rows_bench';

if (dialect === 'postgres') {
  const client = new pg.Client(PG_CONFIG);
  await client.connect();
  await client.query(drop);
  if (count !== 'drop') {
    await client.query(`CREATE TABLE rows_bench (${columns('BIGINT', 'DOUBLE PRECISION', 'BOOLEAN', 'TIMESTAMP')})`);
    await client.query(`INSERT INTO rows_bench SELECT ${row((s) => `'${s}' || i`, "TIMESTAMP '2026-01-01 00:00:00' + i * INTERVAL '1 second'")} FROM generate_series(1, ${Number(count)}) AS i`);
    await client.query('ANALYZE rows_bench');
  }
  await client.end();
} else if (dialect === 'mysql') {
  const { host, port, database, user, password, allowPublicKeyRetrieval } = MYSQL_CONFIG;
  const connection = await mysql.createConnection({ host, port, database, user, password, allowPublicKeyRetrieval } as mysql.ConnectionOptions);
  await connection.query(drop);
  if (count !== 'drop') {
    await connection.query(`CREATE TABLE rows_bench (${columns('BIGINT', 'DOUBLE', 'TINYINT(1)', 'DATETIME')})`);
    await connection.query('SET SESSION cte_max_recursion_depth = 1000000');
    await connection.query(`INSERT INTO rows_bench WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < ${Number(count)}) SELECT ${row((s) => `CONCAT('${s}', i)`, "TIMESTAMP '2026-01-01 00:00:00' + INTERVAL i SECOND")} FROM n`);
    await connection.query('ANALYZE TABLE rows_bench');
  }
  await connection.end();
} else throw new Error('usage: setup.ts <postgres|mysql> [rows|drop]');
