/**
 * litedbmodel v2 SCP — the statements of a `@behavior` method, as the module `bc generate --from` reads.
 *
 * {@link import('./lower').lowerBehaviors} reads the method; this module writes what each call of the library runs: one
 * leaf per statement ({@link import('../leaf-transport').Db}), with the SQL of the dialect in it. It builds no SQL of its
 * own:
 *
 *  | written                      | comes from                                                      |
 *  |------------------------------|-----------------------------------------------------------------|
 *  | a read                       | `makesql/compile-select.compileSelect`                           |
 *  | its conditions               | `condsToRecord` → `makesql/compile.compileWhere`                 |
 *  | a write                      | `makesql/tx.compileWriteNode`                                    |
 *  | a relation's batch, its cap  | `relation.compileRelationOp`, `relation.relationGuard`           |
 *  | the row types                | `makesql/outtype.deriveReadRow` over the model's `@column`s      |
 */

import { DBModel } from '../../DBModel';
import { columnsToNames, condsToRecord, isOrCond, type Column, type Conds, type OrderSpec } from '../../Column';
import { withDefaultFilter, defaultFilterFragment, type ConditionObject } from '../../DBConditions';
import { DBToken, valuesTaken } from '../../DBValues';
import { getSqlCastFormatter, getTypeCast } from '../../drivers';
import { textOf, type StatementList, type StatementShape } from '../../drivers/statement-shape';
import { subqueryItems, SubqueryWithOptional, type Item } from './subquery';
import { tableOf, type ScopeFragment } from '../../drivers/types';
import { type ColumnMeta, declaredOf, getColumnMeta, getPrimaryKey, getRelationMeta, getSqlCastMap, serializeRecord } from '../../decorators';
import { type KeyForm, keyForm } from '../grouping';
import { assertValue } from '../../one-value';
import { checkArgument, checkKeys, checkUse, checkValue, type Use } from '../../value-types';
import { arrayElementType, BYTES, sqlTypeToBcScalar, sqlTypeIsNotNull, type ColumnTypeResolver } from '../coltype';
import { connectionOf, deriveModelColumns, findFilterOf, modelColumnResolver, relationDeclOf, relationTargetOf, tableNameOf, uncastColumns, type ModelClassLike } from '../decorator-adapter';
import type { DialectName } from '../dialect';
import type { LimitConfig } from '../../types';
import { compileSelect, lockStatement, type SelectDesc } from '../makesql/compile-select';
import { compileWhere, formatterFor } from '../makesql/compile';
import { ABSENT, DECIMAL_LIST, DECIMAL_MARK, GIVEN, listColumnJson, tupleInPredicate, typeNamed, type Given } from '../makesql/json-array';
import { LIST_MARK, LIST_START } from '../makesql/value-lists';
import { deriveReadRow, type ReadRow } from '../makesql/outtype';
import { compileWriteNode, keysOfWhole, type TxOp } from '../makesql/tx';
import type { KeyRead, MysqlKeys } from '../makesql/mysql-returning';
import { compileRelationOp, KeyPlace, parentKeyCols, relationGuard, targetKeyCols, type RelationDecl } from '../relation';
import { Dyn, elementOf, expr, fromPortable, givenAs, nonNull, Optional, orNull, timeText, type Expr, type HeldRelation, type PType, type RowType } from './value';
import { selected, type Selected } from './select';
import { askedNow, type Said } from '../said';
import { Unsupported } from '../unsupported';

/** What is read of a model class: its `@model` / `@column` declarations and settings. */
// @implements GEN-1
export interface Model extends ModelClassLike {
  readonly SELECT_COLUMN: string;
  _arranged(given: { readonly group?: string; readonly order?: OrderSpec | string }, dialect: () => DialectName, byKey?: boolean): { readonly group?: string; readonly order?: string };
  getCTEAlias(): string;
  getUpdateTableName(): string;
  /** The limits `DBModel` checks a read against. */
  readonly _limitConfig: LimitConfig;
  _resolveQuery(): { sql: string; params: unknown[] } | null;
  _getPkeyColumnsWithDefault(): Column[];
}

/** Does `model` extend a base of `DBModel.createDBBase()`? */
// @implements GEN-6
function inOwnDatabase(model: Model): boolean {
  const { _getTransactionContext } = model as unknown as { _getTransactionContext(): unknown };
  return _getTransactionContext.call(model) !== (DBModel as unknown as { _getTransactionContext(): unknown })._getTransactionContext();
}

/** The language a module is generated for: a position in a statement is counted as its strings are. */
// @implements GEN-1, GEN-13-1
export type TargetLanguage = 'go' | 'rust' | 'python' | 'php' | 'typescript';

/** The relations a read loads, each with the relations loaded under it. */
// @implements REL-1
export type Relations = Map<string, Relations>;

/** The options of a `find`, their values evaluated ({@link Dyn} for an argument of the method). */
// @implements GEN-1
export interface SelectArgs {
  readonly order?: OrderSpec | string;
  readonly limit?: number | Dyn;
  readonly offset?: number | Dyn;
  readonly select?: string;
  readonly group?: string;
  readonly forUpdate?: boolean;
  readonly forShare?: boolean;
  readonly append?: string;
  readonly join?: string;
  readonly joinParams?: unknown[];
  readonly tableName?: string;
  readonly cte?: { name: string; sql: string; params: unknown[] };
  /** The read of `findById`: the order, the grouping and the cap the model declares are not its own, and in a join its keys name their table. */
  readonly byKey?: true;
}

/** What a call of the library is for. */
// @implements GEN-13
export interface Call {
  /** The method called (`find`, `create`, …), by which a middleware knows it. */
  readonly op: string;
  /** The name of its variable. */
  readonly name: string | undefined;
}

/** The records of a batch write: `source.map((param) => cells)`, or written out. */
// @implements CRUD-8
export interface BatchRows {
  readonly source?: { readonly rows: Expr; readonly param: string };
  /** The cells of each record: one record for a `source`. A column a record does not name is left out of it. */
  readonly records: readonly ReadonlyMap<Column, unknown>[];
  /** At most this many records in one statement. */
  readonly size?: number;
}

/** How a `create` / `createMany` treats a conflict. */
// @implements CRUD-5
export interface Conflict {
  readonly onConflict?: Column | Column[];
  readonly onConflictIgnore?: boolean;
  readonly onConflictUpdate?: Column[] | 'all';
}

// @implements GEN-4, GEN-15
type Condition = Conds[number] | Optional | SubqueryWithOptional;
// @implements GEN-1
type Pair = readonly [Column, unknown];

// @implements GEN-1, GEN-6, GEN-8, GEN-16
export interface EmitSpec {
  readonly behavior: string;
  readonly dialect: DialectName;
  readonly language: TargetLanguage;
  readonly leafImport: string;
  /** The name of the database a model is in, from its base class: absent for the default one. */
  readonly databaseOf: (model: string) => string | undefined;
  /** Whether a property of a model is declared to hold no null. */
  readonly notNull: (model: string, property: string) => boolean;
  /** What a property of a model is declared to hold. */
  readonly holds: (model: string, property: string) => 'bytes' | 'values' | 'unknown';
  /** Fails when what the declaration of a model says may be another at another call: the statement would keep it. */
  readonly keeps: (model: Model, said: Said) => void;
  /** Does it stay the same? {@link keeps}, without failing. */
  readonly stays: (model: Model, said: Said) => boolean;
  /**
   * The rows of a model are passed on as the driver gave them, and the caller makes the models: TypeScript has the classes.
   * A column a method itself reads is read of a second, typed view of the row ({@link EmitContext.fields}).
   */
  readonly models: boolean;
}

/** The type of a row that reads its relations when they are used, or of the rows of a relation. */
// @implements REL-8
export interface LaterRow {
  readonly model: Model;
  type: RowType;
  readonly relations: LaterRelation[];
}

/** The {@link KeyForm} of each column of a key. */
export type KeyForms = readonly (KeyForm | undefined)[];

/** The key columns of a row as the relation `r` asks for them: one that is put in a form is another than the column itself. */
// @implements REL-1, REL-8
export const keyNames = (r: LaterRelation): string[] => r.parentKeys.map((c, i) => (r.forms[i] === undefined ? c : `${c}:${r.forms[i]}`));

/** A relation, as a method of a row reads it. */
// @implements REL-8
export interface LaterRelation {
  readonly name: string;
  readonly many: boolean;
  /** The columns of the row, and of the rows of the relation, that hold the key. */
  readonly parentKeys: readonly string[];
  readonly childKeys: readonly string[];
  /** How the texts of each key column are compared. */
  readonly forms: KeyForms;
  /** The type of the key in the module. */
  readonly keyType: string;
  /** Of a key with a text: the method that asks the database which of its keys are equal to those without a row, and whether it is asked for one without a row alone. */
  readonly equal?: { readonly read: string; readonly always: boolean };
  /** The method that reads the relation for the keys it is given. */
  readonly read: string;
  /** The type of its rows. */
  readonly child: RowType;
}

/** One method of the module. */
// @implements GEN-1, GEN-7
interface Method {
  readonly name: string;
  /** Called by the methods, not by the application. */
  readonly step: boolean;
  readonly names: (base: string) => string;
  readonly lines: string[];
  params: readonly { readonly name: string; readonly type: PType; readonly text?: string }[];
  result: Expr;
  /** Its type, when that is not of `result`. */
  returns?: string;
}

/** A statement, ready to be written: SQL with `?`, and where a middleware's conditions join it. */
// @implements GEN-13-1, GEN-15
interface Statement {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly call?: string;
  readonly where?: { readonly lead: string; readonly at: number; readonly paramsAt: number };
  readonly parts?: string;
}

/** The rows a write gave the primary keys of. */
// @implements GEN-5
export interface Keys {
  /** The variable that holds them, on their way to a leaf. */
  readonly text: string;
  readonly model: Model;
  readonly row: RowType;
  /** They have their type already: an argument of a step. */
  readonly typed?: true;
}

/** The options of `transaction()` a generated method takes ({@link import('../leaf-transport')._TransactionOptions}). */
// @implements GEN-3, TX-10
export const TRANSACTION_OPTIONS = ['retryOnError', 'retryLimit', 'retryDuration', 'rollbackOnly'];

/** The values in the key `pair`, of the type `_Pair<A, _Pair<B, C>>`: `pair.a`, `pair.b.a`, `pair.b.b`. */
// @implements REL-1
function pairCells(pair: string, type: string): string[] {
  const depth = type.split('_Pair<').length - 1;
  return [...Array.from({ length: depth }, (_, i) => `${pair}${'.b'.repeat(i)}.a`), `${pair}${'.b'.repeat(depth)}`];
}

/** The class of the methods the application does not call. BC leaves out of its result what is not exported. */
// @implements GEN-7
const STEPS = 'Steps';

/** `text`, the head of a statement, marked where the statement, `text` and `more`, has lists that are laid out at the call, and where a batch of it has a DECIMAL key. */
// @implements SQL-2, COL-3
const marked = (text: string, ...more: readonly string[]): string => {
  const has = (part: string, of: (t: string) => string = (t) => t): boolean => [text, ...more].some((t) => of(t).includes(part));
  return `${has(LIST_START) ? LIST_MARK : ''}${has(`${DECIMAL_LIST} PATH`) ? DECIMAL_MARK : ''}${text}`;
};

// @implements GEN-1
export class EmitContext {
  readonly dialect: DialectName;
  private readonly methods: Method[] = [];
  private readonly open: Method[] = [];
  /** The interfaces of the module, by name. */
  private readonly interfaces = new Map<string, RowType['obj']>();
  /** The model a row interface is of. */
  private readonly models = new Map<string, Model>();
  /** Every model whose declaration the statements depend on. */
  readonly used = new Set<Model>();

  // @implements GEN-1
  constructor(private readonly spec: EmitSpec) {
    this.dialect = spec.dialect;
    this.constants = freshNames(['g', 'run', 'bindBehaviors', 'generatedRuntime', 'bindAsync', spec.behavior]);
  }

  // @implements GEN-1
  get language(): TargetLanguage {
    return this.spec.language;
  }

  /** {@link EmitSpec.models} */
  // @implements GEN-8
  get passesRows(): boolean {
    return this.spec.models;
  }

  // ── the models the application gets (`models`) ───────────────────────────────────────────────

  /** `g.record(…)`, `g.loaded(…)` or `g.keys(…)`, and the name of its constant. */
  private readonly made = new Map<string, string>();
  private readonly constants: (base: string) => string;
  /** The constant of each type of rows the application gets, and the types of its relations. */
  private readonly records = new Map<string, { readonly constant: string; readonly relations: readonly string[] }>();
  /** The types of rows a method reads what the model has as another value of. */
  private readonly inspected = new Set<string>();

  /** The constant that has the value of `text`, which is computed when the module is loaded. */
  // @implements GEN-8
  private held(name: string, text: string): string {
    const constant = this.made.get(text) ?? this.constants(name);
    this.made.set(text, constant);
    return constant;
  }

  /** The constant of what the `{ key, values }` of a write is made into. */
  // @implements GEN-8, GEN-5
  keysRecord(result: RowType): string {
    return this.held(result.name, `g.keys(${quote(result.keys!)})`);
  }

  /** The constant of what the rows of `row` are made into. */
  // @implements GEN-8
  modelRecord(row: RowType): string {
    const known = this.records.get(row.name);
    if (known !== undefined) return known.constant;
    const model = this.models.get(row.name)!;
    const columns: string[] = [];
    const relations: { readonly name: string; readonly of: RowType }[] = [];
    for (const [name, t] of Object.entries(row.obj)) {
      const of = elementOf(t) ?? nonNull(t);
      if (typeof of === 'object' && 'obj' in of && of.model !== undefined) relations.push({ name, of });
      else columns.push(name);
    }
    const metas = getColumnMeta(model) ?? new Map<string, ColumnMeta>();
    // A column that is not read has the value its conversion makes of nothing, as after a `find`.
    const unread = [...metas].filter(([property, c]) => c.typeCast !== undefined && !columns.includes(property)).map(([property]) => property);
    const required = columns.map((c) => nonNull(row.obj[c]) === row.obj[c]);
    const lines = [
      ...columns.map((c, i) => `${field('m', c)} = c${i}(r[${i}]${required[i] ? ` ?? none(${quote(c)})` : ''});`),
      ...unread.map((c) => `${field('m', c)} = undefined;`),
    ];
    const make = `(M, [${columns.map((_, i) => `c${i}`).join(', ')}]${required.includes(true) ? ', none' : ''}) => (r) => { const m = new M(); ${lines.join(' ')} return m; }`;
    const own = this.held(relations.length === 0 ? row.name : shortName(model), `g.record(${quote(row.model!)}, ${jsonArray(columns)}, ${make})`);
    const constant = relations.length === 0 ? own : this.held(row.name, `g.loaded(${own}, { ${relations.map(({ name, of }) => `${name}: ${this.modelRecord(of)}`).join(', ')} })`);
    this.records.set(row.name, { constant, relations: relations.map((r) => r.of.name) });
    return constant;
  }

