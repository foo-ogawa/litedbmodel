/**
 * litedbmodel v2 SCP — the decorator/metadata → SCP-restricted TS LOWERING EMITTER.
 *
 * This is the middle of the settled model (CLAUDE.md §1):
 *
 * ```
 * ORM user: decorated models + DECLARED endpoints (no SQL)      ← src/decorators.ts + ./endpoint
 *    ↓  emitBehaviorModule — THIS module
 * SCP-restricted TS: `@behavior static` methods calling the ONE `@leaf` catalog (`Db`), with the
 * dialect SQL already baked in by `makesql`
 *    ↓  bc generate --from
 * go / rust / py / php / ts native modules — bc wires the leaves automatically
 * ```
 *
 * ## It compiles nothing of its own
 *
 * Every artifact the emitter puts in the emitted source comes from an EXISTING aggregation point —
 * the emitter only RENDERS them as TypeScript:
 *
 *  | emitted thing                | comes from                                                      |
 *  |------------------------------|-----------------------------------------------------------------|
 *  | read SQL + param order       | `makesql/compile-select.compileSelect`                           |
 *  | WHERE text (whole / fragment)| `makesql/compile.compileWhere` → `DBConditions`                  |
 *  | static IN-list membership    | `makesql/json-array.inListPredicate` (PG `= ANY(?)`, #46)        |
 *  | write SQL + param order      | `makesql/tx.compileWriteNode` (INSERT/UPDATE/DELETE + batch)     |
 *  | relation batch SQL + keys    | `relation.compileRelationOp` (+ `parentKeyCols`/`targetKeyCols`) |
 *  | relation hard-limit guard    | `relation.relationGuard` (the compiled op's resolved cap)         |
 *  | row types                    | `makesql/outtype.deriveReadRow` over the model's `@column` SoT   |
 *  | column SQL types             | `decorator-adapter.deriveModelColumns` / `modelColumnResolver`   |
 *  | relation declarations        | `decorator-adapter.relationDeclOf`                               |
 *  | the statement's NAMED db     | `decorator-adapter.connectionOf` (a relation's: the op's own)     |
 *  | find hard-limit cap          | `limit-config.resolveFindHardLimit`                              |
 *  | the leaf catalog             | `leaf-transport.Db` (imported by the emitted module)             |
 *
 * ## How a parameter reaches the SQL
 *
 * The builders bind VALUES: they push whatever value a condition/port carried into `params` in the
 * exact order the `?`s appear. The emitter therefore hands them a {@link ParamRef} SENTINEL instead
 * of a value and reads the sentinels back out of `params` — so the emitted `params` array is the
 * builders' own binding order, with each slot rendered as the method parameter it stands for. A slot
 * that came back as a plain value (a QUERY view's own fragment params) renders as a literal.
 *
 * ## SKIP / dynamic WHERE (CLAUDE.md §2 — settled)
 *
 * A predicate declared `optional` is present-or-absent PER CALL, so the final SQL can only be
 * determined at execution time. A BOUNDED predicate is not — it is the same on every call — so it is
 * lowered into the static `sql` HERE, at emit time (native-clean), exactly as it is on a read that
 * declares no optional predicate at all. A read's WHERE therefore splits by that ONE property: the
 * bounded predicates ARE the emitted statement's WHERE, and only the ACTUALLY-optional ones accumulate
 * a plan — one `{skipped, sql, params}` FRAGMENT each, which the `executeSQL` leaf continues the static
 * WHERE with when it runs ({@link import('../leaves').assembleDynamicWhere}); the `?`→`$N` render
 * happens after that, on the final SQL. There is no intermediate IR vocabulary: a fragment is SQL text
 * + params + a SKIP FLAG (`skipped` = `param === null`). Every fragment is the SAME struct — never a
 * `cond`-to-null element — so the go/rust native-codegen emitters resolve the plan (a variant/nullable
 * array element is the one shape they reject).
 *
 * A read with NO optional predicate carries no plan at all. One statement, one plan holding exactly the
 * predicates that are optional.
 *
 * The plan also carries WHERE the clause goes, because the emitter is what put the WHERE there: a SKIP
 * read's `sql` port is the statement's HEAD (up to the end of its WHERE region) and the plan carries the
 * connector plus the `tail` text and its bound values, straight off the same
 * {@link import('../makesql/compile-select').SelectBundle} this read compiled. The leaf concatenates the
 * three pieces; it never scans the statement to find the boundary again — a scan that took a NESTED
 * statement's tail keyword for the outer one's (#198) and counted a QUOTED `?` the placeholder render
 * skips (#202).
 */

import type { PortableType } from 'behavior-contracts/runtime';
import { DBExists, DBSubquery, DBParentRef, type ColumnRef, type SubqueryCondition } from '../../DBValues';
import { putCondition, withDefaultFilter, defaultFilterFragment, type ConditionObject, type ConditionValue } from '../../DBConditions';
import type { ScopeFragment } from '../../drivers/types';
import { orderByColumns, selectedColumns } from '../makesql/stored-text';
import { compileSelect, type BoundCount, type SelectBundle, type SelectDesc } from '../makesql/compile-select';
import { compileWhere, formatterFor } from '../makesql/compile';
import { inListPredicate, tupleInPredicate } from '../makesql/json-array';
import { compileWriteNode } from '../makesql/tx';
import { deriveReadRow } from '../makesql/outtype';
import { keyArrayElemScalar, sqlTypeIsNotNull, sqlTypeToBcScalar, type BcScalar, type ColumnTypeResolver } from '../coltype';
import { compileRelationOp, parentKeyCols, relationGuard, targetKeyCols, type RelationDecl } from '../relation';
import { resolveFindHardLimit } from '../limit-config';
import {
  connectionOf,
  findFilterOf,
  deriveModelColumns,
  modelColumnResolver,
  relationDeclOf,
  tableNameOf,
  type DeriveColumnsOptions,
  type ModelClassLike,
} from '../decorator-adapter';
import { getPrimaryKey, getRelationMeta } from '../../decorators';
import type { DialectName } from '../dialect';
import { DirectLeaves, resultType, type BoundValue, type OptionalWhere, type RowCount, type RowsOf, type Statement } from './direct';
import type {
  ComparePredicate,
  CorrelationTerm,
  CreateEndpoint,
  CreateManyEndpoint,
  DeleteEndpoint,
  DeleteManyEndpoint,
  Endpoint,
  EndpointSet,
  ExistsPredicate,
  InPredicate,
  PageBound,
  Predicate,
  ReadEndpoint,
  RelationSelection,
  SubqueryPredicate,
  TupleInPredicate,
  UpdateEndpoint,
  UpdateManyEndpoint,
  ValueBinding,
} from './endpoint';

// ── the emit request / result ─────────────────────────────────────────────────────────────────

/** What to emit. */
export interface EmitSpec {
  /** The emitted class name — the `bc generate --behavior` argument. */
  readonly behavior: string;
  /** The dialect whose SQL is baked into the emitted source. */
  readonly dialect: DialectName;
  /**
   * The module specifier the emitted source imports `Db` from — the ONE `@leaf` catalog
   * (`src/scp/leaf-transport`). It must resolve FROM the emitted file's own location, because
   * `bc generate --from` type-checks the emitted source.
   */
  readonly leafImport: string;
  /**
   * How the emitted module reaches the runtime. `transport` hands every statement to the op-agnostic leaves of
   * `leafImport`; `direct` declares, per statement, the runtime function to call and how each column is read,
   * which `bc generate` 0.14 writes into the generated module.
   */
  readonly calls?: 'transport' | 'direct';
  /** The declared endpoints — one `@behavior static` method each, in declaration order. */
  readonly endpoints: EndpointSet;
  /** Model NAME → model class, for resolving a relation's target model (as `deriveRelationDecls` takes). */
  readonly models?: (modelName: string) => ModelClassLike;
  /** Per-column SQL-type overrides passed through to {@link deriveModelColumns}. */
  readonly columnOptions?: DeriveColumnsOptions;
}

