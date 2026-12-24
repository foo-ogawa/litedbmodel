/**
 * The ambient scope of the current async execution: the context generated code runs on, the transactions it runs inside,
 * `withWriter`, the write guards and the scoped middleware registry — ONE value, so a statement reads the async context once.
 *
 * A statement that outlives its scope (started inside, not awaited) still carries the scope's value, so it
 * is judged as that scope's own: a query after its transaction settled is rejected, never sent outside it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { AsyncExecutionContext, ExecutionContext, PinnedTx } from './exec-context';
import type { Registry } from './middleware';

export interface ExecutionScope {
  /** What the statements of generated code run on ({@link withAmbientContext}). */
  readonly bound?: ExecutionContext | AsyncExecutionContext;
  /** The transaction open on each context. */
  readonly pins?: ReadonlyMap<AsyncExecutionContext, PinnedTx>;
  /** Inside `withWriter`: reads go to the writer. */
  readonly writer?: true;
  /** Inside a read-only scope: writes are rejected. */
  readonly readOnly?: true;
  /** The middleware registry of `withMiddlewareScope`. */
  readonly registry?: Registry;
}

const storage = new AsyncLocalStorage<ExecutionScope>();

/** Whether any scope was ever entered. Until then there is nothing to read. */
let entered = false;

/** The scope the current execution runs in, or `undefined` outside every scope. */
export function currentScope(): ExecutionScope | undefined {
  return entered ? storage.getStore() : undefined;
}

/** Run `fn` in the current scope extended by `part`. */
export function runInScope<R>(part: ExecutionScope, fn: () => R): R {
  entered = true;
  return storage.run({ ...storage.getStore(), ...part }, fn);
}

/**
 * Run `fn` — calls of a generated module's functions — on `ctx`: the context of a SQLite connection for a SQLite
 * module, a pooled one for PostgreSQL and MySQL. A transaction open on `ctx` is what they run in. Scopes nest, and
 * concurrent ones do not see each other. Bind once per request, around all its calls.
 */
export function withAmbientContext<R>(ctx: ExecutionContext | AsyncExecutionContext, fn: () => R): R {
  return runInScope({ bound: ctx }, fn);
}