  /**
   * The constants, and what the leaves are given: those of the types whose rows are made into models as they are read, those
   * of the types whose rows a method reads first, and whether a statement asks for a condition when it runs.
   */
  // @implements GEN-8
  recorded(): { readonly records: readonly string[]; readonly asRead: string } {
    // No method may give the application a row of a type one reads: it is read first all the same.
    for (const name of this.inspected) {
      const obj = this.interfaces.get(name);
      if (obj !== undefined) this.modelRecord({ name, obj, model: nameOf(this.models.get(name)!) });
    }
    // A model has models as its relations, and a row rows.
    const rows = new Set(this.inspected);
    for (let size = -1; size !== rows.size; ) {
      size = rows.size;
      for (const [name, { relations }] of this.records) if (rows.has(name) || relations.some((r) => rows.has(r))) [name, ...relations].forEach((r) => rows.add(r));
    }
    const named = (first: boolean): string[] => [...this.records].filter(([name]) => rows.has(name) === first).map(([name, { constant }]) => (name === constant ? name : `${name}: ${constant}`));
    const [asRead, first] = [named(false), named(true)].map((of) => (of.length === 0 ? '{}' : `{ ${of.join(', ')} }`));
    const more = [...(first === '{}' ? [] : [`first: ${first}`]), ...(this.asksNow ? ['asks: true'] : [])];
    return { records: [...this.made].map(([text, name]) => `const ${name} = ${text};`), asRead: [asRead, ...(more.length === 0 ? [] : [`{ ${more.join(', ')} }`])].join(', ') };
  }

  /** The method reads `property` of a row of `type`. */
  // @implements GEN-8
  private inspects(type: string, property: string): void {
    const model = this.models.get(type);
    if (model === undefined) return;
    const { typeCast, sqlCast, baseSqlType } = getColumnMeta(model)?.get(property) ?? {};
    const own = (model as { _ownTypeCast?: unknown })._ownTypeCast !== DBModel.prototype.typeCastFromDB;
    if (own || typeCast === undefined || !(/^(bigint|boolean|uuid|numeric)$/.test(sqlCast ?? '') || /^(TEXT|DOUBLE)$/.test(baseSqlType ?? ''))) this.inspected.add(type);
  }

  // ── methods ────────────────────────────────────────────────────────────────────────────────

  // @implements GEN-1
  begin(name: string, taken: readonly string[], step = false): void {
    const m: Method = { name, step, names: freshNames(taken), lines: [], params: [], result: expr('null', 'null') };
    this.methods.push(m);
    this.open.push(m);
  }

  /** Leave the method out, with the steps it calls. */
  // @implements GEN-9
  drop(name: string): void {
    this.open.length = 0;
    for (let i = this.methods.length - 1; i >= 0; i--) if (this.methods[i].name === name || (this.methods[i].step && this.methods[i].name.startsWith(`${name}_`))) this.methods.splice(i, 1);
  }

  /** @returns What the method gives. */
  // @implements GEN-1, GEN-8
  end(params: Method['params'], result: Expr, returns?: string): Expr {
    const m = this.open.pop()!;
    return Object.assign(m, { params, result, returns }).result;
  }

  /** The method being written. */
  // @implements GEN-1
  private get at(): Method {
    return this.open[this.open.length - 1];
  }

  /** The name the application calls. */
  // @implements GEN-7
  private get entry(): string {
    return cap(this.open[0].name);
  }

  // ── the models ─────────────────────────────────────────────────────────────────────────────

  /** The name of the database a model is in; absent for the default one. */
  // @implements GEN-6
  databaseOf(model: Model): string | undefined {
    const name = connectionOf(model) ?? this.spec.databaseOf(nameOf(model));
    // The caller of the TypeScript code has the model, which has its connection.
    if (this.spec.models) return name !== undefined || inOwnDatabase(model) ? nameOf(model) : undefined;
    if (name === undefined && inOwnDatabase(model)) {
      throw new Unsupported(`${nameOf(model)} is in a database of its own (createDBBase()), whose name is not seen here; write it as @model('…', { connection: 'name' })`);
    }
    return name;
  }

  /** The name of the database of `base`, a class of `createDBBase()` that is kept as `name`; absent for the default one. */
  // @implements GEN-6
  baseNamed(name: string, base: Model): string | undefined {
    if (!inOwnDatabase(base)) return undefined;
    if (!this.spec.models) return name;
    // TypeScript finds it by a model that is in it.
    const model = DBModel._modelIn(base as unknown as typeof DBModel);
    if (model === undefined) throw new Unsupported(`no model is in the database of '${name}': declare one that extends it`);
    return nameOf(model as unknown as Model);
  }

  // @implements GEN-12, GEN-18
  private columnTypes(model: Model): Readonly<Record<string, string>> {
    this.used.add(model);
    return deriveModelColumns(model)[tableNameOf(model)];
  }

  // @implements TYPE-1, GEN-16
  private resolver(model: Model): ColumnTypeResolver {
    const r = modelColumnResolver(model);
    if (r === undefined) throw new Unsupported(`model '${nameOf(model)}' declares no @column`);
    const table = tableNameOf(model);
    const properties = new Map([...(getColumnMeta(model) ?? [])].map(([property, c]) => [c.columnName, property]));
    // A view's own table, and the alias of a query-based model, hold the same columns.
    return (_table, column) => {
      const type = r(table, column);
      const notNull = !sqlTypeIsNotNull(type) && this.spec.notNull(nameOf(model), properties.get(column) ?? column);
      return notNull ? `${type} NOT NULL` : type;
    };
  }

  // @implements GEN-14
  private columnsOf(model: Model): string[] {
    return Object.keys(this.columnTypes(model));
  }

  /** The declared type of the column of `model` that `ref` names in a text. */
  // @implements SQL-2, COL-3
  typeNamed(model: Model | undefined, ref: string): string | undefined {
    return model === undefined ? undefined : typeNamed(this.columnTypes(model), this.tableOf(model), ref);
  }

  // @implements TYPE-1
  sqlTypeOf(column: Column): string {
    const model = (column as { modelClass?: Model }).modelClass;
    if (model === undefined) throw new Unsupported(`the column '${column.columnName}' is of no model`);
    return this.resolver(model)(tableNameOf(model), column.columnName);
  }

  /** The element of a list that is read, as its family is declared: some lists hold nulls (`bigintArray()`'s BIGINT among them), and a NUMERIC is a number. */
  // @implements TYPE-1, COL-8-1
  private elementOfList(sqlType: string, type: PType): PType {
    return sqlType === 'NUMERIC' ? { opt: 'float' } : ['BOOLEAN', 'TIMESTAMP', 'BIGINT'].includes(sqlType) ? { opt: type } : type;
  }

  // @implements TYPE-1, GEN-16, COL-8-1
  typeOfColumn(sqlType: string): PType {
    const element = arrayElementType(sqlType);
    const type: PType = element === null ? sqlTypeToBcScalar(sqlType) as PType : { arr: sqlTypeToBcScalar(element) as PType };
    return sqlTypeIsNotNull(sqlType) ? type : { opt: type };
  }

  /** The column a property of a row holds. */
  // @implements COL-5
  columnOfProperty(type: string, property: string): { readonly name: string; readonly json?: true; readonly uncast?: true } {
    this.inspects(type, property);
    const model = this.models.get(type) ?? this.models.get(type.slice(1));
    const column = model === undefined ? undefined : getColumnMeta(model)?.get(property);
    return column === undefined ? { name: property } : { name: column.columnName, ...(/^jsonb?$/i.test(column.sqlCast ?? '') ? { json: true } : {}), ...(column.typeCast === undefined ? { uncast: true } : {}) };
  }

  /**
   * A hook registered here around `op` runs in TypeScript only: another language would run the statement without the condition
   * the hook adds, and say nothing.
   */
  // @implements GEN-13, MW-2
  private assertNoHook(op: string): void {
    if (this.language === 'typescript') return;
    if (!DBModel.getMiddlewares().some((m) => typeof (m.getCurrentContext() as Record<string, unknown>)[op] === 'function')) return;
    const register = { go: 'RegisterMiddleware', python: 'use()', php: 'use_()', rust: 'register_method_hook()' }[this.language];
    throw new Unsupported(`a middleware registered by DBModel.use has a '${op}' hook, which the generated ${this.language} code would not run: register it where the TypeScript application starts, in no file the generation reads, and write the hook for ${this.language} too (${register})`);
  }

  /**
   * The call as a method hook sees it: `User.create:id,name;name=0`, the model with the operation, its columns, and where the
   * values of a write are ({@link places}). A hook of TypeScript runs on `DBModel`, which has the values themselves.
   */
  // @implements GEN-13
  private callName(model: Model, op: string, places: readonly string[] = []): string {
    this.assertNoHook(op);
    const values = places.length === 0 || this.language === 'typescript' ? '' : `;${places.join(',')}`;
    return `${this.spec.models ? nameOf(model) : shortName(model)}.${op}:${this.columnsOf(model).join(',')}${values}`;
  }

  // @implements COL-5, GEN-5
  primaryKey(model: Model): Column[] {
    return model._getPkeyColumnsWithDefault();
  }

  // @implements REL-2
  relationTarget(model: Model, name: string): Model | undefined {
    const rel = getRelationMeta(model).find((r) => r.propertyKey === name);
    return rel === undefined ? undefined : modelLike(relationTargetOf(rel, modelNamed));
  }

  // @implements QM-1
  private tableOf(model: Model): string {
    return model._resolveQuery() === null ? tableNameOf(model) : model.getCTEAlias();
  }

  // @implements QM-1
  private queryOf(model: Model): Pick<SelectDesc, 'cte'> {
    const query = this.queryText(model);
    return query === null ? {} : { cte: { name: model.getCTEAlias(), ...query } };
  }

  // ── reads ──────────────────────────────────────────────────────────────────────────────────

  /** `find`, `findOne`, `findById`: the variable of the rows. No statement when `none` holds. */
  // @implements GEN-2, GEN-10, MODEL-2
  select(model: Model, conds: readonly Condition[], args: SelectArgs, relations: Relations, call: Call, none?: string, one = args.limit === 1): Expr {
    const picked = selected(args.select, model, this.columnsOf(model), this.dialect);
    if (this.readsLater) typed(model, picked);
    const columns = picked.columns;
    if (args.cte !== undefined && model._resolveQuery() !== null) throw new Unsupported(`a query-based model takes no 'cte' of its own here`);
    const byKey = args.byKey === true;
    if (args.order === undefined && !byKey) this.asks(model, 'order');
    if (args.group === undefined && !byKey) this.asks(model, 'group');
    const { group, order } = model._arranged(args, () => this.dialect, byKey);
    const tableName = args.tableName ?? this.tableOf(model);
    const lock = lockStatement(args, () => this.dialect, model, tableName, args.cte?.name);
    if (lock !== undefined) {
      const db = this.databaseOf(model);
      const taken = `Db.takeLock(${quote(lock)}, ${db === undefined ? 'null' : quote(db)})`;
      if (none === undefined) this.run(taken);
      else this.const('locked', 'Int', `${none} ? 0 : ${taken}`);
    }
    return this.rows(model, columns, (row) => ofGiven(args.limit, (limit) => ofGiven(args.offset, (offset) => {
      // A model's own `find` cap (`findHardLimit`): one row more is read, so that going over it is seen.
      const cap = limit === undefined && !byKey ? (model._limitConfig.findHardLimit ?? null) : null;
      const statement = this.reading(model, conds, this.callName(model, call.op), {
        tableName,
        select: picked.sql,
        ...(args.cte === undefined ? {} : { cte: args.cte }),
        ...(args.join !== undefined ? { join: args.join, joinParams: args.joinParams ?? [] } : {}),
        ...(group !== undefined ? { group } : {}),
        ...(order !== undefined ? { order } : {}),
        ...page('limit', limit ?? (cap === null ? undefined : cap + 1), this.dialect),
        ...page('offset', offset, this.dialect),
        ...(args.forUpdate === true ? { forUpdate: true } : {}),
        ...(args.forShare === true ? { forShare: true } : {}),
        ...(args.append !== undefined ? { append: args.append } : {}),
      }, byKey && args.join !== undefined && args.tableName === undefined ? tableOf(tableName).ref : undefined);
      return this.readLeaf(statement, { db: this.databaseOf(model), guard: cap === null ? undefined : { limit: cap, model: nameOf(model), relation: '' }, ...row });
    })), relations, call, none, one);
  }

  // @implements RAW-1, GEN-2
  query(model: Model, statement: { sql: string; params: readonly unknown[] }, relations: Relations, call: Call): Expr {
    return this.rows(model, this.columnsOf(model), (row) => this.readLeaf({ sql: statement.sql.trim(), params: statement.params }, { db: this.databaseOf(model), ...row }), relations, call);
  }

  // @implements GEN-2
  count(model: Model, conds: readonly Condition[], call: Call): Expr {
    const statement = this.reading(model, conds, this.callName(model, 'count'), { tableName: this.tableOf(model), select: 'COUNT(*) as count' });
    const row: RowType = { obj: { count: 'int' }, name: '_Count' };
    this.declare(row);
    const rows = this.leaf('query', statement, { db: this.databaseOf(model), type: row.name });
    return expr(`${this.const(call.name ?? 'count', row.name, `Db.one<${row.name}>(${rows})`)}.count`, 'int');
  }

  /** A SELECT, with the conditions that may be left out as its last part. */
  // @implements GEN-15, MODEL-3, GEN-13-1
  private reading(model: Model, conds: readonly Condition[], call: string, desc: Omit<SelectDesc, 'dialect'>, qualifier?: string): Statement {
    const [always, optional, subqueries] = split(conds);
    const named = desc.tableName !== this.tableOf(model);
    const compiled = compileSelect({
      ...this.queryOf(model),
      ...desc,
      dialect: this.dialect,
      conditions: withDefaultFilter(this.record(always, qualifier, model, named), this.now(model, { option: 'filter' }) ?? this.filterOf(model)),
      columnTypes: this.columnTypes(model),
      joined: desc.join !== undefined && !named,
    });
    const lead = ` ${compiled.lead} `;
    if (optional.length === 0 && subqueries.length === 0) {
      return { sql: compiled.sql, params: compiled.params, call, where: { lead, at: this.position(compiled.head), paramsAt: compiled.headParams.length } };
    }
    const where: StatementList = { lead, join: ' AND ', items: [], tail: compiled.tail, tailParams: compiled.tailParams };
    return { sql: compiled.head, params: compiled.headParams, call, parts: this.part(where, this.items(model, optional, subqueries, named), false) };
  }

  /** The rows `reading` reads, with the relations it loads: ONE statement per relation and level. `one`: it is one row at most. */
  // @implements REL-1, CRUD-7
  private rows(model: Model, columns: readonly string[], reading: (row: { readonly type: string; readonly cast: string | undefined }) => string, relations: Relations, call: Call, none?: string, one = false): Expr {
    const { read, from, type } = this.graphType(model, columns, relations);
    this.declare(from);
    const given = reading({ type: from.name, cast: this.castOf(read, model) });
    const rows = this.const(call.name ?? 'rows', `${from.name}[]`, none === undefined ? given : `${none} ? [] : ${given}`);
    if (one && relations.size > 0 && this.keyedByIntegers(model, from, relations)) {
      const row = this.oneWith(model, this.const(`${(call.name ?? 'rows').replace(/List$/, '')}Row`, `${from.name} | null`, `Db.first<${from.name}>(${rows})`), from, type, columns, relations);
      return { ...expr(`${row} === null ? [] : [${row}]`, { arr: type }), row: expr(row, orNull(type)) };
    }
    return expr(this.relations(model, rows, from, type, columns, relations, call.name ?? 'rows', one), { arr: type });
  }

