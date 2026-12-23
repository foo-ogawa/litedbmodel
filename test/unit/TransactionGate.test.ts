/** What the gate of a transaction sends, and when: nothing of its own, unless a statement failed. */
import { expect, it, vi } from 'vitest';
import { createTransactionGuard } from '../../src/connection-errors';
import { mysqlTransactionEnded } from '../../src/scp/makesql/pool-executor';

const logger = { error: () => undefined };
const later = <T>(value: T, ms = 5): Promise<T> => new Promise((resolve) => { setTimeout(() => resolve(value), ms); });

it('asks the connection only after a failure', async () => {
  const transactionEnded = vi.fn(() => false);
  const gate = createTransactionGuard(logger, { transactionEnded });
  await gate.settle(async () => {
    await gate.run(() => later(1));
    await Promise.all([gate.run(() => later(2)), gate.run(() => later(3))]);
    expect(transactionEnded).not.toHaveBeenCalled();
    await gate.run(() => Promise.reject(new Error('one'))).catch(() => undefined);
  });
  expect(transactionEnded).toHaveBeenCalledTimes(1);
  expect(gate.failure()).toMatchObject({ message: 'one' });
});

it('starts a statement at once when none is running, and on a connection it need not ask', async () => {
  for (const [conn, together] of [[{ transactionEnded: () => false }, 1], [{}, 2]] as const) {
    let running = 0;
    let most = 0;
    const statement = async (): Promise<void> => { most = Math.max(most, ++running); await later(0); running--; };
    const gate = createTransactionGuard(logger, conn);
    await gate.settle(async () => {
      const first = gate.run(statement);
      expect(running).toBe(1);
      await first;
      await Promise.all([gate.run(statement), gate.run(statement)]);
    });
    expect(most).toBe(together);
  }
});

it('a connection that cannot be asked leaves the failure of the statement as it is', async () => {
  const gate = createTransactionGuard(logger, { transactionEnded: () => Promise.reject(new Error('lost')) });
  await expect(gate.settle(() => gate.run(() => Promise.reject(new Error('one'))))).rejects.toThrow('one');
});

it('mysql: a lock that took too long ends the transaction where the server says so', async () => {
  for (const setting of [0, 1]) {
    const query = vi.fn(async () => [[{ ends: BigInt(setting) }], []] as [unknown, unknown]);
    const conn = { query, destroy: () => undefined };
    expect(await mysqlTransactionEnded(conn, { errno: 1205 })).toBe(setting === 1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(await mysqlTransactionEnded(conn, { errno: 1213 })).toBe(true);
    expect(await mysqlTransactionEnded(conn, { errno: 1062 })).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  }
});
