/**
 * #355 — reads inside `DBModel.withWriter()` go to the writer on the SCP route too.
 *
 * `DBModel.withWriter` entered only the v1 writer context, while the SCP route picks its pool from the
 * SCP writer scope (`resolvePool` → `inWriterScope(pair)`), so every read inside it was served by the
 * READER — the replica lag withWriter exists to avoid (README: "Inside withWriter() | Writer").
 */
import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { DBModel, model, column, WriteInReadOnlyContextError } from '../../src';
import { PooledAsyncContext, type AsyncConnection, type AsyncConnectionPool } from '../../src/scp';
import { defaultRegistry } from '../helpers/registry';

const served: string[] = [];
function pool(name: 'reader' | 'writer'): AsyncConnectionPool {
  const conn: AsyncConnection = {
    async execute(sql) {
      served.push(`${name}: ${sql}`);
      return [{ id: 1, balance: name === 'writer' ? 0 : 100 }];
    },
    async run(sql) {
      served.push(`${name}: ${sql}`);
      return { changes: 0, lastInsertRowid: 0 };
    },
  };
  return { async acquire() { return conn; }, async release() {} };
}

const registry = defaultRegistry({ reader: pool('reader'), writer: pool('writer') });
const ctx = new PooledAsyncContext({ registry });
class ScpBase extends DBModel {
  protected static _getScpRuntime() { return { ctx, dialect: 'postgres', close: async () => {} } as never; }
}
@model('accounts')
class AccountModel extends ScpBase {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() balance?: bigint;
}
const Account = AccountModel.asModel();

// @verifies RW-3, RW-3-01
describe('DBModel.withWriter on the SCP route (#355)', () => {
  it('a find() inside withWriter is served by the writer', async () => {
    served.length = 0;
    const rows = await Account.withWriter(() => Account.find([[Account.id, 1]]));
    expect(rows.map((r) => r.balance)).toEqual([0n]);
    expect(served).toEqual(['writer: SELECT * FROM accounts WHERE id = $1::bigint']);
  });

  it('an execute() SELECT inside withWriter is served by the writer', async () => {
    served.length = 0;
    await Account.withWriter(() => Account.execute('SELECT balance FROM accounts WHERE id = $1', [1]));
    expect(served).toEqual(['writer: SELECT balance FROM accounts WHERE id = $1']);
  });

  it('outside withWriter the same read is served by the reader', async () => {
    served.length = 0;
    await Account.find([[Account.id, 1]]);
    expect(served).toEqual(['reader: SELECT * FROM accounts WHERE id = $1::bigint']);
  });

  it('a write inside withWriter is still rejected', async () => {
    await expect(Account.withWriter(() => Account.create([[Account.balance, 1]]))).rejects.toBeInstanceOf(
      WriteInReadOnlyContextError,
    );
  });
});

/** A second database: its own reader and writer, on a context of its own. */
const otherServed: string[] = [];
function otherPool(name: 'reader' | 'writer'): AsyncConnectionPool {
  const conn: AsyncConnection = {
    async execute(sql) {
      otherServed.push(`${name}: ${sql}`);
      return [{ id: 1, title: name }];
    },
    async run(sql) {
      otherServed.push(`${name}: ${sql}`);
      return { changes: 0, lastInsertRowid: 0 };
    },
  };
  return { async acquire() { return conn; }, async release() {} };
}
const otherCtx = new PooledAsyncContext({ registry: defaultRegistry({ reader: otherPool('reader'), writer: otherPool('writer') }) });
class OtherBase extends DBModel {
  protected static _getScpRuntime() { return { ctx: otherCtx, dialect: 'postgres', close: async () => {} } as never; }
}
@model('notes')
class NoteModel extends OtherBase {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() title?: string;
}
const Note = NoteModel.asModel();

// @verifies RW-3, MDB-1
describe('DBModel.withWriter of one database on the SCP route', () => {
  it('a read of another database inside it is served by that database\'s reader', async () => {
    served.length = 0;
    otherServed.length = 0;
    await Account.withWriter(async () => {
      await Note.find([[Note.id, 1]]);
      await Account.find([[Account.id, 1]]);
    });
    expect(otherServed).toEqual(['reader: SELECT * FROM notes WHERE id = $1::bigint']);
    expect(served).toEqual(['writer: SELECT * FROM accounts WHERE id = $1::bigint']);
  });
});
