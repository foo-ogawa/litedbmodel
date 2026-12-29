/**
 * litedbmodel v2 SCP — what an application uses with the code `bc generate` writes.
 *
 *  1. The declaration: `Db`, the ONE `@leaf` catalog of what a generated statement runs on (`bc generate --from` reads it
 *     from this source).
 *  2. The call: `leafHandlers` / `leafHandlersAsync`, the leaves a generated module's `bind(leaves)` /
 *     `bindAsync(leaves)` consumes, and the context they run on — its pools, routing and transactions.
 *
 * Everything else under `src/scp` is internal and is not exported.
 */

// ── The declaration ──
export { Db, type _Pair, type _RowGroup } from './leaf-transport';
export type { ModelClassLike } from './decorator-adapter';
// The bc markers, so that a method needs one import.
export { behavior, leaf } from 'behavior-contracts';
export type { Int, Float } from 'behavior-contracts';

// ── The call ──
export { leafHandlers, leafHandlersAsync } from './leaves';
export type { LeafContext, AsyncLeafContext } from './leaves';
export { contextForDriver, contextForConnection, PooledAsyncContext, transaction, runWithPinnedAsyncConnection, currentPinnedAsyncConnection } from './exec-context';
export type {
  ExecutionContext,
  AsyncExecutionContext,
  SyncConnection,
  AsyncConnection,
  AsyncConnectionPool,
  PinnedTx,
  Rows,
  RunInfo,
  SqliteDriver,
  StatementIntent,
} from './exec-context';
export { configurePgDeboxTypeParsers, mysqlDeboxPoolOptions, pgConnectionPool, mysqlConnectionPool, pgPoolFactory, mysqlPoolFactory } from './makesql';
export { buildRoutingConfig } from './connection-routing';
export type { ConnectionConfig, RoutingConfig, ConnectionSetup, PoolCloser, PoolFactory } from './connection-routing';
export type { IsolationLevel, TransactionOptions } from './tx-options';
export { SqlFailure, LimitExceededError } from './errors';
export type { SqlFailureKind, LimitExceededContext } from './errors';