  /**
   * The type of a row with the relations it loads, and the type it is read as (`from`). TypeScript reads it with none in them,
   * and {@link relations} fills them in. In the other languages a row has its relations beside its fields ({@link laterRow}).
   */
  // @implements GEN-7, REL-1
  private graphType(model: Model, columns: readonly string[], relations: Relations, table?: string, entry?: string): { readonly read: ReadRow; readonly from: RowType; readonly type: RowType } {
    if (this.readsLater) {
      const { type, read } = this.laterRow(model, columns, table, entry);
      return { read, from: type, type };
    }
    const { type: own, read } = this.readRow(model, columns, this.rowName(model, columns, relations), table);
    if (relations.size === 0) return { read, from: own, type: own };
    const obj: Record<string, PType> = { ...own.obj };
    for (const [name, under] of relations) {
      const { decl, target } = this.relationOf(model, name);
      const child = this.graphType(target, decl.select, under, decl.targetTable, `${shortName(model)}${cap(name)}`).type;
      obj[name] = decl.kind === 'hasMany' ? { arr: child } : { opt: child };
    }
    const type = { ...own, obj };
    return { read, type, from: type };
  }

  // ── relations read when they are used (every language but TypeScript, whose rows are models) ──────────

  /** The rows of this language read their relations when they are used, by a method of their own. */
  // @implements REL-8
  get readsLater(): boolean {
    return this.language !== 'typescript';
  }

  /** The rows with relations or of a relation, by the name of their type. */
  private readonly later = new Map<string, LaterRow>();
  /** What a relation is not read with, by `User.posts`: none of the methods reads it. */
  readonly notRead = new Map<string, string>();

  /** The row of `columns` of `model`: its fields, with what its relations are read by. `entry` names a row of some columns. */
  // @implements REL-8, GEN-7
  private laterRow(model: Model, columns: readonly string[], table?: string, entry = this.entry): { readonly read: ReadRow; readonly type: RowType } {
    const { type: own, read } = this.readRow(model, columns, this.rowName(model, columns, new Map(), entry), table, entry);
    let later = this.later.get(own.name);
    if (later === undefined || body(later.type.obj) !== body(own.obj)) {
      later = { model, type: own, relations: [] };
      this.later.set(own.name, later);
      const relations = getRelationMeta(model).flatMap(({ propertyKey: name }): LaterRelation[] => {
        try {
          return this.laterRelation(model, name, own, columns);
        } catch (e) {
          // A method that reads it fails with the same.
          this.notRead.set(`${nameOf(model)}.${name}`, e instanceof Error ? e.message : String(e));
          return [];
        }
      });
      later.relations.push(...relations);
      const held = Object.fromEntries(relations.map((r): [string, HeldRelation] => [r.name, { get of() { return r.child; }, many: r.many, key: (row) => this.rowKey(later!.type, r.parentKeys, row, r.forms).text, keyType: r.keyType }]));
      later.type = { ...own, ...(relations.length > 0 ? { held } : {}) };
      this.models.set(own.name, model);
    }
    return { read, type: later.type };
  }

  /** The relation `name` as a method of a row reads it: none when the row has no column of its key. */
  // @implements REL-8, REL-5
  private laterRelation(model: Model, name: string, own: RowType, columns: readonly string[]): LaterRelation[] {
    const { decl, target } = this.relationOf(model, name);
    const compiled = compileRelationOp(decl, this.resolver(target));
    const parentKeys = parentKeyCols(compiled);
    if (!parentKeys.every((k) => columns.includes(k))) return [];
    const read = `_${shortName(model)[0].toLowerCase()}${shortName(model).slice(1)}${cap(name)}`;
    const later = { name, many: decl.kind === 'hasMany', parentKeys, childKeys: targetKeyCols(compiled), forms: this.keyForms(model, target, compiled), keyType: this.rowKey(own, parentKeys).type, read, ...(compiled.equal === undefined ? {} : { equal: { read: `${read}Equal`, always: decl.kind === 'belongsTo' } }) };
    const child = (): RowType => this.graphType(target, decl.select, new Map(), decl.targetTable, `${shortName(model)}${cap(name)}`).type;
    return [{ ...later, get child() { return child(); } }];
  }

  /** The methods the relations of the rows are read with, for all the rows the application may meet. */
  // @implements REL-8, GEN-7
  relationReads(): readonly LaterRow[] {
    const met = new Map<string, LaterRow>();
    const written = new Set<string>();
    const visit = (name: string): void => {
      const row = this.later.get(name);
      if (row === undefined || met.has(row.type.name)) return;
      met.set(row.type.name, row);
      this.declare(row.type);
      for (const r of row.relations) {
        if (!written.has(r.read)) {
          written.add(r.read);
          this.begin(r.read, ['keys']);
          const { target, compiled, child, key } = this.loading(row.model, r.name, new Map(), row.type, Object.keys(row.type.obj));
          const given = this.keyParams(key.type, 'keys', compiled.bytes);
          const rows = this.const('rows', `${child.from.name}[]`, this.readChildren(row.model, r.name, target, compiled, child, given));
          this.end([{ name: 'keys', type: 'null', text: `${key.type}[]` }], expr(rows, { arr: child.type }));
          if (r.equal !== undefined) {
            this.begin(r.equal.read, ['keys']);
            this.end([{ name: 'keys', type: 'null', text: `${key.type}[]` }], expr(this.equalKeys(target, compiled, child, key.type, r.forms, 'keys'), 'null'), `_Pair<Int, ${key.type}>[]`);
          }
        }
        visit(r.child.name);
      }
    };
    for (const name of this.types()) visit(name);
    return [...met.values()];
  }

  /** The relation `name` a method has read for the row `r`. */
  // @implements REL-8
  heldRelation(row: RowType, name: string, r: string): Expr | undefined {
    const held = row.held?.[name];
    if (held === undefined) return undefined;
    const rows = this.language === 'rust' ? `Db.heldIn<${held.of.name}, ${held.keyType}>(${field(r, OWN)}, ${quote(name)}, ${held.key(r)}, [])` : `Db.held<${row.name}, ${held.of.name}, ${held.keyType}>(${r}, ${quote(name)}, ${held.key(r)})`;
    return held.many ? expr(rows, { arr: held.of }) : { ...expr(`Db.first<${held.of.name}>(${rows})`, orNull(held.of)), called: true };
  }

  /** The leaf a read runs on: that of rows with relations keeps the columns those are read by. */
  // @implements REL-8, GEN-15
  private readLeaf(s: Statement, o: Parameters<EmitContext['leaf']>[2]): string {
    const row = this.later.get(o.type ?? '');
    if (row === undefined || row.relations.length === 0) return this.leaf('query', s, o);
    if (this.language !== 'rust') return this.leaf('queryRows', s, o);
    const keys = [...new Set(row.relations.flatMap(keyNames))].join();
    // A struct has no field that is not read: the rows are read as their columns, and made with what they share.
    const none = this.memo('rowGroup', () => this.const('none', '_RowGroup', 'Db.rowGroup()'));
    const columns = Object.keys(row.type.obj).map((c) => `${c}: ${field('r', c)}, `).join('');
    return `Db.joined<${row.type.name}>(${this.leaf('query', s, { ...o, type: `${DATA}.${row.type.name}` })}.map((r) => ({ ${columns}${OWN}: ${none} })), ${quote(keys)})`;
  }

  /** The first of `rows`: a row, or none. */
  // @implements GEN-17
  first(rows: Expr, name: string): Expr {
    if (rows.row !== undefined) return rows.row;
    const row = elementOf(rows.type) as RowType;
    return expr(this.const(name, `${row.name} | null`, `Db.first<${row.name}>(${rows.text})`), orNull(row));
  }

  /** A value to compute with. TypeScript declares a column to hold no null, and does not test it: here one that does fails. */
  // @implements GEN-16
  there(value: Expr): Expr {
    const type = nonNull(value.type);
    if (type === value.type || value.of === undefined) return value;
    const { row, key } = value.of;
    const name = `${nameOf(this.models.get((nonNull(row.type) as RowType).name)!)}.${key}`;
    return expr(this.memo(`there:${value.text}`, () => this.const(`${row.text.replace(/\W+/g, '_')}_${key}`, this.typed(type), `Db.present<${tsType(type)}>(${value.text}, ${quote(name)})`)), type);
  }

  /** The first of `rows`; none fails, as reading a column of `null` does. */
  // @implements GEN-4, GEN-17
  one(rows: Expr, name: string): Expr {
    const row = elementOf(rows.type) as RowType;
    return expr(this.const(name, row.name, `Db.one<${row.name}>(${rows.text})`), row);
  }

  /** The relation `name` of `model`, as {@link compileRelationOp} takes it. */
  // @implements REL-1, REL-5
  private relationOf(model: Model, name: string): { readonly decl: RelationDecl; readonly target: Model } {
    const rel = getRelationMeta(model).find((r) => r.propertyKey === name)!;
    const read = modelLike(relationTargetOf(rel, modelNamed));
    const [where, filter] = [this.now(model, { relation: name, option: 'where' }), this.now(read, { option: 'filter' })];
    this.spec.keeps(model, { relation: name, option: 'order' });
    if (where === undefined) this.spec.keeps(model, { relation: name, option: 'where' });
    if (filter === undefined) this.asks(read, 'filter');
    if (rel.options?.limit === undefined) {
      this.asks(read, 'group');
      if (rel.options?.order === undefined) this.asks(read, 'order');
    }
    const resolved = relationDeclOf(rel, modelNamed, this.dialect, { where, filter });
    const target = modelLike(resolved.targetModel);
    if (this.readsLater) typed(target, selected(undefined, target, this.columnsOf(target), this.dialect));
    const missing = (resolved.decl.targetKeys ?? [resolved.decl.targetKey!]).find((k) => !resolved.decl.select.includes(k));
    if (missing !== undefined) throw new Unsupported(`relation '${name}' is keyed by "${missing}", which the select of ${nameOf(target)} does not read`);
    const bytes = this.keysOfBytes(model, target, resolved.decl);
    return {
      target,
      decl: {
        ...resolved.decl,
        ...(bytes.length > 0 ? { bytes } : {}),
        query: this.queryText(target) ?? undefined,
        ...(resolved.decl.hardLimit === undefined ? { hardLimit: target._limitConfig.hasManyHardLimit ?? null } : {}),
      },
    };
  }

  /** The key columns of `target` that hold bytes, by the types of the properties: `passthrough()` says none. */
  // @implements REL-1, GEN-12-5
  private keysOfBytes(model: Model, target: Model, decl: RelationDecl): string[] {
    const holds = (of: Model, column: string): 'bytes' | 'values' => {
      if (!uncastColumns(of).has(column)) return 'values';
      const [property] = [...getColumnMeta(of)!].find(([, c]) => c.columnName === column)!;
      const held = this.spec.holds(nameOf(of), property);
      if (held !== 'unknown') return held;
      throw new Unsupported(`relation '${decl.name}' of ${nameOf(model)} is keyed by '${property}' of ${nameOf(of)}, a passthrough() column whose type is not known: declare bytes as Uint8Array, and any other value by its type`);
    };
    const keys = (decl.targetKeys ?? [decl.targetKey!]).map((c) => ({ c, held: holds(target, c) }));
    (decl.parentKeys ?? [decl.parentKey!]).forEach((c, i) => {
      if (holds(model, c) !== keys[i].held) throw new Unsupported(`relation '${decl.name}' of ${nameOf(model)}: its keys are of different types, '${c}' and '${keys[i].c}', of which one holds bytes; declare the two columns with one type, or read the rows with Model.query()`);
    });
    return keys.filter((k) => k.held === 'bytes').map((k) => k.c);
  }

  /** How the texts of the key columns of a relation of `model` to `target` are compared, by the types they are declared with. */
  // @implements REL-1
  private keyForms(model: Model, target: Model, op: ReturnType<typeof compileRelationOp>): KeyForms {
    const [parent, child] = [getSqlCastMap(model), getSqlCastMap(target)];
    const childKeys = targetKeyCols(op);
    parentKeyCols(op).forEach((key, i) => checkKeys(declaredOf(model, key), declaredOf(target, childKeys[i])));
    return parentKeyCols(op).map((key, i) => keyForm(this.dialect, parent.get(key), child.get(childKeys[i])));
  }

  /** The key of the row `r` over `columns`, and its type: a value, or for several a pair, whose `b` may be another. `null` where one is. */
  // @implements REL-1
  private rowKey(row: RowType, columns: readonly string[], r = 'r', forms: KeyForms = []): { readonly text: string; readonly type: string } {
    for (const c of columns) this.inspects(row.name, c);
    const cells = columns.map((c, i) => ({ of: field(r, c), text: forms[i] === undefined ? field(r, c) : `Db.${forms[i]}Key(${field(r, c)})`, type: tsType(nonNull(row.obj[c])), nullable: nonNull(row.obj[c]) !== row.obj[c] }));
    const { text, type } = cells.slice(0, -1).reduceRight<{ readonly text: string; readonly type: string }>((b, a) => ({ text: `{ a: ${a.text}, b: ${b.text} }`, type: `_Pair<${a.type}, ${b.type}>` }), cells[cells.length - 1]);
    if (cells.length === 1 && (forms[0] === undefined || !cells[0].nullable)) return { text, type };
    return { type, text: cells.filter((c) => c.nullable).reduce((whole, c) => `${c.of} === null ? null : ${whole}`, `(${text})`) };
  }

  /**
   * The keys of a relation as its statement takes them. `one` has the cells of the key when there is one only; else `keys` is a
   * list of `type`. Of composite ones SQLite takes one list of tuples, and the others the list of each column. `bytes` tells
   * the columns that hold them: they are sent in hex.
   */
  // @implements REL-1, REL-1-1
  private keyParams(type: string, keys: string, bytes: readonly boolean[] = [], one?: readonly string[]): readonly string[] {
    const hex = (list: string): string => `${list}.map((x) => Db.hexText(x))`;
    if (!type.startsWith('_Pair<')) return [bytes[0] ? hex(keys) : keys];
    if (this.dialect === 'sqlite') {
      if (!bytes.includes(true)) return [this.tuplesOf(keys, type)];
      const cells = pairCells('k', type).map((cell, i) => (bytes[i] ? `Db.hexText(${cell})` : cell));
      return [this.tuplesOf(`${keys}.map((k) => (${cells.slice(0, -1).reduceRight((b, a) => `{ a: ${a}, b: ${b} }`, cells[cells.length - 1])}))`, type)];
    }
    if (one !== undefined) return one.map((cell) => `[${cell}]`);
    const columns: string[] = [];
    for (let [list, of] = [keys, type]; ; ) {
      const [, first, rest] = /^_Pair<(\w+), (.*)>$/.exec(of)!;
      columns.push(`Db.firsts<${first}, ${rest}>(${list})`);
      list = `Db.seconds<${first}, ${rest}>(${list})`;
      if (!rest.startsWith('_Pair<')) return [...columns, list].map((column, i) => (bytes[i] ? hex(column) : column));
      of = rest;
    }
  }

  /** Composite keys, a list of `type`, as the one param a statement takes. */
  // @implements SQL-2
  private tuplesOf(keys: string, type: string): string {
    return `Db.tuples${type.slice('_Pair'.length)}(${keys})`;
  }

  /** What the relation `name` of the rows `from` is loaded with: its statement, the type of its rows, and the key of both sides. */
  // @implements REL-1, REL-5
  private loading(model: Model, name: string, under: Relations, from: RowType, parentColumns: readonly string[], r?: string) {
    const { decl, target } = this.relationOf(model, name);
    const compiled = compileRelationOp(decl, this.resolver(target));
    const unread = parentKeyCols(compiled).filter((k) => !parentColumns.includes(k));
    if (unread.length > 0) throw new Unsupported(`relation '${name}' is keyed by ${unread.map(quote).join(', ')}, which the read does not select`);
    const child = this.graphType(target, decl.select, under, decl.targetTable, `${shortName(model)}${cap(name)}`);
    this.declare(child.from);
    const forms = this.keyForms(model, target, compiled);
    const key = this.rowKey(from, parentKeyCols(compiled), r, forms);
    const childKey = this.rowKey(child.type, targetKeyCols(compiled), undefined, forms);
    if (key.type !== childKey.type) throw new Unsupported(`relation '${name}' of ${nameOf(model)}: its keys are of different types, ${key.type} and ${childKey.type}; declare the two columns with one type, or read the rows with Model.query()`);
    return { decl, target, query: this.queryText(target), compiled, child, key, childKey };
  }

