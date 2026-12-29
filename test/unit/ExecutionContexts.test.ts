/**
 * The transaction and writer contexts of an async execution (`inTransaction()` / `inWriterContext()`): what each part
 * of a request sees, nested, beside another request, and after a transaction ended. SQLite in memory: no server.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { DBModel } from '../../src';
import { request } from '../helpers/requests';

const Db = DBModel.createDBBase({ database: ':memory:', driver: 'sqlite' } as never) as typeof DBModel;

/** A Promise and the function that settles it. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const seen = (): { tx: boolean; writer: boolean } => ({ tx: Db.inTransaction(), writer: Db.inWriterContext() });

// @verifies RW-3
describe('the transaction and writer contexts of an async execution', () => {
  it('a withWriter inside a transaction inside a request runs in the transaction, and each ends where it is left', async () => {
    const inside: { tx: boolean; writer: boolean }[] = [];
    await request(async () => {
      await Db.transaction(async () => {
        inside.push(seen());
        await Db.withWriter(async () => {
          await Promise.resolve();
          inside.push(seen());
        });
        inside.push(seen());
      });
      inside.push(seen());
    });
    // withWriter inside a transaction runs its function as it is: the transaction already uses the writer
    expect(inside).toEqual([
      { tx: true, writer: false },
      { tx: true, writer: false },
      { tx: true, writer: false },
      { tx: false, writer: false },
    ]);
  });

  it('two requests at the same time do not see each other\'s transaction or writer context', async () => {
    const inTx = gate();
    const inWriter = gate();
    const checked = gate();
    const a: { tx: boolean; writer: boolean }[] = [];
    const b: { tx: boolean; writer: boolean }[] = [];
    await Promise.all([
      request(() =>
        Db.transaction(async () => {
          inTx.open();
          await inWriter.opened; // the other request is in its withWriter now
          a.push(seen());
          checked.open();
        }),
      ),
      request(async () => {
        await inTx.opened; // the other request is in its transaction now
        b.push(seen());
        await Db.withWriter(async () => {
          inWriter.open();
          await checked.opened;
          b.push(seen());
        });
      }),
    ]);
    expect(a).toEqual([{ tx: true, writer: false }]);
    expect(b).toEqual([{ tx: false, writer: false }, { tx: false, writer: true }]);
  });

  it('what runs after a transaction ended does not see it: a timer, and a Promise settled inside it', async () => {
    const settledInside = gate();
    const after: { tx: boolean; writer: boolean }[] = [];
    await request(async () => {
      const waiting = settledInside.opened.then(() => seen());
      await Db.transaction(async () => {
        settledInside.open();
      });
      await new Promise((resolve) => setTimeout(resolve, 1));
      after.push(seen(), await waiting);
    });
    expect(after).toEqual([{ tx: false, writer: false }, { tx: false, writer: false }]);
  });
});
