/**
 * What a test calls on a context. The statement functions, for a test without a generated module: each runs inside
 * `withAmbientContext` on the context given here, as the caller of a generated function does it.
 */
import type { AsyncExecutionContext, ExecutionContext } from '../../src/scp/exec-context';
import {
  exec, execSync, query, querySync, queryWhere, queryWhereSync, statement,
  type DynamicWherePlan, type SqlStatement, type StatementOptions,
} from '../../src/scp/runtime';
import { withAmbientContext } from '../../src/scp/scope';

type Params = readonly unknown[];
type Dialect = StatementOptions['dialect'];
type Options = Omit<StatementOptions, 'dialect'>;

export type Statements = ReturnType<typeof statementsOn>;
export type SyncStatements = ReturnType<typeof syncStatementsOn>;

/** On a pooled context (PostgreSQL, MySQL). */
export const statementsOn = (ctx: AsyncExecutionContext, dialect: Dialect) => ({
  dialect,
  statement: (sql: string, options: Options = {}) => statement(sql, { ...options, dialect }),
  query: (prepared: SqlStatement, params: Params) => withAmbientContext(ctx, () => query(prepared, params)),
  queryWhere: (prepared: SqlStatement, params: Params, where: DynamicWherePlan) => withAmbientContext(ctx, () => queryWhere(prepared, params, where)),
  exec: (prepared: SqlStatement, params: Params) => withAmbientContext(ctx, () => exec(prepared, params)),
});

/** On a connection of SQLite. */
export const syncStatementsOn = (ctx: ExecutionContext, dialect: Dialect) => ({
  dialect,
  statement: (sql: string, options: Options = {}) => statement(sql, { ...options, dialect }),
  query: (prepared: SqlStatement, params: Params) => withAmbientContext(ctx, () => querySync(prepared, params)),
  queryWhere: (prepared: SqlStatement, params: Params, where: DynamicWherePlan) => withAmbientContext(ctx, () => queryWhereSync(prepared, params, where)),
  exec: (prepared: SqlStatement, params: Params) => withAmbientContext(ctx, () => execSync(prepared, params)),
});

/** The functions of a generated module, each called on `ctx`. */
export const callsOn = <M extends object>(ctx: ExecutionContext | AsyncExecutionContext, module: M): M =>
  Object.fromEntries(
    Object.entries(module).map(([name, call]) => [name, (...args: unknown[]) => withAmbientContext(ctx, () => (call as (...a: unknown[]) => unknown)(...args))]),
  ) as M;
