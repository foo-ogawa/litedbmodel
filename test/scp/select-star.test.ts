/**
 * A row is read by column name: a table's column order, and a column the declared row does not have, change
 * nothing. Runs the generated hand-written `SELECT *` reads (`conformance/select-star.ts`); a row is an instance of
 * the declared class. The other languages' tests run the same reads.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { contextForConnection, leafHandlers } from '../../src/scp/index';
import { connectionForDriver } from '../../src/scp/exec-context';
import { AS_GIVEN } from '../helpers/leaf-rows';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

// @verifies GEN-14-01, FR-010-01
test('SELECT * reads rows by column name on sqlite', async () => {
  const generated = join(ROOT, 'conformance/.generated-livedb/select-star.generated.ts');
  mkdirSync(dirname(generated), { recursive: true });
  execFileSync(
    join(ROOT, 'node_modules/.bin/bc'),
    ['generate', '--lang', 'typescript-native', '--from', join(ROOT, 'conformance/select-star.ts'), '--behavior', 'SelectStar', '--out', generated],
    { cwd: ROOT, stdio: 'pipe' },
  );
  const { bindTyped } = (await import(generated)) as {
    bindTyped(handlers: ReturnType<typeof leafHandlers>): Record<'reversed' | 'extra' | 'declared', () => unknown>;
  };
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE accounts_reversed (name TEXT, email TEXT, id INTEGER);
    INSERT INTO accounts_reversed VALUES ('n1', 'e1', 1), (NULL, 'e2', 2);
    CREATE TABLE accounts_extra (id INTEGER, email TEXT, name TEXT, note TEXT);
    INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x'), (2, 'e2', NULL, 'y');
    CREATE TABLE flags (id INTEGER, active BOOLEAN, price DECIMAL(12,2));
    INSERT INTO flags VALUES (1, 1, 500), (2, 0, 0.1), (3, NULL, 0.0000001), (4, 1, 1234567890.12), (5, 0, NULL);
  `);
  const selectStar = bindTyped(leafHandlers({ exec: contextForConnection(connectionForDriver(db as never)), dialect: 'sqlite' }));
  const want = [{ id: 1n, email: 'e1', name: 'n1' }, { id: 2n, email: 'e2', name: null }];
  expect(selectStar.reversed()).toStrictEqual(want);
  expect(selectStar.extra()).toStrictEqual(want);
  // `cast`: a BOOLEAN and a DECIMAL column read as declared.
  expect(selectStar.declared()).toStrictEqual([
    { id: 1n, active: true, price: '500' },
    { id: 2n, active: false, price: '0.1' },
    { id: 3n, active: null, price: '0.0000001' },
    { id: 4n, active: true, price: '1234567890.12' },
    { id: 5n, active: false, price: null },
  ]);
  db.close();
});

// @verifies COL-8
test('a boolean param is 1 / 0 on SQLite, which has no boolean', () => {
  const db = new Database(':memory:');
  const { query } = leafHandlers({ exec: contextForConnection(connectionForDriver(db as never)), dialect: 'sqlite' });
  const read = query('SELECT CAST(? AS INTEGER) AS yes, CAST(? AS INTEGER) AS no', [true, false], '', '', 0, 0, null, ...AS_GIVEN);
  expect(read).toEqual([{ yes: 1n, no: 0n }]);
  db.close();
});