  /** The read of the children of a relation, whose statement takes `given`, the keys. */
  // @implements REL-1, REL-5
  private readChildren(model: Model, name: string, target: Model, op: ReturnType<typeof compileRelationOp>, child: ReturnType<EmitContext['graphType']>, given: readonly string[]): string {
    const guard = relationGuard(op);
    return this.readLeaf({ sql: op.sql, params: op.params.map((p) => (p instanceof KeyPlace ? new Raw(given[p.column]) : p)) }, { db: this.databaseOf(target), guard: guard === null ? undefined : { limit: guard.limit, model: nameOf(model), relation: name }, cast: this.castOf(child.read, target), type: child.from.name });
  }

  /** The keys of the target of a relation that the database takes for equal to one of `keys`, each with the number of that from 1. */
  // @implements REL-1, REL-1-1
  private equalKeys(target: Model, op: ReturnType<typeof compileRelationOp>, child: ReturnType<EmitContext['graphType']>, type: string, forms: KeyForms, keys: string): string {
    const columns = targetKeyCols(op);
    const row: RowType = { name: `${child.from.name}Key${columns.map(cap).join('')}`, obj: { [KEY_NUMBER]: 'int', ...Object.fromEntries(columns.map((c) => [c, nonNull(child.from.obj[c])])) } };
    this.declare(row);
    const given = this.keyParams(type, keys, op.bytes);
    const rows = this.leaf('query', { sql: op.equal!.sql, params: op.equal!.params.map((p) => (p instanceof KeyPlace ? new Raw(given[p.column]) : p)) }, { db: this.databaseOf(target), cast: this.castOf(child.read, target), type: row.name });
    return `${rows}.map((r) => ({ a: ${field('r', KEY_NUMBER)}, b: ${this.rowKey(row, columns, 'r', forms).text} }))`;
  }

  /**
   * Are the `relations` of the row `from` keyed by integers? The children a statement gives for one are then those of the row.
   * A text is not: the collation of the database takes texts for equal that are not, and the leaves match the keys exactly.
   */
  // @implements REL-1
  private keyedByIntegers(model: Model, from: RowType, relations: Relations): boolean {
    return [...relations.keys()].every((name) => {
      const { decl } = this.relationOf(model, name);
      return (decl.parentKeys ?? [decl.parentKey!]).every((k) => from.obj[k] !== undefined && tsType(nonNull(from.obj[k])) === 'Int');
    });
  }

  /** `row`, one at most, with its `relations` loaded: a variable of it, or of `null`. No list is made of it, nor of its keys. */
  // @implements REL-1, REL-5, GEN-10
  private oneWith(model: Model, row: string, from: RowType, type: RowType, columns: readonly string[], relations: Relations): string {
    const loaded = [...relations].map(([name, under]) => {
      const { decl, target, query, compiled, child, key } = this.loading(model, name, under, from, columns, row);
      // A key that may be null is held: the row has it, or there is no key.
      const own = parentKeyCols(compiled).every((k) => nonNull(from.obj[k]) === from.obj[k]) ? undefined : this.const(`${name}Key`, `${key.type} | null`, `${row} === null ? null : ${key.text}`);
      const given = own ?? key.text;
      const single = decl.parentKeys === undefined && decl.limit === undefined;
      const op = single ? compileRelationOp({ ...decl, one: true }, this.resolver(target)) : compiled;
      const read = this.readChildren(model, name, target, op, child, single ? [given] : this.keyParams(key.type, `[${given}]`, undefined, own === undefined ? parentKeyCols(compiled).map((k) => field(row, k)) : pairCells(own, key.type)));
      const rows = this.const(name, `${child.from.name}[]`, `${own ?? row} === null ? [] : ${read}`);
      const alone = query === null && isPrimaryKey(target, targetKeyCols(op));
      const first = (list: string, of: RowType): string => this.const(`${name}Row`, `${of.name} | null`, `Db.first<${of.name}>(${list})`);
      const asOne = decl.kind !== 'hasMany' && alone && under.size > 0 && this.keyedByIntegers(target, child.from, under) ? this.oneWith(target, first(rows, child.from), child.from, child.type, decl.select, under) : undefined;
      const keyed = { keyType: key.type, given };
      if (asOne !== undefined && this.readsLater) return { name, kind: decl.kind, type: child.type.name, value: this.const(`${name}Rows`, `${child.type.name}[]`, `${asOne} === null ? [] : [${asOne}]`), ...keyed };
      if (decl.kind === 'hasMany' || this.readsLater) return { name, kind: decl.kind, type: `${child.type.name}${this.readsLater ? '' : '[]'}`, value: this.relations(target, rows, child.from, child.type, decl.select, under, name, alone), ...keyed };
      const value = asOne ?? first(this.relations(target, rows, child.from, child.type, decl.select, under, name, alone), child.type);
      return { name, kind: decl.kind, type: `${child.type.name} | null`, value, ...keyed };
    });
    this.declare(type);
    const marked = (of: string, r: (typeof loaded)[number]): string => (this.language !== 'rust' ? `Db.loadedOneKeyed<${from.name}, ${r.type}, ${r.keyType}>(${of}, ${quote(r.name)}, ${r.value}, ${r.given})` : `Db.loadedOne<${from.name}, ${r.type}>(${of}, ${quote(r.name)}, ${r.value})`);
    const made = loaded.reduce((of, r) => (this.readsLater ? marked(of, r) : `Db.attachOne<${from.name}, ${r.type}>(${of}, ${r.value}, ${quote(`${r.kind}:${r.name}`)})`), row);
    return this.const(`${row}Loaded`, `${type.name} | null`, `${row} === null ? null : ${made}`);
  }

  /** The rows of `parents` with `relations` loaded. `one`: there is one parent at most, and an integer key of it is compared as a value. */
  // @implements REL-1, REL-5, GEN-10
  private relations(model: Model, parents: string, from: RowType, type: RowType, parentColumns: readonly string[], relations: Relations, rowsName: string, one: boolean): string {
    const loaded = [...relations].map(([name, under]) => {
      const { decl, target, query, compiled, child, key, childKey } = this.loading(model, name, under, from, parentColumns);
      const parentKeys = this.const(`${name}ParentKeys`, `(${key.type} | null)[]`, `${parents}.map((r) => ${key.text})`);
      const keys = this.const(`${name}Keys`, `${key.type}[]`, `Db.distinct<${key.type}>(${parentKeys})`);
      const alone = one && decl.parentKeys === undefined && decl.limit === undefined && key.type === 'Int';
      const op = alone ? compileRelationOp({ ...decl, one: true }, this.resolver(target)) : compiled;
      const given = alone ? this.const(`${name}Key`, 'Int | null', `Db.first<Int>(${keys})`) : keys;
      const read = this.readChildren(model, name, target, op, child, alone ? [given] : this.keyParams(key.type, keys, op.bytes));
      // No key, no statement: DBModel sends none either.
      const rows = this.const(name, `${child.from.name}[]`, `${alone ? `${given} === null` : `${keys}.length === 0`} ? [] : ${read}`);
      const children = this.relations(target, rows, child.from, child.type, decl.select, under, name, one && query === null && isPrimaryKey(target, targetKeyCols(op)));
      const found = { name, kind: decl.kind, single: decl.kind !== 'hasMany', key: key.type, parentKeys, keys, childType: child.type };
      if (op.equal === undefined || alone) return { ...found, children, childKeys: `${children}.map((r) => ${childKey.text})` };
      const childKeys = this.const(`${name}ChildKeys`, `(${key.type} | null)[]`, `${children}.map((r) => ${childKey.text})`);
      const asked = this.const(`${name}Asked`, `${key.type}[]`, `Db.keysToMatch<${key.type}>(${keys}, ${childKeys}, ${decl.kind === 'belongsTo'})`);
      const equal = this.const(`${name}Equal`, `_Pair<Int, ${key.type}>[]`, `${asked}.length === 0 ? [] : ${this.equalKeys(target, op, child, key.type, this.keyForms(model, target, op), asked)}`);
      const keyed = this.const(`${name}Keyed`, `_Pair<${key.type}, ${child.type.name}>[]`, `${equal}.length === 0 ? [] : Db.withEqualKeys<${key.type}, ${child.type.name}>(${children}, ${childKeys}, ${asked}, ${equal})`);
      return {
        ...found,
        children: this.const(`${name}Rows`, `${child.type.name}[]`, `${equal}.length === 0 ? ${children} : ${keyed}.map((r) => r.b)`),
        childKeys: this.const(`${name}RowKeys`, `(${key.type} | null)[]`, `${equal}.length === 0 ? ${childKeys} : ${keyed}.map((r) => r.a)`),
      };
    });
    if (loaded.length === 0) return parents;
    this.declare(type);
    return loaded.reduce((rows, r) => {
      const value = this.readsLater
        ? this.language !== 'rust'
          ? `Db.loadedManyKeyed<${from.name}, ${r.childType.name}, ${r.key}>(${rows}, ${quote(r.name)}, ${r.children}, ${r.childKeys}, ${r.keys})`
          : `Db.loadedMany<${from.name}, ${r.childType.name}, ${r.key}>(${rows}, ${quote(r.name)}, ${r.children}, ${r.childKeys})`
        : `Db.attach<${from.name}, ${r.childType.name}, ${r.key}>(${rows}, ${r.parentKeys}, ${r.children}, ${r.childKeys}, ${quote(`${r.kind}:${r.name}`)}, ${r.single})`;
      return this.const(`${rowsName}With${cap(r.name)}`, `${from.name}[]`, value);
    }, parents);
  }

  // ── conditions ─────────────────────────────────────────────────────────────────────────────

  /** The condition of each list of key tuples without the table of the model in it, by its text with that. */
  // @implements SQL-2
  private readonly tupleTexts = new Map<string, string>();

  /**
   * `conds` for a read that names its table otherwise than the model: the columns of the key tuples in them stand alone, as every
   * column of the model does. The name is a text of the caller's, of one table or of more, and is not taken apart.
   */
  // @implements GEN-2, SQL-2
  private unqualified(conds: Conds): Conds {
    return conds.map((c) => {
      if (isOrCond(c)) return { ...c, conditions: c.conditions.map((group) => (Array.isArray(group) ? this.unqualified(group as Conds) : group)) };
      const [text, ...values] = Array.isArray(c) ? (c as readonly unknown[]) : [];
      return typeof text === 'string' ? [this.tupleTexts.get(text) ?? text, ...values] : c;
    }) as Conds;
  }

  /** `named`: the read names its table otherwise than the model. */
  // @implements GEN-2
  private record(conds: Conds, qualifier?: string, model?: Model, named = false): ConditionObject {
    return condsToRecord(named ? this.unqualified(conds) : conds, getTypeCast(this.dialect), qualifier, model) as ConditionObject;
  }

  // @implements GEN-4, GEN-15
  private optional(model: Model, o: Optional, qualifier?: string, named = false): Item {
    // The table types an array of values; a model that reads a query has none.
    const w = compileWhere(this.record([o.value] as Conds, qualifier, model, named), this.dialect, this.columnTypes(model), qualifier ?? this.tableOf(model), qualifier === undefined && model._resolveQuery() !== null);
    return { skipped: o.skipped, sql: w.sql, params: w.params };
  }

  /** The items of a WHERE after the conditions that stay: those that may be left out, and the subqueries with some. */
  // @implements GEN-15, COND-6
  private items(model: Model, optional: readonly Optional[], subqueries: readonly SubqueryWithOptional[], named = false): Item[] {
    return [
      ...optional.map((o) => this.optional(model, o, undefined, named)),
      ...subqueries.flatMap((s) => {
        // As it is written: `compileWhere` puts one that holds an OR in parentheses, and the first and the last item would split them.
        const [token] = Object.values(this.record([s.condition] as unknown as Conds)) as DBToken[];
        const params: unknown[] = [];
        const subquery = s.condition[1] as { readonly tableName: string; readonly conditions: readonly unknown[] };
        const sql = token.compile(params, undefined, formatterFor(this.dialect, this.tableOf(model), this.columnTypes(model)));
        return subqueryItems({ sql, params }, subquery.conditions.length > 0, s.optional.map((o) => this.optional(((o.value as readonly [Column, unknown])[0].modelClass ?? model) as Model, o, subquery.tableName)));
      }),
    ];
  }

  /**
   * `keys IN …`: the rows are written out, or are those of `source`, each called `param`. One list per key column, or one list
   * of tuples, as the dialect takes them.
   */
  // @implements SQL-2
  keyTuples(model: Model, keys: readonly Column[], rows: readonly (readonly Expr[])[], source?: { readonly rows: Expr; readonly param: string }): Conds[number] {
    const types = keys.map((k) => this.sqlTypeOf(k));
    const cell = (c: Expr, i: number): Dyn => this.argument(new Dyn(c, this.dialect), keys[i], 'tuple').bindTo(types[i]);
    const cells = rows.map((r) => r.map((c, i) => cell(c, i).inRecord()));
    const typeOf = (i: number): PType => {
      const all = cells.map((r) => r[i].type);
      const known = all.find((t) => t !== 'null') ?? 'null';
      return all.some((t) => t === 'null' || nonNull(t) !== t) ? orNull(known) : known;
    };
    const list = (one: (r: readonly Expr[]) => string, type: PType): string => {
      if (source === undefined) return this.const('keys', this.typed({ arr: type }), `[${cells.map(one).join(', ')}]`);
      const text = one(cells[0]);
      return text === source.param ? source.rows.text : this.const('keys', this.typed({ arr: type }), `${source.rows.text}.map((${source.param}) => ${text.startsWith('{') ? `(${text})` : text})`);
    };
    if (keys.length === 1) return this.in(keys[0], expr(list((r) => r[0].text, typeOf(0)), { arr: typeOf(0) }));
    const bytes = keys.map((_, i) => nonNull(typeOf(i)) === 'bytes');
    if (this.dialect !== 'sqlite') return this.tuples(model, keys, types, keys.map((_, i) => list((r) => r[i].text, typeOf(i))), bytes, keys.map((_, i) => givenAs(typeOf(i))));
    // SQLite takes bytes in hex in the list of tuples.
    // Where a value may be null, its place tells it before the value is put in the form its column takes.
    const held = rows.map((r) => r.map((c, i) => ({ place: c.text, isNull: c.type === 'null', text: new Dyn({ ...c, type: nonNull(c.type) }, this.dialect).bindTo(types[i]).inRecord().text })));
    const row: RowType = { obj: Object.fromEntries(keys.map((_, i) => [String(i), typeOf(i)])), name: '' };
    const { type } = this.rowKey(row, Object.keys(row.obj));
    const nullable = Object.values(row.obj).some((t) => nonNull(t) !== t);
    const pair = (r: (typeof held)[number]): string => r.slice(0, -1).reduceRight((b, a) => `{ a: ${a.text}, b: ${b} }`, r[r.length - 1].text);
    const text = (r: (typeof held)[number]): string => (r.some((c) => c.isNull) ? 'null' : r.filter((_, i) => nonNull(typeOf(i)) !== typeOf(i)).reduce((whole, c) => `${c.place} === null ? null : ${whole}`, nullable ? `(${pair(r)})` : pair(r)));
    const pairs = source === undefined ? `[${held.map(text).join(', ')}]` : `${source.rows.text}.map((${source.param}) => ${text(held[0]).startsWith('{') ? `(${text(held[0])})` : text(held[0])})`;
    const given = this.const('keys', nullable ? `(${type} | null)[]` : `${type}[]`, pairs);
    return this.tuples(model, keys, types, [this.tuplesOf(nullable ? `Db.distinct<${type}>(${given})` : given, type)], bytes);
  }