/** One emitted endpoint's call contract — what a caller passes and what it gets back. */
export interface EmittedEndpoint {
  readonly name: string;
  /** The emitted method's parameters, in signature order (the generated module's input scope keys). */
  readonly params: readonly { readonly name: string; readonly type: string }[];
  /** The emitted method's declared return type. */
  readonly returnType: string;
  /**
   * The `findHardLimit` cap baked into this read's `LIMIT cap + 1` bounded fetch, when one was
   * configured and the endpoint declared no explicit limit. SCP has no throw, so the read boundary
   * enforces it post-fetch with {@link import('../limit-config').assertFindHardLimit} — the same
   * split the relation twin uses (`runRelationOp` throws off the op's baked `hardLimit`).
   */
  readonly findHardLimit?: number;
}

/** The emitter's output. */
export interface EmitResult {
  /** The SCP-restricted TypeScript source (what `bc generate --from` reads). */
  readonly source: string;
  /** Per-endpoint call contracts, in emission order. */
  readonly endpoints: readonly EmittedEndpoint[];
}

// ── parameter sentinels (what the builders bind instead of a value) ───────────────────────────

/**
 * A stand-in for a bound VALUE that renders as a TS expression in the emitted `params` array. The
 * builders treat it as an opaque scalar (it is not `null`, not an array, not a `DBToken`, not a
 * `DBConditions`), so every builder emits its ordinary single-`?` form and pushes this object into
 * `params` at exactly the slot the `?` occupies.
 */
class ParamRef {
  constructor(readonly expr: string) {}
}

/** The declared TS type of one emitted method parameter. */
interface ParamDecl {
  readonly name: string;
  readonly type: string;
}

// ── entry point ───────────────────────────────────────────────────────────────────────────────

/**
 * Lower a set of declared endpoints to SCP-restricted TypeScript. The result's `source` is ordinary
 * `tsc --strict` TypeScript (that is bc's authoring requirement) whose only imports are bc's
 * authoring markers and the library's ONE leaf catalog.
 */
export function emitBehaviorModule(spec: EmitSpec): EmitResult {
  const names = Object.keys(spec.endpoints);
  if (names.length === 0) throw new Error(`emit: behavior '${spec.behavior}' declares no endpoints`);
  const ctx = new EmitContext(spec);
  const methods = names.map((name) => ctx.method(name, spec.endpoints[name]));
  return { source: ctx.render(methods), endpoints: ctx.contracts };
}

// ── the emitter ───────────────────────────────────────────────────────────────────────────────

/** One emitted method: its signature + statement lines. */
interface Method {
  readonly name: string;
  readonly params: readonly ParamDecl[];
  readonly returnType: string;
  readonly lines: readonly string[];
  /** What the direct form declares of each call, by the binding that receives it. */
  readonly sites?: Readonly<Record<string, string>>;
}

class EmitContext {
  /** Emitted row interfaces, in declaration order (`name → body text`). */
  private readonly interfaces = new Map<string, string>();
  /** The per-endpoint call contracts, in emission order. */
  readonly contracts: EmittedEndpoint[] = [];
  /** The leaves of the direct form; absent for the transport form. */
  private readonly direct: DirectLeaves | undefined;

  constructor(private readonly spec: EmitSpec) {
    this.direct = spec.calls === 'direct' ? new DirectLeaves(spec.dialect) : undefined;
  }

  // ── model metadata (all of it from the decorator SoT) ───────────────────────────────────────

  private resolver(model: ModelClassLike): ColumnTypeResolver {
    const r = modelColumnResolver(model, this.spec.columnOptions);
    if (r === undefined) {
      throw new Error(
        `emit: model '${model.name}' declares no @column metadata — the emitter types every projection ` +
          `and every bound parameter from the column SoT (no-assume, no-fallback).`,
      );
    }
    return r;
  }

  /** The model's declared columns (`column → SQL type`) — the ONE type SoT. */
  private columnsOf(model: ModelClassLike): Readonly<Record<string, string>> {
    const table = tableNameOf(model);
    const cols = deriveModelColumns(model, this.spec.columnOptions)[table];
    if (cols === undefined) {
      throw new Error(`emit: model '${model.name}' declares no @column metadata (table '${table}')`);
    }
    return cols;
  }

  private sqlTypeOf(model: ModelClassLike, column: string): string {
    const t = this.columnsOf(model)[column];
    if (t === undefined) {
      throw new Error(
        `emit: model '${model.name}' has no @column '${column}' — a declared endpoint may only name ` +
          `columns the model declares (no-assume, no-fallback).`,
      );
    }
    return t;
  }

  /** The TS type a BOUND parameter carries for a column (the bc scalar of its declared SQL type). */
  private bindTypeOf(model: ModelClassLike, column: string): string {
    return tsScalar(sqlTypeToBcScalar(this.sqlTypeOf(model, column)));
  }

  /**
   * The TS type a WRITTEN value (a `values` / `set` binding, a batch record field) carries for a column:
   * the bound scalar, `| null` unless the declared column is `NOT NULL` — the SAME nullability the read
   * row uses (`deriveReadRow`: the declared constraint is the ONE authority), so a nullable column can
   * be written NULL.
   */
  private valueTypeOf(model: ModelClassLike, column: string): string {
    const base = this.bindTypeOf(model, column);
    return sqlTypeIsNotNull(this.sqlTypeOf(model, column)) ? base : `${base} | null`;
  }

  /**
   * The NAMED connection every statement of an endpoint declared over `model` runs on — read from the
   * model, the ONE authority ({@link connectionOf}), and handed to {@link execOptions} as its `db`
   * field. `{}` ⇒ the DEFAULT connection, which leaves a bounded read's option record unspelled
   * entirely (native-clean).
   *
   * A RELATION's child fetch does NOT come through here: its connection is the TARGET model's, which
   * `relationDeclOf` already resolved onto the compiled op (`RelationOp.connection`) — the emitter
   * consumes that rather than re-deriving it from a second model handle.
   */
  private dbOf(model: ModelClassLike): { readonly db?: string } {
    const db = connectionOf(model);
    return db !== undefined ? { db } : {};
  }

  // ── methods ────────────────────────────────────────────────────────────────────────────────

  method(name: string, endpoint: Endpoint): Method {
    assertIdentifier(name, `endpoint name '${name}'`);
    const m = this.lower(name, endpoint);
    const cap = endpoint.kind === 'read' ? this.bakedFindCap(endpoint) : null;
    this.contracts.push({
      name,
      params: m.params.map((p) => ({ name: p.name, type: p.type })),
      returnType: m.returnType,
      ...(cap !== null ? { findHardLimit: cap } : {}),
    });
    return m;
  }

  private lower(name: string, endpoint: Endpoint): Method {
    switch (endpoint.kind) {
      case 'read':
        return this.read(name, endpoint);
      case 'create':
      case 'update':
      case 'delete':
        return this.write(name, endpoint);
      case 'createMany':
      case 'updateMany':
      case 'deleteMany':
        return this.batch(name, endpoint);
    }
  }

  // ── READ ───────────────────────────────────────────────────────────────────────────────────

  /**
   * The `findHardLimit` cap this read bakes: the configured cap when the endpoint declares NO explicit
   * limit (an authored LIMIT governs — v1's skip rule; a BOUND limit is authored too, the author
   * declared that this endpoint is paged), else `null`. Read from the config SSoT
   * ({@link resolveFindHardLimit}) at EMIT time, exactly as the retired compile-time bake did.
   */
  private bakedFindCap(endpoint: ReadEndpoint): number | null {
    if (endpoint.limit !== undefined) return null;
    return resolveFindHardLimit();
  }

