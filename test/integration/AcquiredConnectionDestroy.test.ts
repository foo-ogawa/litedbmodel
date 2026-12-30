/**
 * `release(error)` of a connection `acquireConnection()` returned inside a request scope, on real PostgreSQL and
 * MySQL: the connection is destroyed, not pooled, and the request's next statement runs on a new one.
 */

import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { DBModel } from '../../src';
import { getMysqlBase, getPgBase } from '../helpers/setup';

/** Wait until `done` holds, at most `ms` milliseconds. */
async function eventually(done: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await done()) return true;
    if (Date.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// @verifies TX-7-2
describe.each([
  { db: 'PostgreSQL', base: getPgBase, id: 'SELECT pg_backend_pid() AS id', alive: 'SELECT 1 FROM pg_stat_activity WHERE pid = ?' },
  { db: 'MySQL', base: getMysqlBase, id: 'SELECT CONNECTION_ID() AS id', alive: 'SELECT 1 FROM information_schema.PROCESSLIST WHERE ID = ?' },
])('release(error) of an acquired connection inside a request scope ($db)', ({ base, id, alive }) => {
  // @verifies TX-7-2
  it('destroys the connection: the request\'s next statement runs on a new connection, and the old one is not pooled', async () => {
    const Db: typeof DBModel = base();
    const conn = await Db.acquireConnection();
    const old = String((await conn.query(id)).rows[0].id);

    conn.release(new Error('broken'));
    const next = String((await Db.execute(id)).rows[0].id);

    expect(next).not.toBe(old);
    // Closed, so no pool hands it out again
    expect(await eventually(async () => (await Db.execute(alive, [old])).rows.length === 0)).toBe(true);
  });
});