  /** The rows a write gave the keys of. */
  // @implements GEN-5, SQL-2
  writtenKeys(written: Keys): Conds[number] {
    const keys = this.primaryKey(written.model);
    const names = columnsToNames(keys);
    const rows = { rows: expr(written.text, { arr: written.row }), param: 'k' };
    if (written.typed !== true && (keys.length === 1 || this.dialect === 'sqlite')) {
      const key = this.rowKey(written.row, names);
      const list = this.const('writtenKeys', `${key.type}[]`, `Db.distinct<${key.type}>(${written.text}.map((r) => ${key.text}))`);
      const types = keys.map((k) => this.sqlTypeOf(k));
      return keys.length === 1 ? this.in(keys[0], expr(list, { arr: this.typeOfColumn(types[0]) })) : this.tuples(written.model, keys, types, [this.tuplesOf(list, key.type)]);
    }
    return this.keyTuples(written.model, keys, [names.map((n) => expr(`k.${n}`, written.row.obj[n]))], rows);
  }

  // @implements SQL-2
  private in(key: Column, list: Expr): Conds[number] {
    return [key, new Dyn(list, this.dialect).bindTo(this.sqlTypeOf(key))] as never;
  }

  // @implements SQL-2
  private tuples(model: Model, keys: readonly Column[], types: readonly string[], values: readonly string[], bytes: readonly boolean[] = [], given: readonly (Given | undefined)[] = []): Conds[number] {
    const others = keys.map((k) => (k.modelClass === model || k.tableName === tableNameOf(model) ? undefined : k.tableName));
    const text = (qualify: true | 'others'): string => tupleInPredicate(this.dialect, this.tableOf(model), columnsToNames([...keys]), types.map((type, i) => (bytes[i] ? BYTES : type)), model._resolveQuery() !== null, qualify, others, given);
    const predicate = text(true);
    this.tupleTexts.set(predicate, text('others'));
    return [predicate, values.map((v) => new Raw(v))] as never;
  }

  /** `created.values[0][0]`: a key of the one row written. */
  // @implements GEN-5
  writtenValue(written: Keys, column: string): Expr {
    const row = this.memo(`one:${written.text}`, () => this.one(expr(written.text, { arr: written.row }), `${written.text}Row`).text);
    return { ...expr(`${row}.${column}`, written.row.obj[column]), column: true };
  }

  /**
   * `{ key, values }`, as `create` / `update` / `delete` with `returning: true` give it. Key columns of different types
   * have no list of one type to be in: `values` is then a list of `<Model>Key`.
   */
  // @implements GEN-5, GEN-7
  pkeyResult(written: Keys): Expr {
    const names = Object.keys(written.row.obj);
    const types = names.map((n) => written.row.obj[n]);
    const mixed = types.some((t) => tsType(t) !== tsType(types[0]));
    const type: RowType = { obj: { key: { arr: 'string' }, values: { arr: mixed ? written.row : { arr: types[0] } } }, name: `${shortName(written.model)}PkeyResult`, keys: nameOf(written.model) };
    if (mixed) return expr(`{ key: ${jsonArray(names)}, values: ${written.text} }`, type);
    return expr(`{ key: ${jsonArray(names)}, values: ${written.text}.map((r) => [${names.map((n) => `r.${n}`).join(', ')}]) }`, type);
  }

  // ── writes ─────────────────────────────────────────────────────────────────────────────────

  // @implements GEN-2, GEN-4
  insert(model: Model, values: readonly Pair[], conflict: Conflict, returning: boolean, call: Call): Keys | undefined {
    const [ports, skipped] = this.ports('values', model, values);
    if (Object.keys(ports).length === 0) throw new Unsupported('a create needs at least one value');
    const op = this.compile(model, 'Insert', { ...ports, ...conflictPorts(conflict) }, returning);
    const given = (c: string): string => {
      if (skipped.has(c)) throw new Unsupported(`MySQL returns the primary key a create was given: '${c}' cannot be left out`);
      return this.slot(ports[`values.${c}`]);
    };
    const fixed = this.keysGiven(model, returning, conflict.onConflict);
    return this.write(model, op, this.writing(op, call, model, skipped, [], this.places(op, ports, fixed)), returning, call, undefined, undefined, (row) => `[{ ${row(given)} }]`);
  }

  // @implements GEN-2, GEN-4, MODEL-3
  update(model: Model, conds: readonly Condition[], values: readonly Pair[], returning: boolean, call: Call): Keys | undefined {
    const [ports, skipped] = this.ports('set', model, values);
    if (Object.keys(ports).length === 0) throw new Unsupported('an update needs at least one value');
    const [where, optional] = this.own(model, conds, 'UPDATE');
    // A column that is written as the condition has it stays.
    const text = (v: unknown): string => (v instanceof Dyn ? v.expr.text : this.slot(v instanceof DBToken ? v.value : v));
    const kept = Object.keys(where).filter((c) => `set.${c}` in ports && !Array.isArray(where[c]) && text(where[c]) === text(ports[`set.${c}`]));
    const op = this.compile(model, 'Update', { ...ports, where, scope: this.scopeOf(model), kept: kept.join() }, returning);
    return this.write(model, op, this.writing(op, call, model, skipped, optional, this.places(op, ports, this.keysGiven(model, returning))), returning, call);
  }

  // @implements GEN-2, MODEL-3
  remove(model: Model, conds: readonly Condition[], returning: boolean, call: Call): Keys | undefined {
    const [where, optional] = this.own(model, conds, 'DELETE');
    const op = this.compile(model, 'Delete', { where, scope: this.scopeOf(model) }, returning);
    return this.write(model, op, this.writing(op, call, model, new Map(), optional), returning, call);
  }

  // @implements CRUD-8, GEN-2
  insertMany(model: Model, rows: BatchRows, conflict: Conflict, returning: boolean, call: Call): Keys | undefined {
    const { autoInc } = getPrimaryKey(model);
    // MySQL makes the value of a record that has none, and its key is known another way: such records are a statement of their own.
    const made = returning && this.dialect === 'mysql' ? autoInc : null;
    const batch = this.batch(model, rows, made);
    // MySQL makes a 0 too: a run of records that have it is written as given, and its keys are known as those of records with none.
    const auto = made !== null && batch.columns.includes(made) ? made : null;
    const groups = auto !== null || batch.skipped.length > 0 || rows.size !== undefined ? batch.groups(undefined, auto) : undefined;
    const ports = Object.fromEntries([...batch.columns.map((c) => [`values.${c}`, groups === undefined ? batch.list(c) : new Raw(groups.column(c))]), ...Object.entries(batch.bySql).map(([c, sql]) => [`values.${c}`, sql])]);
    if (made !== null && made in batch.bySql) throw new Unsupported(`MySQL returns the primary key a create was given: '${made}' needs a value, which is not SQL`);
    const insert = (values: Record<string, unknown>): TxOp => this.compile(model, 'Insert', { batch: 'true', bytes: batch.bytes, ...values, ...conflictPorts(conflict) }, returning, groups === undefined ? batch.records : () => groups.rows);
    const op = insert(ports);
    const none = auto !== null && batch.skipped.includes(auto) ? `${groups!.flag(auto)} || ` : '';
    const without = auto !== null ? { when: `${none}${groups!.zero()}`, op: insert(Object.fromEntries(Object.entries(ports).filter(([c]) => c !== `values.${auto}`))) } : undefined;
    const skipped = new Map(batch.skipped.map((c) => [c, groups!.flag(c)]));
    return this.write(model, op, this.writing(op, call, model, skipped, [], this.placesOf(op, batch, [...(op.keys?.given ?? []), ...(auto === null ? [] : [auto])])), returning, call, groups, groups === undefined ? noRecord(rows) : undefined, (row) => `${batch.records()}.map((r) => ({ ${row((c) => `r.${c}`)} }))`, without);
  }

  // @implements CRUD-6, CRUD-8, MODEL-3
  updateMany(model: Model, rows: BatchRows, keys: readonly Column[], returning: boolean, call: Call): Keys | undefined {
    const batch = this.batch(model, rows);
    const names = columnsToNames([...keys]);
    for (const { family, columnName } of keys) if (family !== undefined) checkUse(family, columnName, 'key');
    for (const k of names) if (!batch.columns.includes(k)) throw new Unsupported(`updateMany: a record has no key column '${k}'`);
    for (const k of names) if (batch.skipped.includes(k)) throw new Unsupported(`updateMany: the key column '${k}' cannot be left out`);
    // What writes no column of any record sends nothing, as DBModel does.
    const set = batch.columns.filter((c) => !names.includes(c));
    const idle = set.length > 0 && Object.keys(batch.bySql).length === 0 && set.every((c) => batch.skipped.includes(c));
    const groups = rows.size === undefined ? undefined : batch.groups(idle ? set : []);
    const none = groups !== undefined ? (idle ? `Db.distinct<Int>(${groups.rows}.map((r) => r.${SENT})).length === 0` : undefined) : idle ? batch.idle(set) : noRecord(rows);
    const list = (c: string): unknown => (groups === undefined ? batch.list(c) : new Raw(groups.column(c)));
    const ports = Object.fromEntries([
      ...batch.columns.map((c) => [`${names.includes(c) ? 'key' : 'set'}.${c}`, list(c)]),
      ...batch.skipped.map((c) => [`skip.${c}`, list(flag(c))]),
      ...Object.entries(batch.bySql).map(([c, sql]) => [`set.${c}`, sql]),
    ]);
    const op = this.compile(model, 'Update', { batch: 'true', bytes: batch.bytes, ...ports, scope: this.scopeOf(model) }, returning, groups === undefined ? batch.records : () => groups.rows);
    return this.write(model, op, this.writing(op, call, model, new Map(), [], this.placesOf(op, batch, names)), returning, call, groups, none);
  }

  /** A statement that is not of a model. @returns the number of its rows, kept in `name`; none is kept with no name. */
  // @implements RAW-2, GEN-2, RAW-2-3
  execute(statement: { sql: string; params: readonly unknown[] }, db: string | undefined, name: string | undefined): Expr {
    const call = `Db.runSQL(${quote(marked(statement.sql))}, [${this.slots(statement.sql, statement.params)}]${db === undefined ? '' : `, ${quote(db)}`})`;
    if (name !== undefined) return expr(this.const(name, 'Int', call), 'int');
    this.run(call);
    return expr('', 'int');
  }

  // ── transaction() and withWriter() ─────────────────────────────────────────────────────────

  /** `body`, the call of a step, in a transaction or on the writer of the database `db`. */
  // @implements GEN-3
  scope(op: 'transaction' | 'withWriter', body: Expr, db: string | undefined, options: Readonly<Record<string, unknown>>): Expr {
    const args = [`() => ${body.text}`, db === undefined ? 'null' : quote(db)];
    if (op === 'transaction') {
      const given = TRANSACTION_OPTIONS.map((name) => `${name}: ${this.slot(options[name])}`);
      args.push(Object.values(options).every((v) => v === undefined) ? 'null' : `{ ${given.join(', ')} }`);
    }
    return expr(`Db.${op}(${args.join(', ')})`, body.type);
  }

  /** What a {@link scope} gives, in a variable. */
  // @implements GEN-3
  given(name: string, scope: Expr): Expr {
    return expr(this.const(name, this.typed(scope.type), scope.text), scope.type);
  }

  /** The keys a write gave, as a step gives them back: a list of rows, which is {@link Keys} again where it arrives. */
  // @implements GEN-3, GEN-5
  keyRows(written: Keys): Expr {
    return expr(written.text, { arr: { ...written.row, keyOf: written.model } });
  }

  /** The {@link Keys} of {@link keyRows}. */
  // @implements GEN-3, GEN-5
  keysOfRows(rows: Expr): Keys | undefined {
    const row = elementOf(rows.type);
    return typeof row === 'object' && 'obj' in row && row.keyOf !== undefined ? { text: rows.text, model: row.keyOf as Model, row, typed: true } : undefined;
  }

  /** The conditions of an UPDATE / DELETE: at least one of its own stays in every call. */
  // @implements MODEL-3
  private own(model: Model, conds: readonly Condition[], what: string): [ConditionObject, Item[]] {
    const [always, optional, subqueries] = split(conds);
    const record = this.record(always, undefined, model);
    // A subquery stays in every call, with fewer conditions or none.
    if (compileWhere(record, this.dialect).sql === '' && subqueries.length === 0 && !optional.some((o) => o.either)) throw new Unsupported(`${what} requires a condition that is never left out`);
    return [record, this.items(model, optional, subqueries)];
  }

  /** A condition the application's models give at each read, in the place of what may be another at another call: TypeScript has them. */
  // @implements GEN-19-1, GEN-8
  private now(model: Model, said: Said): ConditionObject | undefined {
    if (!this.spec.models || this.spec.stays(model, said)) return undefined;
    this.asksNow = true;
    return { [askedNow(nameOf(model), said)]: true };
  }

  /** A statement has a condition that is asked for at each read. */
  asksNow = false;

  /** What the statement takes of the declaration of `model` stays the same at every call, or it is not generated. */
  // @implements GEN-19-1
  private asks(model: Model, option: 'order' | 'filter' | 'group' | 'query'): void {
    this.spec.keeps(model, { option });
  }

  // @implements QM-1, GEN-19-1
  private queryText(model: Model): { sql: string; params: unknown[] } | null {
    this.asks(model, 'query');
    return model._resolveQuery();
  }

  // @implements MODEL-3, GEN-19-1
  private filterOf(model: Model, qualifier?: string): ConditionObject | undefined {
    this.asks(model, 'filter');
    return findFilterOf(model, this.dialect, qualifier);
  }

  // @implements MODEL-3, MODEL-3-1
  private scopeOf(model: Model): ScopeFragment {
    const { dialect } = this;
    return (qualifier) => defaultFilterFragment(this.filterOf(model, qualifier), formatterFor(dialect, this.tableOf(model), this.columnTypes(model), model._resolveQuery() !== null));
  }

  /** The values of a write, and what leaves each out. */
  // @implements GEN-4
  private ports(family: 'values' | 'set', model: Model, values: readonly Pair[]): [Record<string, unknown>, Map<string, string>] {
    const skipped = new Map<string, string>();
    const ports: Record<string, unknown> = {};
    for (const [column, given] of values) {
      if (given instanceof Optional) skipped.set(column.columnName, given.skipped);
      ports[`${family}.${column.columnName}`] = this.stored(model, column, given instanceof Optional ? given.value : given);
    }
    return [ports, skipped];
  }

  /** The types of the documents the methods write, by which the binding file of TypeScript says what each one does not have. */
  private readonly documents = new Set<string>();
  /** The records in those documents: each keeps what the caller gave. */
  private readonly documentRecords = new Set<string>();

  // @implements GEN-12-4
  isRecord(type: RowType): boolean {
    return this.documentRecords.has(type.name);
  }

  // @implements GEN-12-4
  isDocument(type: RowType): boolean {
    return type.gaps !== undefined && this.documents.has(type.name);
  }

