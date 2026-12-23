/**
 * litedbmodel v2 SCP — the DBModel ActiveRecord ↔ SCP RUNTIME bridge (Phase F-2, epic #74, issue #105).
 *
 * The runtime glue that puts `DBModel`'s pooled execution on the Phase A-E substrate
 * (`exec-context.ts` / `connection-routing.ts` / `middleware.ts` / `tx-options.ts`). It owns two
 * concerns:
 *
 *  1. **Connection wiring** ({@link createRuntime}) — the pools of a driver → a {@link PooledAsyncContext} that
 *     routes over them. Every statement DBModel issues — a v1-built SELECT as much as a compiled write bundle —
 *     goes through this ONE ctx, so routing, middleware and an ambient transaction pin apply uniformly (the pin
 *     serves every statement of the tx's own database; a statement naming a DIFFERENT database is rejected).
 *
 *  2. **Write execution** ({@link executeWriteAsync}) — run a compiled write bundle's transaction plan
 *     on the writer, in the transaction DBModel has open.
 *
 * There is NO runtime read-compile here. A read whose SHAPE is fixed is declared on the `@behavior` /
 * `@leaf` authoring surface and lowered by `bc generate`; a read whose shape is only known per request
 * (`find({where:{age:{gt:x}}})`) runs the v1 imperative builder — compile-free — and reaches the DB
 * through the SAME ctx seam via `DBModel.execute`.
 *
 * The public API + README code are UNCHANGED: `DBModel`'s method signatures / return shapes are
 * identical; this module is an INTERNAL execution substrate.
 */

import 'reflect-metadata';
import { ConnectionRegistryBuilder, DEFAULT_CONNECTION, type ReaderWriterPools, type WriterStickyClock } from './connection-routing';
import { PooledAsyncContext } from './exec-context';
import type { SqlBundle } from './write-bundle';
import { executeTransactionAsync, type TransactionResult } from './makesql/tx';
import {
  compileCreateBundle,
  compileUpdateBundle,
  compileDeleteBundle,
  type ModelClassLike,
  type DeriveColumnsOptions,
} from './decorator-adapter';
import { renderPlaceholders } from './makesql/handler';
import type { Scope } from 'behavior-contracts/runtime';
import type { DialectName } from './dialect';

// ── 1. Connection wiring (the pools of a driver → PooledAsyncContext) ────────────────────────────

/** The assembled runtime context: the routed ctx and the dialect. */
export interface RuntimeContext {
  /**
   * The Phase A-E execution context (routing + middleware + tx-pinning) over real pools. This IS the
   * async read/write seam every statement funnels through — a v1-built SELECT via `DBModel.execute`,
   * a compiled write bundle via {@link executeWriteAsync}, and a generated read module via
   * `bindAsync(new AsyncSqlRuntime({ execAsync: ctx, dialect }))`.
   */
  readonly ctx: PooledAsyncContext;
  /** The compiled SQL dialect (`postgres` / `mysql`). */
  readonly dialect: DialectName;
}

/** The context that runs the statements of `DBModel` on `pools`. */
export function createRuntime(pools: ReaderWriterPools, dialect: DialectName, sticky: WriterStickyClock): RuntimeContext {
  const registry = new ConnectionRegistryBuilder().add(DEFAULT_CONNECTION, pools).build();
  return { ctx: new PooledAsyncContext({ registry, sticky }), dialect };
}

// ── 2. Write execution (bundle → executeTransactionAsync) ───────────────────────────────────────

/**
 * Run a write bundle's transaction plan on the writer, in the transaction the caller has open. The caller has decided that
 * the write may run (`DBModel._checkWriteAllowed`), so the write=tx guard of the plan does not decide it again.
 */
export function executeWriteAsync(
  bundle: SqlBundle,
  input: Scope,
  ctx: RuntimeContext,
): Promise<TransactionResult> {
  if (bundle.transaction === undefined) {
    throw new Error(`scp dbmodel-runtime: write bundle '${bundle.name}' carries no transaction plan`);
  }
  return executeTransactionAsync(ctx.ctx, bundle.transaction, input, ctx.dialect, { guard: false });
}

/**
 * Render a v1-built raw SQL string (with `?` placeholders) to the ctx dialect's placeholder form for
 * the escape-hatch seam path: `postgres` renumbers `?`→`$N` (string-literal-aware, via the SAME
 * `renderPlaceholders` the makesql render uses); `mysql` keeps `?`. v1's DBHandler did this `?`→`$N`
 * conversion on the imperative path — the SCP seam passes SQL verbatim to the driver, so the raw path
 * must renumber here to stay byte-equivalent. Phase F-2 (#105).
 */
export function renderRawSql(sql: string, dialect: DialectName): string {
  return renderPlaceholders(sql, dialect === 'postgres' ? 'postgres' : dialect === 'mysql' ? 'mysql' : 'sqlite');
}

// Re-export the write-bundle compilers so DBModel imports one module.
export { compileCreateBundle, compileUpdateBundle, compileDeleteBundle };
export type { ModelClassLike, DeriveColumnsOptions };
