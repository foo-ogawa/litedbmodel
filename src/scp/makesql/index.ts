/**
 * litedbmodel v2 SCP — the dialect SQL builders and the composed statement (`makeSQL`, epic #43 / design #45).
 *
 * A query is a composition of `makeSQL` nodes; a subquery is a nested one in a param slot. Everything
 * (`= ANY`, LATERAL, UNNEST, cast, batch shapes) is TEXT inside `sql`.
 */

// Assembly core.
export {
  isMakeSQL,
  nestedMakeSQL,
  assembleMakeSQL,
} from './makesql';
export type { MakeSQL, SqlParam, AssembledSql } from './makesql';

// Dialect placeholder render.
export {
  renderPlaceholders,
} from './handler';
export type { Dialect } from './handler';

// Compile (WHERE / conditions / values).
export {
  compileWhere,
  formatterFor,
} from './compile';

// Compile (SELECT tail).
export { compileSelect } from './compile-select';
export type { SelectDesc } from './compile-select';

// Compile (CRUD).
export {
  builderFor,
  compileInsert,
  compileInsertMany,
  compileUpdateMany,
} from './compile-crud';
export type { InsertManyBuildOptions } from './compile-crud';

// Compile (relations).
export {
  compileSingleKeyUnlimited,
  compileSingleKeyLimited,
  compileCompositeKeyStaticUnlimited,
  compileCompositeKeyStaticLimited,
} from './compile-relation';
export type { RelationCompileBase } from './compile-relation';

// Single-JSON-param array/batch forms for MySQL 8 + SQLite (epic #43/#45) — the
// intentional deviation from v1's N-placeholder expansion (server-side JSON expansion).
export { inListPredicate, encodeJsonArrayParam } from './json-array';
export {
  mysqlInsertJson,
  sqliteInsertJson,
  mysqlUpdateManyJson,
  sqliteUpdateManyJson,
  mysqlJsonTableColumn,
  rowsHaveDbToken,
} from './json-batch';

// Write descriptor → makeSQL statement.
export {
  compileWriteNode,
  keysOfWhole,
} from './tx';

export type {
  TxParam,
  TxOp,
} from './tx';

// Pooled async executor factories (PG / MySQL) that turn the plan's concurrency into real parallel
// read-relation DB I/O behind the async seam (#40).
export { configurePgDeboxTypeParsers, mysqlDeboxPoolOptions, pgConnectionPool, mysqlConnectionPool, pgPoolFactory, mysqlPoolFactory } from './pool-executor';
export type { PgTypesLike, PgOwnedPoolLike, PgPoolClientLike, MysqlOwnedPoolLike, MysqlPoolConnLike, PgOwnedPoolWithEnd, MysqlOwnedPoolWithEnd, PgFactoryModuleLike } from './pool-executor';