  /** `v` as the text of a JSON document. */
  // @implements GEN-12-4
  private document(v: Dyn): Dyn {
    const apart = this.language === 'typescript';
    const visit = (t: PType): void => {
      const of = nonNull(t);
      if (typeof of !== 'object' || 'opt' in of) return;
      if ('arr' in of) return visit(of.arr);
      this.documentRecords.add(of.name);
      if (of.gaps !== undefined) this.documents.add(of.name);
      Object.values(of.obj).forEach(visit);
    };
    // A JSON column is its text in the other languages, in a row and in an argument alike.
    if (!apart && nonNull(v.expr.type) === 'string') return v;
    if (apart) visit(v.expr.type);
    return v.asJson(apart);
  }

  /**
   * Is a value of the column sent as the text of a JSON document? A list is on the databases without arrays, and in a batch
   * (`many`) on PostgreSQL too, which has no array of arrays of different lengths.
   */
  // @implements GEN-12-4, COL-8, SQL-2
  private isDocumentColumn(column: Column, many: boolean): boolean {
    const type = this.sqlTypeOf(column);
    return /^jsonb?$/i.test(type) || ((this.dialect !== 'postgres' || many) && arrayElementType(type) !== null);
  }

  /** `value`, an argument of the method, which `column` takes. */
  // @implements COL-4, GEN-11
  argument(value: Dyn, column: Column, use: Use): Dyn {
    const { family, columnName } = column;
    const argument = value.argument();
    if (family !== undefined && argument !== undefined) checkArgument(family, columnName, argument, use, this.dialect);
    return value;
  }

  /** A value as the column writes it: a JSON column takes the text of the document. */
  // @implements GEN-2
  private stored(model: Model, column: Column, value: unknown, many = false): unknown {
    if (value instanceof Dyn) return this.isDocumentColumn(column, many) ? this.document(this.argument(value, column, 'write')) : this.argument(value, column, 'write');
    if (many && Array.isArray(value) && this.dialect === 'postgres' && arrayElementType(this.sqlTypeOf(column)) !== null) {
      if (column.family !== undefined) checkValue(column.family, column.columnName, value, this.dialect);
      return listColumnJson('postgres', value);
    }
    assertValue(value, column.columnName);
    return serializeRecord(model, { [column.columnName]: value }, getTypeCast(this.dialect))[column.columnName];
  }

  // @implements GEN-2, GEN-5, SQL-2
  private compile(model: Model, component: 'Insert' | 'Update' | 'Delete', ports: Record<string, unknown>, returning: boolean, records?: () => string): TxOp {
    if (model._resolveQuery() !== null) throw new Unsupported(`${nameOf(model)} is read by its QUERY, and is not written to: write to the model of the table`);
    const pkey = getPrimaryKey(model);
    const returned = returning ? { returning: pkey.columns.join(', '), pk: pkey.columns.join(','), ...(pkey.autoInc === null ? {} : { autoInc: pkey.autoInc }) } : {};
    const op = compileWriteNode({ component, ports: { table: model.getUpdateTableName(), ...ports, ...returned } } as Parameters<typeof compileWriteNode>[0], this.dialect, this.resolver(model), uncastColumns(model), this.columnTypes(model));
    if (records === undefined) return op;
    // A batch's one JSON `?` takes the records.
    const bound = (p: unknown): unknown => (isBatchRows(p) ? new Raw(records()) : p);
    const shape = op.shape && { ...op.shape, lists: op.shape.lists.map((l) => (l.tailParams === undefined ? l : { ...l, tailParams: l.tailParams.map(bound) })) };
    const read = <R extends KeyRead | null>(r: R): R => (r === null ? r : { ...r, params: r.params.map(bound) });
    const keys = op.keys?.plan == null ? op.keys : { ...op.keys, plan: { ...op.keys.plan, before: read(op.keys.plan.before), after: read(op.keys.plan.after), duplicates: read(op.keys.plan.duplicates) } };
    return { ...op, params: op.params.map(bound), ...(shape === undefined ? {} : { shape }), ...(keys === undefined ? {} : { keys }) };
  }

  /**
   * Where a method hook finds the values a write gives its columns, for {@link callName}. `name=2` is the third param of the
   * statement, counted through its parts with what a call leaves out; `name=@` is the field `name` of each record, in every
   * param that is a list of records. With `!` for the `=` the hook reads the value and cannot set it: one of `fixed`. With an
   * `x` at the end the statement takes bytes in hex, which are base64 to the hook. A value that is SQL (`dbNow()`) has no place.
   */
  // @implements GEN-13, GEN-13-1
  private places(op: TxOp, ports: Record<string, unknown>, fixed: readonly string[]): readonly string[] {
    const isSql = (v: unknown): boolean => v instanceof DBToken && !(v instanceof Dyn);
    const places: string[] = [];
    let at = 0;
    for (const list of op.shape!.lists) {
      for (const { column, sql, params = [] } of list.items) {
        if (column !== undefined && params.length === 1 && !isSql(ports[`values.${column}`] ?? ports[`set.${column}`])) places.push(`${column}${fixed.includes(column) ? '!' : '='}${at}${sql.includes('unhex(?)') ? 'x' : ''}`);
        at += params.length;
      }
      at += list.tailParams?.length ?? 0;
    }
    // Of the keys a create gives back, some are the values of the call: a hook cannot give others in their place.
    const given = op.keys !== undefined && op.keys.plan !== null && (op.keys.given.length > 0 || op.keys.idOrGiven === true);
    return given ? [...places, '!'] : places;
  }

  /** {@link places} of a batch: a column some record may leave out is read only, as `fixed` is. */
  // @implements GEN-13, GEN-13-1
  private placesOf(op: TxOp, batch: Batch, fixed: readonly string[]): readonly string[] {
    const place = (column: string): number | '@' => (this.dialect === 'postgres' ? op.params.findIndex((p) => (p as { __batchArray?: { column?: string } } | null)?.__batchArray?.column === column) : '@');
    const hex = this.dialect === 'postgres' ? [] : batch.bytes.split(',');
    return batch.columns.map((c) => `${c}${fixed.includes(c) || batch.skipped.includes(c) ? '!' : '='}${place(c)}${hex.includes(c) ? 'x' : ''}`);
  }

  /** The columns whose values MySQL is asked for the keys of the written rows by, or that are those keys. */
  // @implements GEN-13, CRUD-4-1
  private keysGiven(model: Model, returning: boolean, conflict: Column | Column[] = []): readonly string[] {
    return returning && this.dialect === 'mysql' ? [...getPrimaryKey(model).columns, ...columnsToNames([conflict].flat())] : [];
  }

  /** A write as a statement: whole, or from the first list with an item that may be left out on, in parts. */
  // @implements GEN-15, GEN-13-1
  private writing(op: TxOp, call: Call, model: Model, skipped: ReadonlyMap<string, string>, optional: readonly Item[], places: readonly string[] = []): Statement {
    const name = this.callName(model, call.op, places);
    const shape = op.shape && joined(op.shape);
    const varies = (l: StatementList): boolean => l.items.some((i) => i.column !== undefined && skipped.has(i.column)) || (optional.length > 0 && l === shape!.lists[shape!.lists.length - 1]);
    const from = shape === undefined ? -1 : shape.lists.findIndex(varies);
    if (from < 0) {
      const sql = op.sql;
      // An INSERT has no rows to choose. The WHERE of the others is the last thing before their RETURNING.
      if (call.op === 'create' || call.op === 'createMany') return { sql, params: op.params, call: name };
      const end = sql.lastIndexOf(' RETURNING ');
      const head = end < 0 ? sql : sql.slice(0, end);
      return { sql, params: op.params, call: name, where: { lead: head.includes(' WHERE ') ? ' AND ' : ' WHERE ', at: this.position(head), paramsAt: op.params.length } };
    }
    const head = textOf({ head: shape!.head, lists: shape!.lists.slice(0, from) });
    const parts = shape!.lists.slice(from).map((l, i, rest) => this.part(
      l,
      [...l.items.map((item) => ({ skipped: (item.column === undefined ? undefined : skipped.get(item.column)) ?? 'false', sql: item.sql, params: item.params ?? [] })), ...(i === rest.length - 1 ? optional : [])],
      l.lead === ' SET ',
      i === rest.length - 1 ? laterOf(op.keys?.plan) : 0,
    ));
    return { sql: head.sql, params: head.params, call: name, parts: parts.join(', ') };
  }

  /**
   * @param none When it holds, the write sends nothing: in {@link groups}, of one of them.
   * @param given The rows of a create by what it gives, of which `row` writes one.
   * @param other The write whose keys are the answer where `when` holds.
   */
  // @implements GEN-1, GEN-5
  private write(model: Model, op: TxOp, s: Statement, returning: boolean, call: Call, groups?: Groups, none?: string, given?: (row: (value: (column: string) => string) => string) => string, other?: { readonly when: string; readonly op: TxOp }): Keys | undefined {
    const pkey = getPrimaryKey(model);
    const name = call.name ?? 'written';
    const keys = op.keys;
    const db = this.databaseOf(model);
    if (groups !== undefined || none !== undefined) {
      const asked = `Db.writable(${quote(s.call ?? '')}, ${db === undefined ? 'null' : quote(db)})`;
      // The application writes each slice: of no record it writes none.
      if (groups?.sliced !== true) this.run(asked);
      else if (none !== undefined) this.const('sent', 'Int', `${groups.list}.length === 0 ? 0 : ${asked}`);
    }
    if (!returning || keys?.plan === null) {
      const run = this.leaf('writeSQL', s, { db: this.databaseOf(model) });
      if (groups === undefined && none === undefined) this.run(run);
      else if (groups === undefined) this.const(name, 'Int', `${none} ? 0 : ${run}`);
      else this.run(`${groups.list}.map((${groups.param}) => ${none === undefined ? run : `(${none} ? 0 : ${run})`})`);
      if (!returning) return undefined;
    }
    // The class of a key is the application's when `values` is a list of it ({@link pkeyResult}).
    const mixed = new Set(pkey.columns.map((c) => sqlTypeToBcScalar(this.columnTypes(model)[c]))).size > 1;
    const { read, type } = this.readRow(model, pkey.columns, `${mixed ? '' : '_'}${shortName(model)}Key`);
    const own = (text: string): Keys => {
      this.declare(type);
      return { text: this.const(`${name}Keys`, `${type.name}[]`, text), model, row: type, typed: true };
    };
    if (keys?.plan === null) return own(given!((value) => pkey.columns.map((c) => `${c}: ${value(c)}`).join(', ')));
    // @implements CRUD-4-1
    const one = (of: TxOp, row: RowType): string => this.leaf('writeReturning', s, { type: row.name, db: this.databaseOf(model), cast: this.castOf(read, model), later: laterOf(of.keys?.plan) }, this.keysOf(of, s));
    // @implements CRUD-4-1
    const made = keys !== undefined && (keys.given.length > 0 || keys.idOrGiven === true);
    // Beside what the call gave, the insert id, if it is of a column. No row was written where there is no row.
    const id = keys?.plan.idColumn;
    const row: RowType = !made ? type : { obj: id === '' ? { [NOTHING]: { opt: 'int' } } : { [id!]: type.obj[id!] }, name: `_${shortName(model)}Made` };
    this.declare(row);
    // @implements CRUD-4-1
    const run = other === undefined ? one(op, row) : `(${other.when} ? ${one(other.op, row)} : ${one(op, row)})`;
    const text = this.const(name, `${row.name}[]`, groups === undefined ? (none === undefined ? run : `${none} ? [] : ${run}`) : `Db.concat<${row.name}>(${groups.list}.map((${groups.param}) => ${none === undefined ? run : `(${none} ? [] : ${run})`}))`);
    if (!made) return { text, model, row: type };
    if (id === '') return own(`${text}.length === 0 ? [] : ${given!((value) => pkey.columns.map((c) => `${c}: ${value(c)}`).join(', '))}`);
    return own(`${text}.map((r) => (${given!((value) => pkey.columns.map((c) => `${c}: ${c !== id ? value(c) : keys!.idOrGiven === true ? `r.${c} === 0 ? ${value(c)} : r.${c}` : `r.${c}`}`).join(', ')).slice(1, -1)}))`);
  }

  /** `keys` of a write, as its leaf takes them. */
  // @implements CRUD-4-1
  private keysOf(op: TxOp, s: Statement): string {
    const plan = (s.parts === undefined ? keysOfWhole(op) : op.keys)?.plan;
    if (plan == null) return 'null';
    const read = (r: KeyRead | null, later = 0): string => (r === null ? 'null' : `{ sql: ${quote(marked(r.sql, r.tail, s.parts ?? ''))}, params: [${this.slots(r.sql, r.params, later)}], tail: ${quote(r.tail)} }`);
    return `{ idColumn: ${quote(plan.idColumn)}, before: ${read(plan.before)}, after: ${read(plan.after, plan.anchorSql === '' ? laterOf(plan) : 1)}, anchorSql: ${quote(plan.anchorSql)}, counted: ${plan.counted}, skipsDuplicate: ${plan.skipsDuplicate}, duplicates: ${read(plan.duplicates)} }`;
  }