  /**
   * Lower ONE declared page position to the `compileSelect` tail. A static count passes straight
   * through and inlines as the literal it always was; a `{ param }` position declares an `Int` method
   * parameter and binds through the SAME tail as a {@link BoundCount} sentinel, so the paged and the
   * bounded read are one statement builder and one param list.
   *
   * A count is an `Int` by SQL's own definition of `LIMIT` / `OFFSET` — it names no model column, so
   * there is no column type to resolve it from.
   */
  private page(p: PageBound | undefined, params: ParamDecl[]): number | BoundCount | undefined {
    if (p === undefined || typeof p === 'number') return p;
    assertIdentifier(p.param, `parameter '${p.param}'`);
    params.push({ name: p.param, type: tsScalar('int') });
    return { bind: new ParamRef(p.param) };
  }

  private read(name: string, endpoint: ReadEndpoint): Method {
    const model = endpoint.model;
    const resolve = this.resolver(model);
    const baseTable = tableNameOf(model);
    // A QUERY view-model reads from the derived CTE alias; the projection types resolve against the
    // model's declared columns either way (the CTE projects the model's own columns).
    const alias = endpoint.view?.alias ?? 'derived';
    const table = endpoint.view !== undefined ? alias : baseTable;
    const projection = endpoint.select ?? Object.keys(this.columnsOf(model));
    const readResolve: ColumnTypeResolver =
      endpoint.view !== undefined ? (t, c) => resolve(t === alias ? baseTable : t, c) : resolve;

    const cap = this.bakedFindCap(endpoint);
    const where = endpoint.where ?? [];
    // CLAUDE.md §2: the WHERE splits by ONE property — a BOUNDED predicate is lowered into the static
    // statement below, only an ACTUALLY-optional one accumulates a plan the leaf assembles per call.
    const optional = where.filter(isOptional);

    const params: ParamDecl[] = [];
    for (const p of where) this.declareWhereParams(model, p, params);
    // The page tail binds AFTER the WHERE — the order its `?`s occupy in the finished statement, and
    // therefore the order the parameters are declared in.
    const limit = this.page(endpoint.limit ?? (cap !== null ? cap + 1 : undefined), params);
    const offset = this.page(endpoint.offset, params);

    const compiled = compileSelect({
      dialect: this.spec.dialect,
      tableName: table,
      select: selectedColumns(this.spec.dialect, table, projection, readResolve).join(', '),
      // The BOUNDED predicates — this read's static WHERE, whatever else it declares. (An all-optional
      // read compiles an EMPTY condition set, which is the same no-WHERE statement it always was.)
      // AND the model's default filter (`@model({ filter })`), as every v1 `find` does.
      conditions: withDefaultFilter(this.conditions(model, where.filter((p) => !isOptional(p)), endpoint.view !== undefined), findFilterOf(model, this.spec.dialect)),
      ...(endpoint.view !== undefined ? { cte: cteOf(endpoint.view) } : {}),
      ...(endpoint.order !== undefined ? { order: orderByColumns(this.spec.dialect, table, projection, endpoint.order, readResolve) } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(endpoint.lock === 'update' ? { forUpdate: true } : endpoint.lock === 'share' ? { forShare: true } : {}),
    } satisfies SelectDesc);

    // A SKIP read hands the leaf the statement's HEAD (up to the end of its WHERE region) and puts the
    // rest — the connector, the tail text and the tail's own bound values — in the plan, so the leaf
    // CONCATENATES instead of scanning the finished statement for the boundary (#198 / #202). The split
    // comes from the builder that created the boundary (`compileSelect`), never from re-reading its
    // output. A read with no optional predicate carries no plan and therefore the WHOLE statement.
    const statement: Statement = {
      ...(optional.length === 0
        ? { sql: compiled.sql, values: boundValues(compiled.params, params) }
        : { sql: compiled.head, values: boundValues(compiled.headParams, params), where: this.optionalWhere(model, optional, compiled, params) }),
      ...this.dbOf(model),
    };

    const rowObj = objOf(deriveReadRow(table, projection, readResolve, `endpoint '${name}'`).outType, name);
    const selections = normalizeSelections(endpoint.with ?? []);

    const fresh = freshNames(params.map((p) => p.name));
    const count = this.readCount(endpoint);
    const rows = (type: string): RowsOf => ({ type, count, columns: projection.map((c) => ({ name: c, sqlType: readResolve(table, c) })) });
    if (selections.length === 0) {
      const rowType = this.declareInterface(`${cap1(name)}Row`, rowObj);
      return this.single(name, params, statement, rows(rowType), fresh);
    }

    // Relation graph: parents → (pluck → child executeSQL → group)*, ONE query per level (N+1-free).
    const lines: string[] = [];
    const sites: Record<string, string> = {};
    const parentVar = fresh(this.direct === undefined ? 'rows' : identifierOf(table));
    const own = this.direct === undefined ? 'WireValue' : this.declareInterface(`${cap1(name)}RowColumns`, rowObj);
    const parentType = this.direct === undefined ? 'WireValue[]' : resultType(own, count);
    lines.push(`const ${parentVar}: ${parentType} = ${this.fetch(name, statement, rows(own), parentVar, sites)};`);
    const graph = this.relations({
      model, parents: { expr: parentVar, type: parentType }, obj: rowObj, count, selections, lines, sites, fresh, at: `endpoint '${name}'`,
      unique: endpoint.view === undefined, base: name, final: `${cap1(name)}Row`,
    });
    lines.push(`return ${graph.expr};`);
    return { name, params, returnType: this.direct === undefined ? graph.type : resultType(`${cap1(name)}Row`, count), lines, sites };
  }

  /**
   * The DYNAMIC WHERE plan expression: ONE fragment per OPTIONAL predicate — never a bounded one, which
   * is already in the static statement (CLAUDE.md §2) — every fragment the SAME struct
   * `{skipped, sql, params}`, with `sql`/`params` from the SAME `compileWhere` that produces a bounded
   * WHERE and `skipped` the per-call SKIP decision carried as DATA (`param === null`). That is the whole
   * fragment vocabulary (SQL + params + a SKIP flag). The array is HOMOGENEOUS — never a `cond`-to-null
   * element — so the go/rust native-codegen emitters resolve it (a variant/nullable array element is the
   * one shape they reject); the `executeSQL` leaf drops the `skipped` fragments at run and continues the
   * static WHERE with the survivors.
   *
   * The plan also carries what FINISHES the statement, taken straight off the bundle this same read
   * compiled ({@link import('../makesql/compile-select').SelectBundle}): `lead` — the connector the first
   * survivor joins with, which is `AND` exactly when the builder emitted a static WHERE — and `tail` /
   * `tailParams`, the text and bound values that follow the WHERE region. The leaf then concatenates
   * `head` + clause + `tail`; nothing on the run side has to find the boundary again, which is what a
   * lexical scan got wrong on a nested statement (#198) and on a quoted `?` (#202).
   */
  private optionalWhere(model: ModelClassLike, optional: readonly OptionalPredicate[], compiled: SelectBundle, params: readonly ParamDecl[]): OptionalWhere {
    return {
      frags: optional.map((p) => {
        const w = compileWhere(this.conditions(model, [p]), this.spec.dialect);
        return { param: p.param, sql: w.sql, values: boundValues(w.params, params) };
      }),
      lead: compiled.lead,
      tail: compiled.tail,
      tailValues: boundValues(compiled.tailParams, params),
    };
  }

  /**
   * How many rows a read gives: none or one when it is limited to one, or when a predicate that is always
   * applied fixes every column of the model's primary key. A view's rows need not be unique by that key.
   */
  private readCount(endpoint: ReadEndpoint): RowCount {
    if (this.direct === undefined) return 'many';
    if (endpoint.limit === 1) return 'optional';
    return endpoint.view === undefined && this.fixesPrimaryKey(endpoint.model, endpoint.where ?? []) ? 'optional' : 'many';
  }

  private fixesPrimaryKey(model: ModelClassLike, where: readonly Predicate[]): boolean {
    const key = getPrimaryKey(model);
    const fixed = new Set(where.flatMap((p) => ((p.kind === undefined || p.kind === 'compare') && p.op === 'eq' && p.optional !== true ? [p.column] : [])));
    return key.declared && key.columns.every((column) => fixed.has(column));
  }

  /** The call that fetches a statement's rows, and what the direct form declares of it. */
  private fetch(base: string, statement: Statement, rows: RowsOf, binding: string, sites: Record<string, string>): string {
    if (this.direct === undefined) return transportCall(statement);
    const { call, site } = this.direct.rows(base, statement, rows);
    sites[binding] = site;
    return call;
  }

  /** A method of ONE statement, whose rows are its result. */
  private single(name: string, params: readonly ParamDecl[], statement: Statement, rows: RowsOf, fresh: (base: string) => string): Method {
    if (this.direct !== undefined) {
      const sites: Record<string, string> = {};
      const call = this.fetch(name, statement, rows, 'return', sites);
      return { name, params, returnType: resultType(rows.type, rows.count), lines: [`return ${call};`], sites };
    }
    const out = fresh('rows');
    return { name, params, returnType: `${rows.type}[]`, lines: [`const ${out}: ${rows.type}[] = ${transportCall(statement)} as ${rows.type}[];`, `return ${out};`] };
  }

  /**
   * Emit ONE relation LEVEL: for each selected relation, take the keys of the parents, run the ONE batched
   * child SELECT (`compileRelationOp`'s static SQL) and give each parent its children. A nested selection
   * recurses FIRST, so a grandchild level is grouped into its own parent before that parent is grouped into
   * ours (one query per depth — never one per parent).
   */
  private relations(level: RelationLevel): { obj: Record<string, PortableType>; expr: string; type: string } {
    const { model, selections, lines, sites, fresh, at } = level;
    let parents = level.parents;
    const obj: Record<string, PortableType> = { ...level.obj };
    selections.forEach((sel, i) => {
      const { decl, targetModel } = this.relationDecl(model, sel.name, at);
      const resolve = this.resolver(targetModel);
      const op = compileRelationOp(decl, resolve);
      const key = parentKeyCols(op);
      // The key set and the grouping both read the parent row by these columns: one the read does not
      // select would be read as NULL, and every parent would answer an empty relation.
      const unselected = key.filter((c) => !Object.hasOwn(level.obj, c));
      if (unselected.length > 0) {
        throw new Error(
          `emit: ${at}: relation '${sel.name}' is keyed by ${unselected.map(quote).join(', ')}, ` +
            `which the read does not select — add it to \`select\``,
        );
      }
      const keysVar = fresh(`${sel.name}Keys`);
      const keyType = this.keyTypeOf(model, key);
      const keys = this.direct === undefined ? `Db.pluck(${parents.expr}, ${jsonArray(key)})` : this.direct.keys(`${level.base}_${sel.name}Keys`, parents, key, keyType);
      lines.push(`const ${keysVar}: ${this.direct === undefined ? 'WireValue' : keyType}[] = ${keys};`);
      // The runaway guard the compiled op resolved (`hasManyHardLimit` / the per-relation override) rides on
      // the child fetch: the RAW child rows are only counted there, before they are given to their parents.
      const guard = relationGuard(op);
      const statement: Statement = {
        sql: op.sql,
        values: [{ expr: keysVar, type: `${keyType}[]` }, ...boundValues(op.conditionParams ?? [], [])],
        // CROSS-DB (V0 R1): the batch runs on the TARGET model's connection, which `relationDeclOf` already
        // resolved onto the compiled op, never on the parent's.
        ...(op.connection !== undefined ? { db: op.connection } : {}),
        ...(guard !== null ? { guard } : {}),
      };
      const childAt = `${at} relation '${sel.name}'`;
      let childObj = objOf(deriveReadRow(decl.targetTable, decl.select, resolve, childAt).outType, childAt);
      const childName = cap1(`${level.final}_${sel.name}`);
      const ownType = (own: string): string => (this.direct === undefined ? 'WireValue' : this.declareInterface(own, childObj));
      const rowType = ownType(sel.with.length > 0 ? `${childName}Columns` : childName);
      const childVar = fresh(sel.name);
      const columns = decl.select.map((c) => ({ name: c, sqlType: resolve(decl.targetTable, c) }));
      lines.push(`const ${childVar}: ${rowType}[] = ${this.fetch(`${level.base}_${sel.name}`, statement, { type: rowType, count: 'many', columns }, childVar, sites)};`);
      let children = { expr: childVar, type: `${rowType}[]` };
      if (sel.with.length > 0) {
        const nested = this.relations({
          ...level, model: targetModel, parents: children, obj: childObj, count: 'many', selections: normalizeSelections(sel.with),
          at: `${at}.${sel.name}`, unique: true, base: `${level.base}_${sel.name}`, final: childName, nested: true,
        });
        childObj = nested.obj;
        children = nested;
      }
      const single = decl.kind !== 'hasMany';
      obj[sel.name] = single ? { opt: { obj: childObj } } : { arr: { obj: childObj } };
      const graphVar = fresh(`${sel.name}Graph`);
      const last = i === selections.length - 1;
      if (this.direct === undefined) {
        const call = `Db.group(${parents.expr}, ${children.expr}, ${jsonArray(key)}, ${jsonArray(targetKeyCols(op))}, ${quote(sel.name)}, ${single})`;
        // The terminal binding is the SINGLE de-box point: the annotation is what bc reads, the one
        // assertion is what narrows the opaque wire value for tsc.
        const type = last && level.nested !== true ? this.declareInterface(level.final, obj) : 'WireValue';
        lines.push(`const ${graphVar}: ${type}[] = ${call}${type === 'WireValue' ? '' : ` as ${type}[]`};`);
        parents = { expr: graphVar, type: `${type}[]` };
        return;
      }
      const type = resultType(this.declareInterface(last ? level.final : `${level.final}With${i + 1}`, obj), level.count);
      const foreign = targetKeyCols(op);
      lines.push(`const ${graphVar}: ${type} = ${this.direct.attach(`${level.base}_${sel.name}Graph`, { parents, children, key, foreign, field: sel.name, single, type })};`);
      if (level.unique && decl.kind !== 'belongsTo' && coversPrimaryKey(model, key)) sites[graphVar] = '{ unique: true }';
      parents = { expr: graphVar, type };
    });
    return { obj, ...parents };
  }

  /** The TS type of one key of a relation: the parent's column, or the tuple of its columns. */
  private keyTypeOf(model: ModelClassLike, columns: readonly string[]): string {
    const types = [...new Set(columns.map((c) => tsScalar(keyArrayElemScalar(this.sqlTypeOf(model, c)))))];
    if (columns.length === 1) return types[0];
    return `${types.length === 1 ? types[0] : `(${types.join(' | ')})`}[]`;
  }

  /** The model's `@hasMany`/`@belongsTo`/`@hasOne` declaration for `name` (the decorator SoT). */
  private relationDecl(model: ModelClassLike, name: string, at: string): { decl: RelationDecl; targetModel: ModelClassLike } {
    const rel = getRelationMeta(model).find((r) => r.propertyKey === name);
    if (rel === undefined) {
      throw new Error(`emit: ${at}: model '${model.name}' declares no relation '${name}' (@hasMany/@belongsTo/@hasOne)`);
    }
    const models = this.spec.models;
    if (models === undefined) {
      throw new Error(`emit: ${at}: relation '${name}' needs the model registry (EmitSpec.models) to resolve its target model`);
    }
    return relationDeclOf(rel, models, this.spec.dialect);
  }

  // ── WRITE (single-row INSERT / UPDATE / DELETE) ─────────────────────────────────────────────

  private write(name: string, endpoint: CreateEndpoint | UpdateEndpoint | DeleteEndpoint): Method {
    const model = endpoint.model;
    const table = tableNameOf(model);
    const params: ParamDecl[] = [];
    const returning = endpoint.returning;
    const ports: Record<string, unknown> = { table };
    this.returningPorts(model, returning, ports);

    let component: 'Insert' | 'Update' | 'Delete';
    if (endpoint.kind === 'create') {
      component = 'Insert';
      this.valuePorts(model, endpoint.values, 'values', ports, params);
      if (endpoint.onConflict !== undefined) {
        ports.onConflict = endpoint.onConflict.join(', ');
        ports.onConflictAction = endpoint.onConflictAction ?? 'update';
      }
    } else if (endpoint.kind === 'update') {
      component = 'Update';
      this.valuePorts(model, endpoint.set, 'set', ports, params);
      ports.where = this.wherePort(model, endpoint.where, params, `endpoint '${name}'`);
      ports.scope = this.scopeOf(model);
    } else {
      component = 'Delete';
      ports.where = this.wherePort(model, endpoint.where, params, `endpoint '${name}'`);
      ports.scope = this.scopeOf(model);
    }

    const op = compileWriteNode({ component, ports } as Parameters<typeof compileWriteNode>[0], this.spec.dialect, this.resolver(model));
    const insert = endpoint.kind === 'create' && endpoint.onConflictAction !== 'ignore';
    const count = insert ? 'one' : endpoint.kind === 'create' || this.fixesPrimaryKey(model, endpoint.where) ? 'optional' : 'many';
    return this.written(name, model, params, op.sql, op.params, returning, count);
  }

  /**
   * A method of ONE write. An insert writes one row unless a conflict may skip it; an update or a delete that
   * fixes the primary key, at most one; every other write, as many as it does.
   */
  private written(name: string, model: ModelClassLike, params: readonly ParamDecl[], sql: string, slots: readonly unknown[], returning: readonly string[] | undefined, count: RowCount): Method {
    const statement: Statement = { sql, values: boundValues(slots, params), ...this.dbOf(model), write: { returning: returning !== undefined } };
    const type = this.writeRowType(name, model, returning);
    if (this.direct !== undefined && returning === undefined) {
      const { call, site } = this.direct.summary(name, statement, type);
      return { name, params, returnType: type, lines: [`return ${call};`], sites: { return: site } };
    }
    const columns = (returning ?? []).map((c) => ({ name: c, sqlType: this.sqlTypeOf(model, c) }));
    return this.single(name, params, statement, { type, count, columns }, freshNames(params.map((p) => p.name)));
  }

  /**
   * The model's default filter as the write compiler's `scope` port: the SAME group a read ANDs
   * (`withDefaultFilter`), compiled for this dialect and for the table alias the statement gives it.
   * Every write that addresses existing rows (update / delete / updateMany / deleteMany) carries it.
   */
  private scopeOf(model: ModelClassLike): ScopeFragment {
    const dialect = this.spec.dialect;
    return (qualifier) => defaultFilterFragment(findFilterOf(model, dialect, qualifier), formatterFor(dialect));
  }

  /** Declare the `<family>.<column>` ports for a VALUES / SET list, binding each to a method parameter. */
  private valuePorts(
    model: ModelClassLike,
    bindings: readonly ValueBinding[],
    family: 'values' | 'set',
    ports: Record<string, unknown>,
    params: ParamDecl[],
  ): void {
    if (bindings.length === 0) throw new Error(`emit: a write needs at least one '${family}' binding`);
    for (const b of bindings) {
      assertIdentifier(b.param, `parameter '${b.param}'`);
      params.push({ name: b.param, type: this.valueTypeOf(model, b.column) });
      ports[`${family}.${b.column}`] = new ParamRef(b.param);
    }
  }

  /**
   * The write path's `where` port — the `{arr:[…]}` Expression-IR member list `compileWriteNode`
   * lowers (`lowerWherePort`). Only that compiler's declared vocabulary is lowerable there; anything
   * else is a loud reject rather than a second WHERE compiler.
   */
  private wherePort(model: ModelClassLike, where: readonly Predicate[], params: ParamDecl[], at: string): unknown {
    if (where.length === 0) throw new Error(`emit: ${at}: an UPDATE / DELETE endpoint must declare a WHERE`);
    const members = where.map((p) => {
      if (p.kind === 'isNull') return { eq: [{ ref: [p.column] }, null] };
      if (p.kind === 'isNotNull') return { ne: [{ ref: [p.column] }, null] };
      if (p.kind !== undefined && p.kind !== 'compare') {
        throw new Error(
          `emit: ${at}: the write compiler's WHERE vocabulary is eq/ne/lt/le/gt/ge and IS [NOT] NULL ` +
            `(compileWriteNode.lowerWhereMember) — '${p.kind}' is not lowerable on a write.`,
        );
      }
      const cmp = p as ComparePredicate;
      if (cmp.optional === true) {
        throw new Error(`emit: ${at}: a SKIP (optional) predicate is a READ construct — a write's WHERE is fixed.`);
      }
      if (cmp.op === 'like') throw new Error(`emit: ${at}: LIKE is not part of the write compiler's WHERE vocabulary`);
      assertIdentifier(cmp.param, `parameter '${cmp.param}'`);
      params.push({ name: cmp.param, type: this.bindTypeOf(model, cmp.column) });
      return { [cmp.op]: [{ ref: [cmp.column] }, new ParamRef(cmp.param)] };
    });
    return { arr: members };
  }

  // ── BATCH writes ───────────────────────────────────────────────────────────────────────────

  private batch(name: string, endpoint: CreateManyEndpoint | UpdateManyEndpoint | DeleteManyEndpoint): Method {
    if (endpoint.kind === 'deleteMany') return this.deleteMany(name, endpoint);
    const model = endpoint.model;
    assertIdentifier(endpoint.param, `parameter '${endpoint.param}'`);
    const pg = this.spec.dialect === 'postgres';
    const params: ParamDecl[] = [];
    const ports: Record<string, unknown> = { table: tableNameOf(model), batch: 'true' };
    this.returningPorts(model, endpoint.returning, ports);

    // The bind SHAPE is the builder's own: PG's `UNNEST(?::t[], …)` binds ONE ARRAY PER COLUMN, so each
    // column gets its own array parameter; MySQL/SQLite expand ONE record-array JSON param server-side.
    const columnParam = (column: string): ParamRef => {
      if (!pg) return new ParamRef(endpoint.param);
      const p = `${endpoint.param}_${column}`;
      params.push({ name: p, type: `(${this.valueTypeOf(model, column)})[]` });
      return new ParamRef(p);
    };

    const columns = endpoint.kind === 'createMany' ? endpoint.columns : [...endpoint.keyColumns, ...endpoint.columns];
    if (endpoint.kind === 'createMany') {
      for (const c of endpoint.columns) ports[`values.${c}`] = columnParam(c);
      if (endpoint.onConflict !== undefined) {
        ports.onConflict = endpoint.onConflict.join(', ');
        ports.onConflictAction = endpoint.onConflictAction ?? 'update';
      }
    } else {
      for (const c of endpoint.keyColumns) ports[`key.${c}`] = columnParam(c);
      for (const c of endpoint.columns) ports[`set.${c}`] = columnParam(c);
      ports.scope = this.scopeOf(model);
    }
    if (!pg) params.push({ name: endpoint.param, type: `${this.recordType(name, model, columns)}[]` });

    const component = endpoint.kind === 'createMany' ? 'Insert' : 'Update';
    const op = compileWriteNode({ component, ports } as Parameters<typeof compileWriteNode>[0], this.spec.dialect, this.resolver(model));
    const slots = op.params.map((p) => (isBatchRowsMarker(p) ? new ParamRef(endpoint.param) : p));
    return this.written(name, model, params, op.sql, slots, endpoint.returning, 'many');
  }

  /**
   * `deleteMany` — a key-set DELETE. Its WHERE is the `in` member of the write compiler's own WHERE
   * vocabulary, which lowers to the SAME static single-param membership predicate a read IN-list uses
   * (`json-array.inListPredicate`) — so the statement text, the RETURNING tail and the mysql pk hint
   * all come from `compileWriteNode`, not from here.
   */
  private deleteMany(name: string, endpoint: DeleteManyEndpoint): Method {
    const model = endpoint.model;
    assertIdentifier(endpoint.param, `parameter '${endpoint.param}'`);
    const params: ParamDecl[] = [{ name: endpoint.param, type: `${this.bindTypeOf(model, endpoint.keyColumn)}[]` }];
    const ports: Record<string, unknown> = {
      table: tableNameOf(model),
      where: { arr: [{ in: [{ ref: [endpoint.keyColumn] }, new ParamRef(endpoint.param)] }] },
      scope: this.scopeOf(model),
    };
    this.returningPorts(model, endpoint.returning, ports);
    const op = compileWriteNode({ component: 'Delete', ports } as Parameters<typeof compileWriteNode>[0], this.spec.dialect, this.resolver(model));
    return this.written(name, model, params, op.sql, op.params, endpoint.returning, 'many');
  }

  /**
   * Declare the `returning` + `pk` ports a RETURNING write needs. The key is the model's DECLARATION
   * (`@column({ primaryKey, autoIncrement })`) — a dialect with no native RETURNING recovers the
   * written rows from it. ONE place, shared by the single-row and batch write paths.
   */
  private returningPorts(model: ModelClassLike, returning: readonly string[] | undefined, ports: Record<string, unknown>): void {
    if (returning === undefined) return;
    ports.returning = selectedColumns(this.spec.dialect, tableNameOf(model), returning, this.resolver(model)).join(', ');
    const pkey = getPrimaryKey(model);
    ports.pk = pkey.columns.join(',');
    if (pkey.autoInc !== null) ports.autoInc = pkey.autoInc;
  }

  /** A write's row type: the uniform transport summary, or the declared RETURNING projection. */
  private writeRowType(name: string, model: ModelClassLike, returning: readonly string[] | undefined): string {
    if (returning === undefined) return this.writeSummaryType();
    return this.declareInterface(
      `${cap1(name)}Row`,
      objOf(deriveReadRow(tableNameOf(model), returning, this.resolver(model), `endpoint '${name}' RETURNING`).outType, name),
    );
  }

  /** The record type a MySQL/SQLite batch write's JSON param carries (one field per bound column). */
  private recordType(name: string, model: ModelClassLike, columns: readonly string[]): string {
    const obj: Record<string, PortableType> = {};
    for (const c of columns) {
      const scalar = sqlTypeToBcScalar(this.sqlTypeOf(model, c));
      obj[c] = sqlTypeIsNotNull(this.sqlTypeOf(model, c)) ? scalar : { opt: scalar };
    }
    return this.declareInterface(`${cap1(name)}Record`, obj);
  }

  // ── WHERE → the builders' ConditionObject ──────────────────────────────────────────────────

  /** Declare the method parameters ONE predicate contributes (in declaration order). */
  private declareWhereParams(model: ModelClassLike, p: Predicate, params: ParamDecl[]): void {
    if (p.kind === 'exists' || p.kind === 'subquery') {
      for (const m of p.match) {
        if (m.param === undefined) continue;
        assertIdentifier(m.param, `parameter '${m.param}'`);
        params.push({ name: m.param, type: this.bindTypeOf(p.model, m.column) });
      }
      return;
    }
    if (p.kind === 'tupleIn') {
      params.push(...this.tupleInParams(model, p));
      return;
    }
    if (!isParameterised(p)) return; // IS [NOT] NULL binds nothing
    assertIdentifier(p.param, `parameter '${p.param}'`);
    const base = this.bindTypeOf(model, p.column);
    const type = p.kind === 'in' ? `${base}[]` : base;
    params.push({ name: p.param, type: p.optional === true ? `${type} | null` : type });
  }

  /**
   * Build the `ConditionObject` the surviving compilers consume. Every member is v1 condition
   * vocabulary — a bare column key (equality / IS NULL), a custom-operator key carrying its own `?`
   * (the comparison + membership forms), or a `DBExists` / `DBSubquery` token — so the WHERE text is
   * produced by `DBConditions` exactly as the imperative path produces it.
   */
  private conditions(model: ModelClassLike, where: readonly Predicate[], fromQuery = false): ConditionObject {
    const out: ConditionObject = {};
    // The condition object is keyed BY THE SQL FRAGMENT; `putCondition` keeps a repeat as its own AND member.
    const put = (key: string, value: ConditionValue): void => putCondition(out, key, value);
    for (const p of where) {
      if (p.kind === 'isNull') {
        put(p.column, null);
        continue;
      }
      if (p.kind === 'isNotNull') {
        put(`${p.column} IS NOT NULL`, true);
        continue;
      }
      if (p.kind === 'exists') {
        put('__exists__', new DBExists(tableNameOf(p.model), this.correlation(p, model), p.not === true) as unknown as ConditionValue);
        continue;
      }
      if (p.kind === 'subquery') {
        const parentTable = tableNameOf(model);
        const sub = new DBSubquery(
          p.columns.map((c) => ({ tableName: parentTable, columnName: c })),
          tableNameOf(p.model),
          p.select.map((c) => ({ tableName: tableNameOf(p.model), columnName: c })),
          this.correlation(p, model),
          p.not === true ? 'NOT IN' : 'IN',
        );
        put('__subquery__', sub as unknown as ConditionValue);
        continue;
      }
      if (p.kind === 'in') {
        put(inListPredicate(this.spec.dialect, p.column, this.sqlTypeOf(model, p.column)), new ParamRef(p.param) as unknown as ConditionValue);
        continue;
      }
      if (p.kind === 'tupleIn') {
        // The predicate carries its own `?`s (one per array param on PG, one JSON param elsewhere), so
        // it rides `DBConditions`' custom-operator route: the value list fills them positionally.
        put(
          tupleInPredicate(this.spec.dialect, tableNameOf(model), p.columns, p.columns.map((c) => this.sqlTypeOf(model, c)), fromQuery),
          this.tupleInParams(model, p).map((d) => new ParamRef(d.name)) as unknown as ConditionValue,
        );
        continue;
      }
      const cmp = p as ComparePredicate;
      const ref = new ParamRef(cmp.param) as unknown as ConditionValue;
      if (cmp.op === 'eq') put(cmp.column, ref);
      else put(`${cmp.column} ${SQL_OPS[cmp.op]} ?`, ref);
    }
    return out;
  }

  /**
   * A composite `tupleIn`'s parameters, in bind order — the ONE derivation both the signature and the
   * condition value consume. PostgreSQL's `UNNEST(?::T1, ?::T2)` binds ONE ARRAY PER KEY COLUMN;
   * MySQL / SQLite bind ONE JSON array of tuples.
   */
  private tupleInParams(model: ModelClassLike, p: TupleInPredicate): ParamDecl[] {
    assertIdentifier(p.param, `parameter '${p.param}'`);
    if (p.columns.length < 2) {
      throw new Error(`emit: a 'tupleIn' predicate needs at least two key columns (got ${p.columns.length}) — use 'in' for a single column`);
    }
    if (this.spec.dialect === 'postgres') {
      return p.columns.map((c) => ({ name: `${p.param}_${c}`, type: `${this.bindTypeOf(model, c)}[]` }));
    }
    const elements = [...new Set(p.columns.map((c) => this.bindTypeOf(model, c)))];
    const element = elements.length === 1 ? elements[0] : `(${elements.join(' | ')})`;
    return [{ name: p.param, type: `${element}[][]` }];
  }

  /** The subquery / EXISTS correlation terms: a parent-column ref (`parentRef` sugar) or a bound param. */
  private correlation(p: ExistsPredicate | SubqueryPredicate, parent: ModelClassLike): SubqueryCondition[] {
    const subTable = tableNameOf(p.model);
    const parentTable = tableNameOf(parent);
    return p.match.map((m: CorrelationTerm) => {
      const column: ColumnRef = { tableName: subTable, columnName: m.column };
      // Fail closed on an unknown column on either side (the correlation must name declared columns).
      this.sqlTypeOf(p.model, m.column);
      if (m.parentColumn !== undefined) {
        this.sqlTypeOf(parent, m.parentColumn);
        return { column, value: new DBParentRef({ tableName: parentTable, columnName: m.parentColumn }) };
      }
      return { column, value: new ParamRef(m.param as string) };
    });
  }

  // ── type declarations ──────────────────────────────────────────────────────────────────────

  /** The uniform non-RETURNING write summary the `executeSQL` transport returns. */
  private writeSummaryType(): string {
    return this.declareInterface('WriteSummary', { changes: 'int', lastInsertRowid: 'int' });
  }

  /** Declare (or reuse) a row interface. Two declarations of the same name must be structurally equal. */
  private declareInterface(name: string, obj: Record<string, PortableType>): string {
    const body = Object.entries(obj)
      .map(([k, t]) => `  ${propName(k)}: ${this.tsType(t, `${name}_${k}`)};`)
      .join('\n');
    const existing = this.interfaces.get(name);
    if (existing !== undefined && existing !== body) {
      throw new Error(`emit: two different row shapes both want the interface name '${name}'`);
    }
    this.interfaces.set(name, body);
    return name;
  }

  /** A `PortableType` → its TS type text, declaring a nested interface for an embedded object. */
  private tsType(t: PortableType, nameHint: string): string {
    if (typeof t === 'string') return tsScalar(t as BcScalar);
    if ('opt' in t) return `${this.tsType(t.opt as PortableType, nameHint)} | null`;
    if ('arr' in t) return `${this.tsType(t.arr as PortableType, nameHint)}[]`;
    if ('obj' in t) return this.declareInterface(cap1(nameHint), t.obj as Record<string, PortableType>);
    throw new Error(`emit: portable type ${JSON.stringify(t)} has no TS rendering`);
  }

  // ── module rendering ───────────────────────────────────────────────────────────────────────

  render(methods: readonly Method[]): string {
    const leaves = this.direct === undefined ? [] : [...this.direct.constants(), '', this.direct.render(), ''];
    // The reader tables name functions, some of which are spelled like a type.
    const text = [...this.interfaces.values(), ...leaves.filter((l) => !/Readers = /.test(l)), ...methods.flatMap((m) => [...m.lines, ...m.params.map((p) => p.type)])].join('\n');
    const typeImports = ['Int', 'Float', 'WireValue'].filter((s) => new RegExp(`\\b${s}\\b`).test(text));
    const head = [
      `// GENERATED by litedbmodel \`emitBehaviorModule\` — the decorator → SCP lowering. DO NOT EDIT.`,
      `//`,
      `// Read by \`bc generate --from\`: each \`@behavior static\` method is one declared endpoint, its`,
      `// parameters are the input ports and its return type is the output contract. The SQL is the`,
      `// ${this.spec.dialect} text the litedbmodel \`makesql\` builders produced; the transports are the`,
      this.direct === undefined ? `// library's ONE \`@leaf\` catalog (\`Db\`).` : `// functions of litedbmodel's runtime that each \`@leaf\` below names.`,
      `import { behavior${leaves.length > 0 ? ', leaf' : ''}${typeImports.length > 0 ? `, type ${typeImports.join(', type ')}` : ''} } from 'behavior-contracts';`,
      ...(this.direct === undefined ? [`import { Db } from ${quote(this.spec.leafImport)};`] : []),
      ``,
    ];
    const decls = [...this.interfaces].map(([name, body]) => `interface ${name} {\n${body}\n}`);
    const body = methods.map((m) => {
      const sig = m.params.map((p) => `${p.name}: ${p.type}`).join(', ');
      const sites = Object.entries(m.sites ?? {}).map(([binding, site]) => `${binding}: ${site}`);
      const marker = sites.length === 0 ? '@behavior' : `@behavior({ nativeCalls: { ${sites.join(', ')} } })`;
      const [modifier, returns] = this.direct === undefined ? ['', m.returnType] : ['async ', `Promise<${m.returnType}>`];
      return `  ${marker} static ${modifier}${m.name}(${sig}): ${returns} {\n${m.lines.map((l) => `    ${l}`).join('\n')}\n  }`;
    });
    return `${head.join('\n')}${decls.join('\n\n')}\n\n${leaves.map((l) => `${l}\n`).join('')}export class ${this.spec.behavior} {\n${body.join('\n\n')}\n}\n`;
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────────────────────

/** One level of a relation graph: the parents fetched so far, and the relations to give them. */
interface RelationLevel {
  readonly model: ModelClassLike;
  readonly parents: { readonly expr: string; readonly type: string };
  readonly obj: Record<string, PortableType>;
  readonly count: RowCount;
  readonly selections: readonly { name: string; with: readonly RelationSelection[] }[];
  readonly lines: string[];
  readonly sites: Record<string, string>;
  readonly fresh: (base: string) => string;
  readonly at: string;
  /** The parents are rows of the model's table, each of them once. */
  readonly unique: boolean;
  /** The names the direct form derives its leaves and interfaces from. */
  readonly base: string;
  readonly final: string;
  readonly nested?: boolean;
}

/** Whether `columns` hold the model's declared primary key, so that no two of its rows share them. */
function coversPrimaryKey(model: ModelClassLike, columns: readonly string[]): boolean {
  const key = getPrimaryKey(model);
  return key.declared && key.columns.every((c) => columns.includes(c));
}

/** The values a statement binds, each with the type of the parameter or the constant it is. */
function boundValues(slots: readonly unknown[], params: readonly ParamDecl[]): BoundValue[] {
  return slots.map((slot) => {
    const expr = renderSlot(slot);
    const type = params.find((p) => p.name === expr)?.type ?? constantType(slot);
    return { expr, type };
  });
}

function constantType(slot: unknown): string {
  if (slot === null) return 'string | null';
  if (typeof slot === 'bigint') return 'Int';
  if (typeof slot === 'number') return Number.isInteger(slot) ? 'Int' : 'Float';
  return typeof slot;
}

/** A statement as a call of the op-agnostic transport. */
function transportCall(s: Statement): string {
  const list = (values: readonly BoundValue[]): string => `[${values.map((v) => v.expr).join(', ')}]`;
  const where =
    s.where === undefined
      ? undefined
      : `{ frags: [${s.where.frags.map((f) => `{ skipped: ${f.param} === null, sql: ${quote(f.sql)}, params: ${list(f.values)} }`).join(', ')}], ` +
        `lead: ${quote(s.where.lead)}, tail: ${quote(s.where.tail)}, tailParams: ${list(s.where.tailValues)} }`;
  // EVERY field of the guard is spelled: bc types a port by the literal wired into it, so a struct with a
  // field left out is a DIFFERENT type (#208). `limit` is an `Int` LITERAL, since a plain `number` is a float.
  const guard = s.guard === undefined ? undefined : `{ limit: ${s.guard.limit} as Int, model: ${quote(s.guard.model)}, relation: ${quote(s.guard.relation)} }`;
  return `Db.executeSQL(${quote(s.sql)}, ${list(s.values)}${execOptions({
    ...(s.db !== undefined ? { db: s.db } : {}),
    ...(s.write !== undefined ? { write: s.write } : {}),
    ...(where !== undefined ? { whereDynamic: where } : {}),
    ...(guard !== undefined ? { guard } : {}),
  })})`;
}

/** A table's name as a binding of the emitted source. */
function identifierOf(table: string): string {
  const name = table.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(name) ? name : `_${name}`;
}

/** The SQL comparison text of each declared comparison operator (the v1 custom-operator key form). */
const SQL_OPS: Readonly<Record<Exclude<ComparePredicate['op'], 'eq'>, string>> = {
  ne: '!=',
  lt: '<',
  le: '<=',
  gt: '>',
  ge: '>=',
  like: 'LIKE',
};

/** A predicate that BINDS a parameter of its own (so it can be a SKIP member). */
function isParameterised(p: Predicate): p is ComparePredicate | InPredicate {
  return p.kind === undefined || p.kind === 'compare' || p.kind === 'in';
}

/** A SKIP member: a parameterised predicate declared `optional` — present-or-absent PER CALL. */
type OptionalPredicate = (ComparePredicate | InPredicate) & { readonly optional: true };

/** A predicate is a SKIP member when it declares `optional` (only a parameterised member can be one). */
function isOptional(p: Predicate): p is OptionalPredicate {
  return isParameterised(p) && p.optional === true;
}

/**
 * Render the OPTIONAL `opts` argument of `Db.executeSQL` — the ONE place the option record
 * ({@link import('../leaf-transport').ExecOptions}) is spelled, for every emitted statement of every op.
 *
 * A statement that carries NO option at all (a bounded read of a DEFAULT-connection model, an uncapped
 * relation child of one) renders NOTHING: the port is omitted and the payload stays `sql` + `params`
 * (native-clean). ONLY those statements are unchanged by named-DB routing — every statement that ALREADY
 * carried a record (a write, a SKIP read, a guarded relation child) now spells `db: null` in it too. The
 * frozen conformance vectors are unaffected for a different reason: a vector carries the statements the
 * transport handed the driver (`sql` + `params`) and no control record at all (`grep -c opts
 * conformance/vectors/*.json` = 0). Any other statement spells the WHOLE record — bc types a port by the
 * literal wired into it
 * and rejects a partial one — so each absent fact is the `null` VALUE of its own NAMED field. That is
 * what removed the positional filler #193 is about: nothing has to be passed to reach the field after it.
 *
 * `write` is ONE field carrying the write's own `returning` (the `WriteMode` struct), so "returns rows
 * but is not a write" is not a state the ABI can hold — three statement shapes, three values.
 */
function execOptions(o: {
  /** The NAMED connection the statement runs on (absent ⇒ the DEFAULT connection). */
  readonly db?: string;
  /** The statement WRITES, and whether that write yields ROWS (absent ⇒ a read). */
  readonly write?: { readonly returning: boolean };
  /** The rendered DYNAMIC (SKIP) plan expression (absent ⇒ the read declares no optional predicate). */
  readonly whereDynamic?: string;
  /** The rendered relation cap expression (absent ⇒ the fetch is uncapped). */
  readonly guard?: string;
}): string {
  if (o.db === undefined && o.write === undefined && o.whereDynamic === undefined && o.guard === undefined) return '';
  const write = o.write === undefined ? 'null' : `{ returning: ${o.write.returning} }`;
  return `, { db: ${o.db === undefined ? 'null' : quote(o.db)}, write: ${write}, whereDynamic: ${o.whereDynamic ?? 'null'}, guard: ${o.guard ?? 'null'} }`;
}

/**
 * Render ONE bound slot: a parameter sentinel becomes its identifier, anything else a TS literal.
 *
 * A batch write's slot is one of `compileWriteNode`'s BATCH MARKERS rather than a bare sentinel: the
 * PostgreSQL `UNNEST` form binds one `{__batchArray:{column, ref}}` per column (the sentinel is its
 * `ref`), the MySQL/SQLite JSON form binds the SAME `{__batchRows:{…}}` to every `?` (see
 * {@link batchRowsSlot}). Both are unwrapped to the parameter they stand for.
 */
function renderSlot(slot: unknown): string {
  if (slot instanceof ParamRef) return slot.expr;
  const ref = (slot as { __batchArray?: { ref?: unknown } })?.__batchArray?.ref;
  if (ref instanceof ParamRef) return ref.expr;
  // A CONSTANT bound value (a declared relation `where`, a model's default filter, a view's own params).
  // bc types a bare numeric literal as a float, so a whole number is spelled an `Int`, as every other
  // integer the emitter bakes is (`CapGuard.limit`).
  if (typeof slot === 'bigint' || (typeof slot === 'number' && Number.isInteger(slot))) return `${String(slot)} as Int`;
  return JSON.stringify(slot);
}

/** The MySQL/SQLite batch marker `compileWriteNode` binds to every `?` of a batch statement. */
function isBatchRowsMarker(p: unknown): boolean {
  return typeof p === 'object' && p !== null && '__batchRows' in (p as Record<string, unknown>);
}

/** A QUERY view-model's CTE (v1 `WITH <alias> AS (<query>)`, its own params bound FIRST). */
function cteOf(view: NonNullable<ReadEndpoint['view']>): SelectDesc['cte'] {
  const alias = view.alias ?? 'derived';
  const q = view.query;
  return typeof q === 'string' ? { name: alias, sql: q, params: [] } : { name: alias, sql: q.sql, params: [...q.params] };
}

/** The row `obj` of a `{arr:{obj:…}}` read row type. */
function objOf(t: PortableType, at: string): Record<string, PortableType> {
  const arr = typeof t === 'object' && t !== null && 'arr' in t ? (t.arr as PortableType) : undefined;
  const obj = arr !== undefined && typeof arr === 'object' && arr !== null && 'obj' in arr ? (arr.obj as Record<string, PortableType>) : undefined;
  if (obj === undefined) throw new Error(`emit: ${at}: expected a row type {arr:{obj:…}}, got ${JSON.stringify(t)}`);
  if (Object.keys(obj).length === 0) {
    throw new Error(`emit: ${at}: the projection resolved to an EMPTY row type — every projected column must be a declared @column`);
  }
  return obj;
}

/** bc scalar → TS type text (`Int`/`Float` are bc's branded numeric declarations). */
function tsScalar(s: BcScalar): string {
  switch (s) {
    case 'int':
      return 'Int';
    case 'float':
      return 'Float';
    case 'bool':
      return 'boolean';
    case 'null':
      return 'null';
    case 'string':
      return 'string';
  }
}

function normalizeSelections(sels: readonly RelationSelection[]): { name: string; with: readonly RelationSelection[] }[] {
  return sels.map((s) => (typeof s === 'string' ? { name: s, with: [] } : { name: s.name, with: s.with ?? [] }));
}

/**
 * A body-binding name allocator. `reserved` holds the method's PARAMETER names: a `const` that shadowed
 * a parameter would be a TDZ error the moment the parameter is also bound (`const rows = f(rows)`), so
 * the allocator never hands one out.
 */
function freshNames(reserved: readonly string[] = []): (base: string) => string {
  const used = new Map<string, number>(reserved.map((r) => [r, 1]));
  return (base) => {
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return n === 1 ? base : `${base}${n}`;
  };
}

function quote(s: string): string {
  return JSON.stringify(s);
}

function jsonArray(items: readonly string[]): string {
  return `[${items.map(quote).join(', ')}]`;
}

function cap1(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1).replace(/[^A-Za-z0-9_]/g, '_');
}

/** An object-literal property name: bare when it is an identifier, quoted otherwise. */
function propName(k: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : quote(k);
}

function assertIdentifier(name: string, at: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`emit: ${at} is not a valid TypeScript identifier`);
  }
}
