/**
 * litedbmodel - Values of an async execution
 *
 * An {@link AsyncSlot} is an `AsyncLocalStorage` for one value: what `run` sets is seen by everything its callback
 * does, at any `await` depth, and by nothing else. All slots share ONE `AsyncLocalStorage`: on Node 22 and earlier
 * every Promise the application creates costs time for each storage in use.
 */
import { AsyncLocalStorage } from 'async_hooks';

/** The value of each slot, by slot id. Never written after it was entered. */
// @implements REQ-1, MW-2, RW-3, TX-10
const values = new AsyncLocalStorage<readonly unknown[]>();
// @implements REQ-1, MW-2, RW-3, TX-10
let slots = 0;

// @implements REQ-1, MW-2, RW-3, TX-10
export class AsyncSlot<T> {
  private readonly id = slots++;

  /** The current value, or `undefined` where none is set. */
  // @implements REQ-1, MW-2, RW-3, TX-10
  getStore(): T | undefined {
    return values.getStore()?.[this.id] as T | undefined;
  }

  /** Run `fn` with `value` as the current value. */
  // @implements REQ-1, MW-2, RW-3, TX-10
  run<R>(value: T, fn: () => R): R {
    return values.run(this.with(value), fn);
  }

  /** Make `value` the current value for the rest of the current execution. */
  // @implements REQ-1
  enterWith(value: T): void {
    values.enterWith(this.with(value));
  }

  // @implements REQ-1, MW-2, RW-3, TX-10
  private with(value: T): readonly unknown[] {
    const next = values.getStore()?.slice() ?? [];
    next[this.id] = value;
    return next;
  }
}