  /** The records of a batch write: a list per column on PostgreSQL, one list of records elsewhere. A null in the column `made` is left out. */
  // @implements SQL-2, CRUD-8, GEN-4, WRITE-1
  private batch(model: Model, rows: BatchRows, made: string | null = null): Batch {
    const all = rows.records;
    if (all.length === 0) throw new Unsupported('a batch write needs at least one record');
    const written = [...new Map(all.flatMap((r) => [...r.keys()]).map((c) => [c.columnName, c])).values()];
    if (written.length === 0) throw new Unsupported('a record needs at least one value');
    const bySql = this.bySql(model, rows, written);
    const columns = written.filter((c) => !(c.columnName in bySql));
    if (columns.length === 0) throw new Unsupported('a batch write needs a column with a value, which says how many rows there are: every one here is SQL');
    const names = columnsToNames(columns);
    const cell = (r: ReadonlyMap<Column, unknown>, c: Column): { value: Expr; skipped: string } => {
      const at = [...r].find(([k]) => k.columnName === c.columnName);
      const [v, skipped] = at === undefined ? [null, 'true'] : at[1] instanceof Optional ? [at[1].value, at[1].skipped] : [at[1], 'false'];
      const own = this.stored(model, c, v, true);
      const value = own instanceof Dyn ? own.inRecord() : this.constant(own, this.sqlTypeOf(c));
      if (c.columnName !== made || skipped !== 'false' || nonNull(value.type) === value.type && value.type !== 'null') return { value, skipped };
      return { value, skipped: value.type === 'null' ? 'true' : `${value.text} === null` };
    };
    const typeOf = (c: Column): PType => {
      const types = all.map((r) => cell(r, c).value.type);
      const known = types.find((t) => t !== 'null') ?? (this.isDocumentColumn(c, true) ? 'string' : nonNull(this.typeOfColumn(this.sqlTypeOf(c))));
      return types.some((t) => t === 'null' || nonNull(t) !== t) ? orNull(known) : known;
    };
    const skipped = columns.filter((c) => all.some((r) => cell(r, c).skipped !== 'false')).map((c) => c.columnName);
    const each = (one: (r: ReadonlyMap<Column, unknown>) => string): string =>
      rows.source === undefined ? `[${all.map(one).join(', ')}]` : `${rows.source.rows.text}.map((${rows.source.param}) => ${one(all[0])})`;
    const byColumn = this.dialect === 'postgres';
    const base = rows.source !== undefined && /^\w+$/.test(rows.source.rows.text) ? rows.source.rows.text : 'rows';
    const list = (name: string): Raw => {
      const c = columns.find((x) => x.columnName === name);
      if (!byColumn) return new Raw('records');
      if (c === undefined) return new Raw(this.const(`${base}${name}`, 'boolean[]', each((r) => cell(r, columns.find((x) => flag(x.columnName) === name)!).skipped)));
      return new Raw(this.const(`${base}_${name}`, this.typed({ arr: typeOf(c) }), each((r) => cell(r, c).value.text)));
    };
    /** A value when the record writes one of `set`: {@link Db.distinct} leaves out the null. */
    const sent = (r: ReadonlyMap<Column, unknown>, set: readonly string[]): string => `${left(r, set)} ? null : 1`;
    const left = (r: ReadonlyMap<Column, unknown>, set: readonly string[]): string => set.map((n) => cell(r, columns.find((c) => c.columnName === n)!).skipped).join(' && ');
    const idle = (set: readonly string[]): string => {
      if (rows.source === undefined) return all.map((r) => left(r, set)).join(' && ');
      return `Db.distinct<Int>(${rows.source.rows.text}.map((${rows.source.param}) => ${sent(all[0], set)})).length === 0`;
    };
    let records: string | undefined;
    let record: RowType | undefined;
    const recordList = (set: readonly string[] = []): string => (records ??= ((): string => {
      // The argument itself, when it already is a list of exactly these fields.
      const given = rows.source === undefined ? undefined : elementOf(rows.source.rows.type);
      if (given !== undefined && typeof given === 'object' && 'obj' in given && skipped.length === 0 && Object.keys(given.obj).sort().join() === [...names].sort().join()
        && columns.every((c) => cell(all[0], c).value.text === `${rows.source!.param}.${c.columnName}`)) {
        record = given;
        return rows.source!.rows.text;
      }
      const row = this.ofItsOwn({ obj: { ...Object.fromEntries(columns.map((c) => [c.columnName, typeOf(c)])), ...Object.fromEntries(skipped.map((c) => [flag(c), 'bool' as const])), ...(set.length > 0 ? { [SENT]: { opt: 'int' } as const } : {}) }, name: `_${this.entry}Record` });
      record = row;
      const fields = (r: ReadonlyMap<Column, unknown>): string => [
        ...columns.map((c) => `${c.columnName}: ${cell(r, c).value.text}`),
        ...skipped.map((n) => `${flag(n)}: ${cell(r, columns.find((c) => c.columnName === n)!).skipped}`),
        ...(set.length > 0 ? [`${SENT}: ${sent(r, set)}`] : []),
      ].join(', ');
      return this.const('records', `${row.name}[]`, each((r) => (rows.source === undefined ? `{ ${fields(r)} }` : `({ ${fields(r)} })`)));
    })());
    const groups = (told?: readonly string[], auto: string | null = null): Groups => {
      const list = recordList(told);
      const { name } = record!;
      // Records that leave out other columns are in another run, unless each says so to the statement.
      const bits = told !== undefined ? '0' : skipped.map((c, i) => `(r.${flag(c)} ? ${2 ** i} : 0)`).join(' + ') || '0';
      if (told === undefined && skipped.length > 52) throw new Unsupported('the records of a batch may leave out at most 52 columns');
      // Where MySQL makes the id of some records only, by a NULL or a 0, a negative number keeps each run of one kind apart.
      let by = bits;
      const zero = (row: string): string => (nonNull(record!.obj[auto!]) === record!.obj[auto!] ? `${row}.${auto} === 0` : `(${row}.${auto} ?? 1) === 0`);
      if (auto !== null) {
        const none = skipped.includes(auto) ? `r.${flag(auto)} ? 1 : ` : '';
        const mixed = this.const('mixed', 'boolean', `Db.distinct<Int>(${list}.map((r) => ${none}${zero('r')} ? 2 : 3)).length > 1`);
        by = `${mixed} ? -1 - (${bits}) - (${zero('r')} ? ${2 ** skipped.length} : 0) : ${bits}`;
      }
      return {
        sliced: rows.size !== undefined,
        list: this.const('batches', `_Pair<${name}, ${name}[]>[]`, `Db.batches<${name}>(${list}, ${list}.map((r) => ${by}), ${rows.size ?? 0})`),
        param: 'batch',
        rows: 'batch.b',
        column: (c) => `batch.b.map((r) => r.${c})`,
        flag: (c) => `batch.a.${flag(c)}`,
        zero: () => zero('batch.a'),
      };
    };
    const bytes = names.filter((n) => nonNull(typeOf(columns.find((c) => c.columnName === n)!)) === 'bytes').join();
    return { columns: names, bytes, bySql, skipped, list, records: () => recordList(), idle, groups };
  }

  /** The columns every record of a batch write writes by one SQL. The SQL is in the statement, which is one for all of them. */
  // @implements COND-8, CRUD-8
  private bySql(model: Model, rows: BatchRows, columns: readonly Column[]): Record<string, DBToken> {
    const out: Record<string, DBToken> = {};
    for (const c of columns) {
      const given = rows.records.map((r) => [...r].find(([k]) => k.columnName === c.columnName)?.[1]);
      const isSql = (v: unknown): v is DBToken => v instanceof DBToken && !(v instanceof Dyn);
      if (!given.some((v) => isSql(v instanceof Optional ? v.value : v))) continue;
      const texts = given.map((v) => {
        const params: unknown[] = [];
        const sql = isSql(v) ? v.compile(params, undefined, getSqlCastFormatter(this.dialect)) : undefined;
        return sql === undefined ? undefined : `${sql} ${params.map((p) => (p instanceof Dyn ? p.expr.text : String(p))).join()}`;
      });
      const ofRow = rows.source !== undefined && new RegExp(`\\b${rows.source.param}\\b`).test(texts[0] ?? '');
      if (texts.some((t) => t === undefined || t !== texts[0]) || ofRow) throw new Unsupported(`'${c.columnName}' is SQL that is not the same for every record of the batch; pass its value, or write the statement with execute()`);
      out[c.columnName] = this.stored(model, c, given[0]) as DBToken;
    }
    return out;
  }

  // ── types and text ─────────────────────────────────────────────────────────────────────────

  /** The name of a row: the model's when it has every column of it, and the relations it holds. */
  // @implements GEN-7
  private rowName(model: Model, columns: readonly string[], relations: Relations, entry = this.entry): string {
    const own = shortName(model);
    const all = this.columnsOf(model);
    const whole = columns.length === all.length && columns.every((c) => all.includes(c));
    return `${whole ? own : `${entry}${own}`}${withRelations(relations)}`;
  }

  // @implements GEN-14, TYPE-1
  private readRow(model: Model, columns: readonly string[], name: string, table = tableNameOf(model), entry = this.entry): { type: RowType; read: ReadRow } {
    const read = deriveReadRow(table, columns, this.resolver(model), entry);
    const row = elementOf(fromPortable(read.outType, name)) as RowType;
    if (Object.keys(row.obj).length !== columns.length) throw new Unsupported(`'${columns.join(', ')}' has a computed column: declare a query-based model, which gives it a type`);
    // Of one name they would be one type, of the class of one of them.
    const had = this.models.get(name);
    if (had !== undefined && declaredClass(had) !== declaredClass(model)) throw new Unsupported(`the rows of '${nameOf(had)}' (${tableNameOf(had)}) and of '${nameOf(model)}' (${tableNameOf(model)}) are both '${name}' in the generated code: rename one of the models`);
    this.models.set(name, model);
    // A row of the table has its primary key; one of a query of its own may not.
    const own = table === tableNameOf(model) && model._resolveQuery() === null ? new Set(getPrimaryKey(model).columns) : new Set<string>();
    const obj = Object.fromEntries(Object.entries(row.obj).map(([k, t]) => [k, own.has(k) ? nonNull(t) : elementOf(t) === undefined ? t : { opt: { arr: this.elementOfList(arrayElementType(this.resolver(model)(table, k))!, elementOf(t)!) } }]));
    return { type: { name, obj, model: nameOf(model) }, read };
  }

  /** The columns that arrive as something else than their declared type: the leaf reads them as declared. */
  // @implements COL-8, GEN-12
  private castOf(row: ReadRow, model: Model): string | undefined {
    const uncast = uncastColumns(model);
    const passthrough = this.language === 'typescript' && this.dialect !== 'sqlite' ? [] : Object.keys((elementOf(row.outType as PType) as RowType).obj).filter((c) => uncast.has(c));
    const bool = this.dialect === 'postgres' ? [] : Object.keys(row.materializers).filter((c) => row.materializers[c] === 'bool');
    const text = [
      ...(this.dialect === 'sqlite' ? row.decimals : []),
      ...(this.language === 'typescript' ? Object.keys((elementOf(row.outType as PType) as RowType).obj).filter((c) => this.columnTypes(model)[c] === 'TEXT[]') : []),
    ];
    if (bool.length === 0 && text.length === 0 && passthrough.length === 0) return undefined;
    const list = (columns: readonly string[]): string => (columns.length > 0 ? jsonArray(columns) : 'null');
    return `{ bool: ${list(bool)}, text: ${list(text)}, passthrough: ${list(passthrough)} }`;
  }

  /** A constant in the generated code. */
  // @implements GEN-4-1
  constant(v: unknown, sqlType?: string): Expr {
    const typeOf = (x: unknown): PType => {
      if (x === null || x === undefined) return 'null';
      if (typeof x === 'boolean') return 'bool';
      if (typeof x === 'bigint') return 'int';
      if (typeof x === 'number') return Number.isInteger(x) && (sqlType === undefined || sqlTypeToBcScalar(sqlType) !== 'float') ? 'int' : 'float';
      return Array.isArray(x) ? { arr: x.length === 0 ? 'null' : typeOf(x[0]) } : 'string';
    };
    return expr(v instanceof Date && sqlType !== undefined ? timeText(quote(v.toISOString()), sqlType, this.dialect) : this.slot(v), typeOf(v));
  }

  /** The method that makes the objects of a type, by its name. */
  private readonly makers = new Map<string, string>();

  /** The type of an object a method makes. */
  // @implements GEN-7
  resultType(obj: Record<string, PType>): RowType {
    const name = `${this.entry}Result`;
    this.makers.set(name, this.entry);
    return { obj, name };
  }

  /** A position in `sql`, counted as the strings of the language are. */
  // @implements GEN-13-1
  private position(sql: string): number {
    switch (this.spec.language) {
      case 'typescript':
        return sql.length;
      case 'python':
        return [...sql].length;
      default:
        return Buffer.byteLength(sql);
    }
  }

  // @implements GEN-15
  private part(list: StatementList, items: readonly Item[], needed: boolean, later = 0): string {
    const text = items.map((i) => `{ skipped: ${i.skipped}, sql: ${quote(i.sql)}, params: [${this.slots(i.sql, i.params)}] }`);
    return `{ lead: ${quote(list.lead)}, join: ${quote(list.join)}, items: [${text.join(', ')}], tail: ${quote(list.tail)}, tailParams: [${this.slots(list.tail, list.tailParams ?? [], later)}], needed: ${needed} }`;
  }

  /** The call of a leaf. Its options are written only when a statement has one: every field, as bc takes a record. */
  // @implements BC-1, GEN-13-1
  private leaf(name: string, s: Statement, o: { readonly db?: string; readonly guard?: Guard; readonly cast?: string; readonly later?: number; readonly type?: string }, key?: string, columns?: string): string {
    const guard = o.guard === undefined ? undefined : `{ limit: ${o.guard.limit}, model: ${o.guard.model === undefined ? 'null' : quote(o.guard.model)}, relation: ${quote(o.guard.relation)} }`;
    const options = [o.db, s.parts, guard, o.cast].every((x) => x === undefined)
      ? ''
      : `, { db: ${o.db === undefined ? 'null' : quote(o.db)}, parts: ${s.parts === undefined ? 'null' : `[${s.parts}]`}, guard: ${guard ?? 'null'}, cast: ${o.cast ?? 'null'} }`;
    const where = s.where ?? { lead: '', at: 0, paramsAt: 0 };
    const sql = marked(s.sql, ...(s.parts === undefined ? [] : [s.parts]));
    // A condition of a hook goes at `at` of the statement, after the mark of it.
    const at = s.parts === undefined && s.where !== undefined ? where.at + sql.length - s.sql.length : where.at;
    return `Db.${name}${o.type === undefined ? '' : `<${o.type}>`}(${quote(sql)}, [${this.slots(s.sql, s.params, s.parts === undefined ? o.later : 0)}], ${key === undefined ? '' : `${key}, `}${quote(s.call ?? '')}, ${quote(where.lead)}, ${at}, ${where.paramsAt}${columns === undefined ? '' : `, ${quote(columns)}`}${options})`;
  }

  /** The params of `sql`: one for each value it takes, but for those the connection gives `later`. */
  // @implements GEN-1
  private slots(sql: string, params: readonly unknown[], later = 0): string {
    const takes = valuesTaken(sql, this.dialect === 'postgres') - later;
    if (takes !== params.length) throw new Unsupported(`the statement takes ${takes} value(s), and ${params.length} are given: '${sql}'`);
    return params.map((p) => this.slot(p)).join(', ');
  }

  /** A bound value in the generated code: an argument's expression, or a constant. */
  // @implements GEN-1, GEN-4-1
  private slot(v: unknown): string {
    // A time no column was found for is the instant. The column a value is bound to stays, for the next statement it is written in.
    if (v instanceof Dyn) {
      const { text, type, uncast } = v.again().bindTo('TIMESTAMP').expr;
      if (uncast === true && this.language !== 'typescript') throw new Unsupported(`'${text}' is a passthrough() column, which the other languages read as a text (base64 for bytes); declare its type, or write it with SQL (INSERT … SELECT)`);
      return typeof nonNull(type) === 'object' && 'obj' in (nonNull(type) as object) ? this.document(v).expr.text : text;
    }
    if (v instanceof Raw) return v.text;
    const ref = (v as { __batchArray?: { ref?: unknown } } | null)?.__batchArray?.ref;
    if (ref !== undefined) return this.slot(ref);
    if (v === undefined || v === null) return 'null';
    if (v instanceof Date) return timeText(quote(v.toISOString()), 'TIMESTAMP', this.dialect);
    if (typeof v === 'bigint' || typeof v === 'number') return String(v);
    if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
    if (Array.isArray(v)) {
      // A list is of one kind: with a fraction in it, every number of it is written as one.
      const fraction = v.some((x) => typeof x === 'number' && !Number.isInteger(x));
      return `[${v.map((x) => (fraction && typeof x === 'number' && Number.isInteger(x) ? `${x}.0` : this.slot(x))).join(', ')}]`;
    }
    // SQL that was not written into the statement must not become a value.
    if (v instanceof DBToken) throw new Unsupported(`SQL (${String((v as { value?: unknown; func?: unknown }).value ?? (v as { func?: unknown }).func)}) has no form in the generated code where a value is taken; write it in a list written out, or in the condition`);
    // A JSON document is bound as its text.
    return quote(JSON.stringify(v));
  }

  // @implements GEN-1
  const(name: string, type: string, value: string): string {
    const text = this.at.names(name);
    this.at.lines.push(`const ${text}: ${type} = ${value};`);
    return text;
  }

  /** `call`, whose value nothing reads. */
  // @implements GEN-1, GEN-18
  private run(call: string): void {
    this.at.lines.push(`${call};`);
  }

  private readonly memos = new WeakMap<Method, Map<string, string>>();

  /** What is written once per method. */
  // @implements GEN-17
  private memo(key: string, make: () => string): string {
    let of = this.memos.get(this.at);
    if (of === undefined) this.memos.set(this.at, (of = new Map()));
    let text = of.get(key);
    if (text === undefined) of.set(key, (text = make()));
    return text;
  }

  /** `row`, a type of this method alone, by a name no other row has: a method may write two lists. */
  // @implements GEN-7
  private ofItsOwn(row: RowType): RowType {
    let { name } = row;
    for (let i = 2; this.interfaces.has(name) && body(this.interfaces.get(name)!) !== body(row.obj); i++) name = `${row.name}${i}`;
    const own = { ...row, name };
    this.declare(own);
    return own;
  }

  // @implements GEN-7, GEN-18
  private declare(row: RowType): void {
    const { name } = row;
    const had = this.interfaces.get(name);
    if (had !== undefined && had !== row.obj && body(had) !== body(row.obj)) {
      const [model, maker] = [this.models.get(name), this.makers.get(name)];
      if (maker !== undefined) throw new Unsupported(`'${maker[0].toLowerCase()}${maker.slice(1)}' makes objects of two shapes, one inside the other or in another list, which are both '${name}' in the generated code: return the rows themselves, or write a method for each`);
      throw new Unsupported(`${model === undefined ? 'two types' : `the rows of '${nameOf(model)}' and the type '${name}'`} are both '${name}' in the generated code: rename one`);
    }
    this.interfaces.set(name, row.obj);
    for (const t of Object.values(row.obj)) this.typed(t);
  }

  /** `t` in TypeScript, with the interfaces it names declared. */
  // @implements GEN-7
  typed(t: PType): string {
    if (typeof t === 'object') {
      if ('opt' in t) this.typed(t.opt);
      else if ('arr' in t) this.typed(t.arr);
      else this.declare(t);
    }
    return tsType(t);
  }

  /** The call of a method the application does not call. */
  // @implements GEN-7
  stepCall(name: string, args: readonly string[]): string {
    return `${STEPS}.${name}(${args.join(', ')})`;
  }

  /** The names of the types the application meets: in the arguments and the results of its methods. */
  // @implements GEN-7
  types(): string[] {
    const names = new Set<string>();
    const visit = (t: PType): void => {
      if (typeof t === 'string') return;
      if ('opt' in t) return visit(t.opt);
      if ('arr' in t) return visit(t.arr);
      names.add(t.name);
      Object.values(t.obj).forEach(visit);
    };
    for (const m of this.methods) if (!m.step) [...m.params.map((p) => p.type), m.result.type].forEach(visit);
    return [...names];
  }

  // @implements GEN-1, GEN-7, BC-1
  render(rows: readonly LaterRow[]): { readonly source: string; readonly rowTypes?: string } {
    const signature = (m: Method): string => `static ${m.name}(${m.params.map((p) => `${p.name}: ${p.text ?? this.typed(p.type)}`).join(', ')}): ${m.returns ?? this.typed(m.result.type)}`;
    const written = this.methods.map((m) => ({ step: m.step, text: `  @behavior ${signature(m)} {\n${[...m.lines, `return ${m.result.text};`].map((l) => `    ${l}`).join('\n')}\n  }` }));
    const classOf = (step: boolean, head: string): string[] => {
      const own = written.filter((m) => m.step === step).map((m) => m.text);
      return own.length === 0 ? [] : [`${head} {\n${own.join('\n\n')}\n}`];
    };
    // The types with methods of their own are in a file of their own, which `bc generate` is told of: in Rust, what is read of those.
    const rust = this.language === 'rust';
    const related = rows.filter((r) => r.relations.length > 0);
    const apart = rust ? namesIn(related.map((r) => r.type)) : related.length === 0 ? new Set<string>() : namesIn(rows.map((r) => r.type));
    const made = new Set(rust ? related.map((r) => r.type.name) : []);
    const parts = [...apart].filter((name) => !made.has(name)).join(', ');
    const text = [
      ...[...this.interfaces].filter(([name]) => made.has(name) || !apart.has(name)).map(([name, obj]) => `interface ${name} {\n${body(this.documents.has(name) ? { ...obj, [ABSENT]: { opt: 'string' } } : obj)}${this.documentRecords.has(name) ? `\n  ${GIVEN}: unknown | null;` : ''}${made.has(name) ? `\n  ${OWN}: _RowGroup;` : ''}\n}`),
      ...classOf(true, `/** What the methods below go on with. */\nclass ${STEPS}`),
      ...classOf(false, `export class ${this.spec.behavior}`),
    ].join('\n\n');
    const types = ['Int', 'Float'].filter((s) => new RegExp(`\\b${s}\\b`).test(text));
    const source = `// GENERATED by litedbmodel (lowerBehaviors). DO NOT EDIT.
// The @behavior methods of '${this.spec.behavior}' with the ${this.dialect} SQL each runs; \`bc generate --from\` reads this file.
import { behavior${types.map((t) => `, type ${t}`).join('')} } from 'behavior-contracts';
import { Db${['_Pair', '_RowGroup'].filter((t) => new RegExp(`\\b${t}\\b`).test(text)).map((t) => `, type ${t}`).join('')} } from ${quote(this.spec.leafImport)};
${made.size === 0 ? '' : `import type * as ${DATA} from ${quote(ROWS)};\n`}${parts === '' ? '' : `import type { ${parts} } from ${quote(ROWS)};\n`}
${text}
`;
    if (apart.size === 0) return { source };
    const rowTypes = [...this.interfaces].filter(([name]) => apart.has(name)).map(([name, obj]) => `export interface ${name} {\n${body(obj)}\n}`).join('\n\n');
    const scalars = ['Int', 'Float'].filter((s) => new RegExp(`\\b${s}\\b`).test(rowTypes));
    return { source, rowTypes: `// GENERATED by litedbmodel (lowerBehaviors). DO NOT EDIT.\n${scalars.length === 0 ? '' : `import type { ${scalars.join(', ')} } from 'behavior-contracts';\n`}\n${rowTypes}\n` };
  }
}

/** Rust: the field of a row that has what the rows read together share, and the module of the rows as they are read. */
// @implements REL-8
const OWN = '_row';
// @implements REL-8
const DATA = 'data';

/** The column of {@link EmitContext.equalKeys} that has the number of a key. */
const KEY_NUMBER = '_lm_n';

/** Where a module imports the types of its rows from: the file that has them is named after the module's. */
// @implements GEN-1, REL-8
export const ROWS = './rows.js';

/** The names of `types`, and of those in them. */
// @implements GEN-7
function namesIn(types: readonly RowType[]): Set<string> {
  const names = new Set<string>();
  const visit = (t: PType): void => {
    if (typeof t === 'string') return;
    if ('opt' in t) return visit(t.opt);
    if ('arr' in t) return visit(t.arr);
    if (names.has(t.name)) return;
    names.add(t.name);
    Object.values(t.obj).forEach(visit);
  };
  types.forEach(visit);
  return names;
}

// ── helpers ───────────────────────────────────────────────────────────────────────────────────

/** Text of the generated code where a param goes. */
// @implements GEN-1
class Raw {
  // @implements GEN-1
  constructor(readonly text: string) {}
}

/** `shape` without the lists that are only a tail: it goes with the list before. */
// @implements GEN-15
function joined(shape: StatementShape): StatementShape {
  const lists: StatementList[] = [];
  for (const l of shape.lists) {
    const before = lists[lists.length - 1];
    if (l.items.length > 0 || l.lead === ' WHERE ' || before === undefined) lists.push(l);
    else lists[lists.length - 1] = { ...before, tail: before.tail + l.tail, tailParams: [...(before.tailParams ?? []), ...(l.tailParams ?? [])] };
  }
  return { head: shape.head, lists };
}

// @implements GEN-10, LIMIT-1
interface Guard {
  readonly limit: number;
  readonly model?: string;
  readonly relation: string;
}

// @implements CRUD-8, SQL-2
interface Batch {
  /** The columns the records have values of. */
  readonly columns: readonly string[];
  /** The columns of them that are bytes, joined with `,`. */
  readonly bytes: string;
  /** The columns every record writes by one SQL. */
  readonly bySql: Readonly<Record<string, DBToken>>;
  /** The columns left out of some records. */
  readonly skipped: readonly string[];
  list(column: string): Raw;
  records(): string;
  /** No record writes one of these columns. */
  idle(set: readonly string[]): string;
  /**
   * The records in the runs a statement each writes. Those that leave out other columns are in another run; with `told`, a run
   * takes the records as they come, with what each leaves out, and {@link SENT} when it writes one of the columns `told`.
   */
  groups(told?: readonly string[], auto?: string | null): Groups;
}

/** The runs of the records of a batch write, each a statement. */
interface Groups {
  readonly list: string;
  /** The application has cut the records into slices, and writes each. */
  readonly sliced: boolean;
  /** The name of a run: its first record, and its records. */
  readonly param: string;
  readonly rows: string;
  /** The values of a column of the run. */
  column(name: string): string;
  /** Whether the records of the run leave out a column. */
  flag(column: string): string;
  /** Whether the records of the run have 0 in the column the groups were made for. */
  zero(): string;
}

/** The list of the records is empty. */
// @implements COND-6
function noRecord(rows: BatchRows): string | undefined {
  return rows.source === undefined ? undefined : `${rows.source.rows.text}.length === 0`;
}

/** The column of a row of no column: it is `null`. */
const NOTHING = '_nothing';

/** The field a record has a value in when it writes a column. */
// @implements COND-6
const SENT = '_sent';

/** The field that says a record leaves `column` out. */
// @implements GEN-4
function flag(column: string): string {
  return `_skip_${column}`;
}

/** Is there one row at most for a value of `columns`? */
// @implements REL-1
export function isPrimaryKey(model: Model, columns: readonly string[]): boolean {
  const key = getPrimaryKey(model);
  return key.declared && key.columns.length === columns.length && key.columns.every((c) => columns.includes(c));
}

// @implements COND-6
function split(conds: readonly Condition[]): [Conds, Optional[], SubqueryWithOptional[]] {
  return [
    conds.filter((c) => !(c instanceof Optional || c instanceof SubqueryWithOptional)) as Conds,
    conds.filter((c): c is Optional => c instanceof Optional),
    conds.filter((c): c is SubqueryWithOptional => c instanceof SubqueryWithOptional),
  ];
}

/** The params the connection gives a write of some of its records ({@link MysqlKeys.duplicates}). */
// @implements CRUD-5-1
function laterOf(plan: MysqlKeys | null | undefined): number {
  return plan?.duplicates == null ? 0 : 3;
}

// @implements SQL-2
function isBatchRows(p: unknown): boolean {
  return typeof p === 'object' && p !== null && '__batchRows' in p;
}

// @implements CRUD-5
function conflictPorts(c: Conflict): Record<string, unknown> {
  if (c.onConflict === undefined) return {};
  const names = (v: Column | Column[]): string => columnsToNames(Array.isArray(v) ? v : [v]).join(', ');
  if (c.onConflictIgnore === true) return { onConflict: names(c.onConflict), onConflictAction: 'ignore' };
  if (c.onConflictUpdate === undefined) throw new Unsupported(`a create with onConflict says what to do: onConflictIgnore or onConflictUpdate`);
  return { onConflict: names(c.onConflict), onConflictAction: 'update', ...(c.onConflictUpdate === 'all' ? {} : { onConflictUpdate: names(c.onConflictUpdate) }) };
}

/** What `of` writes for a value of the call; for an argument that may be left out, what it writes with it and without it. */
// @implements COND-3, GEN-4
function ofGiven(v: number | Dyn | undefined, of: (v: number | Dyn | undefined) => string): string {
  return v instanceof Dyn && v.absent.undefined ? `(${v.expr.text} === null ? ${of(undefined)} : ${of(v)})` : of(v);
}

/** A page position: a constant is written into the SQL, an argument is bound, and fails where it is negative. */
// @implements COND-3
function page(name: 'limit' | 'offset', v: number | Dyn | undefined, dialect: DialectName): { limit?: number | { bind: unknown }; offset?: number | { bind: unknown } } {
  if (typeof v === 'number' && !(Number.isSafeInteger(v) && v >= 0)) throw new Unsupported(`'${name}' must be a non-negative integer`);
  return v === undefined ? {} : { [name]: v instanceof Dyn ? { bind: new Dyn(expr(`Db.pageCount("${name.toUpperCase()}", ${v.expr.text})`, 'int'), dialect) } : v };
}

// @implements REL-2
function modelNamed(name: string): ModelClassLike {
  const m = DBModel._getModelByName(name);
  if (m === undefined) throw new Error(`no model '${name}'`);
  return m as unknown as ModelClassLike;
}

// @implements GEN-1
function modelLike(m: unknown): Model {
  return m as Model;
}

/** The class `@model` is on: the one a method reads may have a query with an argument in it (`withQuery`). A base has none. */
// @implements GEN-8
export function declaredClass(model: Model): Model {
  let own = model;
  while (own !== (DBModel as unknown as Model) && !Object.hasOwn(own, '_modelName')) own = Object.getPrototypeOf(own) as Model;
  return own;
}

// @implements GEN-1
function nameOf(model: Model): string {
  return DBModel._nameOfModel(model as unknown as typeof DBModel);
}

/** `UserModel` → `User`. */
// @implements GEN-7
function shortName(model: Model): string {
  const name = nameOf(model);
  return name.length > 5 && name.endsWith('Model') ? name.slice(0, -5) : name;
}

/** `WithPosts`, `WithProfileAndPostsWithComments`: the relations without any of their own come first. */
// @implements GEN-7
function withRelations(relations: Relations): string {
  if (relations.size === 0) return '';
  const all = [...relations].sort(([, a], [, b]) => Math.min(a.size, 1) - Math.min(b.size, 1));
  return `With${all.map(([name, under]) => `${cap(name)}${withRelations(under)}`).join('And')}`;
}

// @implements GEN-7
function body(obj: RowType['obj']): string {
  return Object.entries(obj).map(([k, t]) => `  ${/^[A-Za-z_]\w*$/.test(k) ? k : quote(k)}: ${tsType(t)};`).join('\n');
}

// @implements GEN-1
function tsType(t: PType): string {
  if (typeof t === 'string') return { int: 'Int', float: 'Float', bool: 'boolean', string: 'string', time: 'string', bytes: 'string', null: 'null' }[t];
  if ('opt' in t) return `${tsType(t.opt)} | null`;
  if ('arr' in t) {
    const of = tsType(t.arr);
    return of.includes(' ') ? `(${of})[]` : `${of}[]`;
  }
  return t.name;
}

/** The rows of the other languages have a place for a declared column alone. */
// @implements GEN-14
function typed(model: Model, picked: Selected): void {
  if (picked.unnamed.length > 0) throw new Unsupported(`'${picked.unnamed[0]}' has no name of its own, which differs between the databases: name it with AS`);
  if (picked.undeclared.length > 0) throw new Unsupported(`'${picked.undeclared[0]}' is not a column of ${nameOf(model)}, so it has no type: declare it with @column`);
}

// @implements GEN-1
function freshNames(reserved: readonly string[] = []): (base: string) => string {
  const used = new Map<string, number>(reserved.map((r) => [r, 1]));
  return (base) => {
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return n === 1 ? base : `${base}${n}`;
  };
}

// @implements GEN-1
function field(of: string, name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `${of}.${name}` : `${of}[${quote(name)}]`;
}

// @implements GEN-1
function quote(s: string): string {
  return JSON.stringify(s);
}

// @implements GEN-1
function jsonArray(items: readonly string[]): string {
  return `[${items.map(quote).join(', ')}]`;
}

// @implements GEN-1
function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
