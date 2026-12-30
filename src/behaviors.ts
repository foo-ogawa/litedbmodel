/**
 * litedbmodel — the generated code of `@behavior` methods, run in the place of the methods.
 *
 * The file `generateBehaviors` writes for TypeScript calls {@link bindBehaviors} when it is imported. A method is then
 * called as before, and gives what it gave: the models, with their relations loaded.
 */

import { createHash } from 'node:crypto';
import type { Value } from 'behavior-contracts/runtime';
import { DBModel } from './DBModel';
import { isColumn, type Column } from './Column';
import { bitsAs, getColumnMeta, getRelationMeta, type ColumnMeta } from './decorators';
import { asBits, asLooseBits, bitsNumber, withBits, type BitsAs } from './scp/coltype';
import { childrenOf } from './scp/grouping';
import { asBigInt, asString } from './scp/makesql/pool-executor';
import type { CellParser, RowRecord } from './scp/exec-context';
import { connectionOf, deriveModelColumns, findFilterOf, relationTargetOf, relationWhereOf, tableNameOf, type ModelClassLike } from './scp/decorator-adapter';
import { compileWhere } from './scp/makesql/compile';
import { ASKED_NOW, saidBy, type Said } from './scp/said';
import { replacePlaceholders } from './DBValues';
import { undeclaredInteger } from './drivers/sqlite';
import type { DialectName } from './scp/dialect';
import type { _ExecOptions } from './scp/leaf-transport';
import { attach, attachOne, DRIVER_ROW, type DriverRow, leafHandlersAsync, listOf, mismatch, present, transactionOptionsOf, type ReadRows, type ResultFields } from './scp/leaves';
import type { Model } from './scp/emit/emitter';
import type { LimitConfig, TransactionOptions } from './types';

/** A generated method, in the place of the one the application wrote. */
// @implements GEN-8
export interface BoundMethod {
  /** The generated code, with the arguments of the method. */
  readonly run: (...args: any[]) => Promise<any>;
  /** What the method gives, of what the generated code gives. */
  readonly result: (value: any) => unknown;
  /** Of the arguments of a call: `true` runs the method the application wrote. One has no value, which its type does not say. */
  readonly asWritten?: (...args: any[]) => boolean;
}

// @implements GEN-8, GEN-9
export interface BoundBehaviors {
  /** The generated file, as the application imports it. */
  readonly file: string;
  /** The declarations of the models when the code was generated, and as they are now. */
  readonly stamp: { readonly made: string; readonly now: () => string };
  readonly methods: Readonly<Record<string, BoundMethod>>;
  /** Asked at every call: `true` runs the method the application wrote. */
  readonly fallback?: () => boolean;
}

/**
 * Run the generated code where the methods of `target` are called. Code generated of other models fails here.
 * @internal
 */
// @implements GEN-8, GEN-9
export function bindBehaviors(target: abstract new (...args: never[]) => unknown, bound: BoundBehaviors): void {
  if (bound.stamp.made !== bound.stamp.now()) {
    throw new Error(`${target.name}: the models have changed since '${bound.file}' was generated. Generate it again.`);
  }
  const methods = target as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  for (const [name, { run, result, asWritten }] of Object.entries(bound.methods)) {
    const own = methods[name];
    methods[name] = async function (this: unknown, ...args) {
      if (bound.fallback?.() === true || asWritten?.(...args) === true) return own.apply(this, args);
      let value: unknown;
      try {
        value = await run(...args);
      } catch (e) {
        throw failureOf(e);
      }
      return result(value);
    };
  }
}

/** What failed: the generated code wraps the failure of a statement. */
// @implements GEN-8
function failureOf(e: unknown): unknown {
  return e instanceof Error && e.name === 'PlanFailure' && e.cause !== undefined ? e.cause : e;
}

// @implements GEN-8
type GeneratedLeaves = ReturnType<typeof leafHandlersAsync>;
// @implements GEN-8
type Row = Record<string, unknown>;
/**
 * What a row is made into: a model, with the relations the statement read. A row is made into one as it is read, or, when
 * the method reads of it what the model has as another value, when the method gives it.
 */
// @implements GEN-8
export interface ModelRecord extends RowRecord {
  readonly model: typeof DBModel;
  /** Makes a row the generated code has, whose JSON documents are text. */
  ofRead(row: Row): unknown;
  /** What the generated code reads first is made of: the values of `find`, but for the JSON columns it declares. */
  readonly first: RowRecord;
  /** The model has relations. */
  readonly loads: boolean;
  readonly relations: readonly { readonly name: string; readonly key: string; readonly of: ModelRecord }[];
}

/** What gives a property its value, of the cell the connection received for its column. */
type ReadCell = (cell: any) => unknown;

/** What the file generated for TypeScript is made with. @internal */
// @implements GEN-8, GEN-5, GEN-9
export interface GeneratedRuntime {
  /**
   * The leaves its statements run on: the connections of `DBModel`. The rows of the types `records` names are made into
   * models as they are read; those of `first` are read by a method before. `asks`: a statement of a read has the place of a
   * condition its model gives when it runs.
   */
  leaves(records: Readonly<Record<string, ModelRecord>>, given?: { readonly first?: Readonly<Record<string, ModelRecord>>; readonly asks?: true }): GeneratedLeaves;
  /**
   * A model. `make` writes the cells of a row, in the order of `columns`, into a new one:
   * `M` is the class, `read` what gives each column its value, and those of the model that are not read theirs of nothing,
   * `none` what a column declared to hold no null does with one: it fails.
   */
  record(model: string, columns: readonly string[], make: (M: new () => any, read: readonly ReadCell[], none: (column: string) => never) => (cells: any) => any): ModelRecord;
  /** `record`, with the relations read with it. */
  loaded(record: ModelRecord, relations: Readonly<Record<string, ModelRecord>>): ModelRecord;
  /** The models of rows. */
  rows(record: ModelRecord, rows: unknown): DBModel[];
  row(record: ModelRecord, row: unknown): DBModel;
  /** What makes the `{ key, values }` of a write to `model`, whose keys are the columns. */
  keys(model: string): (written: { values: unknown[] }) => { key: Column[]; values: unknown[][] };
  /** Those of `fields` that `document` does not have. */
  absent(document: object, fields: string): string;
  /** What the models say now; `changing` names what they say with a value that may change, which no statement has. */
  now(changing?: readonly string[]): string;
  fallback(): boolean;
}

/**
 * @param dialect The database the code was generated for.
 * @param models Each model it reads: the row limits that are part of its statements, and its class, when a module exports it.
 * @internal
 */
// @implements GEN-8, GEN-5, GEN-9, GEN-10, GEN-8-1
export function generatedRuntime(dialect: DialectName, models: Readonly<Record<string, readonly [LimitConfig['findHardLimit'], LimitConfig['hasManyHardLimit'], unknown?]>>): GeneratedRuntime {
  const modelOf = (name: string): typeof DBModel => {
    const model = (models[name]?.[2] as typeof DBModel | undefined) ?? DBModel._getModelByName(name);
    if (model === undefined) throw new Error(`the model '${name}' is not declared: import its module before the generated file`);
    return model;
  };
  /** Is the configuration another one than the code was generated for? */
  const differs = (): boolean => Object.entries(models).some(([name, [find, hasMany]]) => {
    const model = modelOf(name);
    const now = model.getLimitConfig();
    return model.getDriverType() !== dialect || (now.findHardLimit ?? null) !== (find ?? null) || (now.hasManyHardLimit ?? null) !== (hasMany ?? null);
  });
  let asked: { readonly at: number; readonly differs: boolean } | undefined;
  return {
    leaves: (records, { first = {}, asks } = {}) => leavesOf(dialect, modelOf, records, first, asks ? conditionsNow(dialect, modelOf) : undefined),
    record: (name, columns, make) => {
      const model = modelOf(name);
      const M = model as unknown as new () => DBModel;
      const metas = getColumnMeta(model)!;
      const none = noneOf(name);
      // A class that converts its rows itself takes them as `find` gives them.
      const converts = (model as unknown as { _ownTypeCast?: unknown })._ownTypeCast !== DBModel.prototype.typeCastFromDB;
      const check = make(Object as never, columns.map(() => (cell: unknown) => cell), none);
      const reader = (read: readonly ReadCell[]): ((cells: any) => DBModel) => !converts ? make(M, read, none) : (cells) => {
        check(cells);
        const made = new M();
        for (let i = 0; i < cells.length; i++) (made as unknown as Row)[columns[i]] = read[i](cells[i]);
        made.typeCastFromDB();
        return made;
      };
      const metaOf = (column: string): Partial<ColumnMeta> => (converts ? {} : (metas.get(column) ?? {}));
      /** Makes the rows of a result with other columns than `columns`, or in another order: each has the columns of the result, as after a `find`. */
      const found = (names: readonly string[], readOf: (column: string, at: number) => ReadCell): ((cells: readonly unknown[]) => unknown) => {
        // `_lm_rn` numbers the children of a relation with a limit: it is no column of theirs.
        const own = [...new Set(names)].filter((column) => column !== '_lm_rn' || metas.has(column)).map((column) => ({ column, at: names.lastIndexOf(column) })).map(({ column, at }) => ({ column, at, read: readOf(column, at) }));
        const declared = columns.map((column) => names.lastIndexOf(column));
        const unread = converts ? [] : [...metas].filter(([column, { typeCast }]) => typeCast !== undefined && !names.includes(column)).map(([column]) => column);
        return (cells) => {
          check(declared.map((at) => (at < 0 ? 0 : cells[at]))); // one the result does not have is no null
          const made = new M();
          for (const { column, at, read } of own) (made as unknown as Row)[column] = read(cells[at]);
          for (const column of unread) (made as unknown as Row)[column] = undefined;
          if (converts) made.typeCastFromDB();
          return made;
        };
      };
      const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
      const bitsOf = (column: string): BitsAs | undefined => bitsAs(metas.get(column));
      const make1 = (read: boolean) => {
        const readOf = (column: string): ReadCell => valueOf(metas.get(column), metaOf(column), M, name, column, dialect, read && metas.has(column));
        const make = reader(columns.map(readOf));
        /** The cells of the row that is made: one is made at a time. */
        const cells: unknown[] = [];
        let last: { readonly names: readonly string[]; readonly make: (cells: readonly unknown[]) => unknown } | undefined;
        return (given: Row, names: readonly string[] = Object.keys(given)): unknown => {
          const row = withBits(given, bitsOf);
          if (same(names, columns)) {
            for (let i = 0; i < columns.length; i++) cells[i] = row[columns[i]] ?? null;
            return make(cells);
          }
          if (last === undefined || !same(names, last.names)) last = { names, make: found(names, readOf) };
          return last.make(names.map((column) => row[column] ?? null));
        };
      };
      const [ofRow, ofRead] = [make1(false), make1(true)];
      const documents = new Set([...metas].filter(([, column]) => isJson(column)).map(([name]) => name));
      /** SQLite has a document as its text. */
      const text = (document: unknown): unknown => (dialect === 'sqlite' ? document : JSON.stringify(document));
      /** How the generated code has a column it reads first, where that is not the value of the driver. */
      const firstOf = new Map<string, ReadCell>([...metas].flatMap(([column, meta]) => (
        documents.has(column) ? [[column, text] as const] : meta.sqlCast === 'timestamp[]' ? [[column, valueOf(meta, metaOf(column), M, name, column, dialect, false)] as const] : [])));
      let made: { readonly names: readonly string[]; readonly parse: readonly CellParser[]; readonly read: (cells: readonly unknown[]) => unknown } | undefined;
      return {
        model,
        loads: getRelationMeta(model).length > 0,
        relations: [],
        ofCells: (names, parse) => {
          if (made === undefined || !same(made.names, names) || parse.some((p, i) => made!.parse[i] !== p)) {
            const readOf = (column: string, at: number): ReadCell => cellOf(metaOf(column), parse[at], M, name, column, dialect);
            made = { names, parse, read: same(names, columns) ? reader(columns.map(readOf)) : found(names, readOf) };
          }
          return made.read;
        },
        ofRow: (row) => ofRow(row),
        first: {
          ofCells: (names, parse) => {
            const read = names.map((name, i): ReadCell => {
              if (parse[i] === asBits || parse[i] === asLooseBits) return cellOf(metaOf(name), parse[i], M, model.name, name, dialect);
              const own = firstOf.get(name);
              return own === undefined ? parse[i] : (cell) => own(parse[i](cell));
            });
            return (cells) => Object.fromEntries(names.map((name, i) => [name, cells[i] === null ? null : read[i](cells[i])]));
          },
          ofRow: (row) => Object.fromEntries(Object.entries(withBits(row, bitsOf)).map(([name, v]) => [name, v === null ? null : (firstOf.get(name)?.(v) ?? v)])),
        },
        // The generated code has the declared columns of the row it was given.
        ofRead: (row) => {
          const given = (row as DriverRow)[DRIVER_ROW];
          return given === undefined ? ofRead(row, columns) : ofRead({ ...given, ...Object.fromEntries(columns.filter((column) => column in given).map((column) => [column, row[column]])) });
        },
      };
    },
    loaded: (record, relations) => ({
      ...record,
      relations: Object.entries(relations).map(([name, of]) => ({ name, key: `${getRelationMeta(record.model).find((d) => d.propertyKey === name)!.type}:${name}`, of })),
    }),
    rows: modelsOf,
    row: (record, row) => modelsOf(record, [row])[0],
    absent: (document, fields) => fields.split(',').filter((name) => (document as Row)[name] === undefined).join(),
    keys: (name) => {
      const key = (modelOf(name) as unknown as Model)._getPkeyColumnsWithDefault();
      return ({ values }) => ({ key, values: values.map((v) => (Array.isArray(v) ? v : key.map((k) => (v as Row)[k.columnName]))) });
    },
    now: (changing) => modelStamp(Object.keys(models).map(modelOf), changing),
    // The statements are of one database, and hold the limits. A middleware of `find`, `create`, … is given the model
    // and its conditions, which a statement no longer has.
    fallback: () => {
      if (asked?.at !== DBModel._configured) asked = { at: DBModel._configured, differs: differs() };
      return asked.differs || DBModel._changesMethods();
    },
  };
}

/** What a column declared to hold no null does with one. */
function noneOf(model: string): (column: string) => never {
  return (column) => present(null, `${model}.${column}`) as never;
}

/** Reads the cells of a column the driver reads with `parse`: one conversion, where the two together are one. */
function cellOf({ typeCast, sqlCast, baseSqlType, element }: Partial<ColumnMeta>, parse: CellParser, M: unknown, model: string, column: string, dialect: DialectName): ReadCell {
  if (parse === asBigInt && sqlCast === 'bigint') return (cell) => (cell === null ? null : BigInt(cell));
  if (parse === asString && (baseSqlType === 'TEXT' || sqlCast === 'timestamp')) return (cell) => cell;
  const bits = parse === asBits || parse === asLooseBits ? bitsAs({ sqlCast }) : undefined;
  if (bits !== undefined) return (cell) => (cell === null ? null : bitsNumber(cell, bits, parse as typeof asBits, column));
  if (typeCast === undefined) return (cell) => (cell === null ? null : parse(cell));
  const list = element && listBy(element, M, model, column, dialect, sqlCast);
  if (list !== undefined) return (cell) => (cell === null ? null : list(parse(cell)));
  return (cell) => typeCast(cell === null ? null : parse(cell), M, column);
}

/** Reads a list, each element as a column of its type is read. */
// @implements COL-8-1
function listBy(element: NonNullable<ColumnMeta['element']>, M: unknown, model: string, column: string, dialect: DialectName, sqlCast?: string): ReadCell {
  return (v: unknown) => (v === null ? null : listOf(v, model, column, dialect, sqlCast === 'bigint[]').map((x) => element(x, M, column)));
}

const isJson = (column: ColumnMeta | undefined): boolean => /^jsonb?$/i.test(column?.sqlCast ?? column?.baseSqlType ?? '');

/** Reads the value a row has of a column: of a row the generated code has (`read`), or of one as `find` gets it from the driver. */
function valueOf(own: ColumnMeta | undefined, { typeCast, element, sqlCast }: Partial<ColumnMeta>, M: unknown, model: string, column: string, dialect: DialectName, read: boolean): ReadCell {
  if (element !== undefined) return listBy(element, M, model, column, dialect, sqlCast);
  // The generated code has a JSON column as its text, where the driver of `find` parses it; SQLite has a JSON number as one of its own.
  const json = isJson(own);
  const document = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      throw mismatch(model, column, 'json', text);
    }
  };
  const given = (v: unknown): unknown => {
    if (dialect === 'sqlite') return typeof v === 'bigint' && (json || own?.typeCast === undefined) ? undeclaredInteger(v) : v;
    return read && json && typeof v === 'string' ? document(v) : v;
  };
  return typeCast === undefined ? given : (v) => typeCast(given(v), M, column);
}

/** The models a result has of one record: those of one batch, for what is read of them later. */
// @implements GEN-8
interface Batch {
  readonly record: ModelRecord;
  /** Of a model that has relations. */
  readonly deferred: [typeof DBModel, DBModel[]] | null;
  readonly relations: readonly Batch[];
}

/** What a row, or a list of rows, was made into: rows of the same key share what belongs to them. */
// @implements GEN-8
const MADE = Symbol('litedbmodel.made');
// @implements GEN-8
interface Made {
  [MADE]?: { readonly batch: Batch; readonly of: DBModel | DBModel[] };
}

// @implements GEN-8
function batchOf(record: ModelRecord): Batch {
  return { record, deferred: record.loads ? [record.model, []] : null, relations: record.relations.map((r) => batchOf(r.of)) };
}

/** The models of rows, with the relations in them loaded; what is not read here loads as after a `find`. */
// @implements GEN-8
function modelsOf(record: ModelRecord, rows: unknown): DBModel[] {
  const given = rows as readonly Row[];
  if (given[0] instanceof DBModel) return rows as DBModel[]; // made as they were read
  const batch = batchOf(record);
  const models = many(batch, given);
  settle(batch);
  return models;
}

// @implements GEN-8
function many(batch: Batch, rows: readonly Row[]): DBModel[] {
  return rows.map((row) => one(batch, row));
}

// @implements GEN-8
function one(batch: Batch, row: Row): DBModel {
  const { record, deferred, relations } = batch;
  const model = record.ofRead(row) as DBModel;
  if (deferred === null) return model;
  model._deferredContext = deferred;
  deferred[1].push(model);
  if (relations.length > 0) {
    const loaded = (model._relationCache = new Map<string, unknown>());
    for (let i = 0; i < relations.length; i++) {
      const { name, key } = record.relations[i];
      const x = row[name] as Row | Row[] | null;
      loaded.set(key, x === null ? null : shared(relations[i], x));
    }
  }
  return model;
}

// @implements GEN-8
function shared(batch: Batch, x: (Row | Row[]) & Made): DBModel | DBModel[] {
  if (x[MADE]?.batch === batch) return x[MADE].of;
  const of = Array.isArray(x) ? many(batch, x) : one(batch, x);
  x[MADE] = { batch, of };
  return of;
}

/** One model alone loads for itself. */
// @implements GEN-8
function settle({ deferred, relations }: Batch): void {
  if (deferred?.[1].length === 1) deferred[1][0]._deferredContext = null;
  relations.forEach(settle);
}

/** A statement with the conditions its models give now. */
interface Asked {
  readonly sql: string;
  readonly params: unknown[];
}

/** Puts what the models say now into the places a statement has for it ({@link askedNow}), once for each time it runs. */
// @implements GEN-19-1, GEN-8
function conditionsNow(dialect: DialectName, modelOf: (name: string) => typeof DBModel): (sql: string, params: unknown[]) => Asked {
  interface Place {
    readonly text: string;
    /** The number of its params before it. */
    readonly at: number;
    readonly compile: () => { readonly sql: string; readonly params: readonly unknown[] };
  }
  interface Text {
    readonly places: readonly Place[];
    readonly tail: string;
    /** The conditions of the last time, and the statement: the same text is the same string, which what is kept by it is found by. */
    last: { readonly conditions: readonly string[]; readonly sql: string } | undefined;
  }
  const known = new Map<string, Text>();
  const placesOf = (sql: string): Text => {
    const places: Place[] = [];
    let end = 0;
    for (const { 0: text, 1: name, 2: relation, index } of sql.matchAll(ASKED_NOW)) {
      let at = 0;
      replacePlaceholders(sql.slice(0, index), () => String(at++));
      const model = modelOf(name);
      const rel = relation === undefined ? undefined : getRelationMeta(model).find((r) => r.propertyKey === relation)!;
      const target = rel === undefined ? undefined : relationTargetOf(rel, (n) => modelOf(n) as unknown as ModelClassLike);
      const typed = (rel === undefined ? model : target!) as unknown as ModelClassLike;
      const types = deriveModelColumns(typed)[tableNameOf(typed)];
      const compile = (): { sql: string; params: unknown[] } => {
        const given = rel === undefined ? findFilterOf(model as unknown as ModelClassLike, dialect) : relationWhereOf(rel, target!, dialect);
        // The table types an array of values; a model that reads a query has none.
        const on = (rel === undefined ? model : target!) as unknown as { _resolveQuery(): unknown; getCTEAlias(): string };
        const fromQuery = on._resolveQuery() !== null;
        const table = fromQuery ? on.getCTEAlias() : tableNameOf(on as unknown as ModelClassLike);
        const { sql: text, params } = given === undefined ? { sql: '', params: [] } : compileWhere(given, dialect, types, table, fromQuery);
        return { sql: text === '' ? '1 = 1' : text, params };
      };
      places.push({ text: sql.slice(end, index), at, compile });
      end = index + text.length;
    }
    return { places, tail: sql.slice(end), last: undefined };
  };
  return (sql, params) => {
    let found = known.get(sql);
    if (found === undefined) known.set(sql, (found = placesOf(sql)));
    const { places, tail } = found;
    if (places.length === 0) return { sql, params };
    let from = 0;
    const bound: unknown[] = [];
    const conditions: string[] = [];
    for (const place of places) {
      const now = place.compile();
      conditions.push(now.sql);
      for (; from < place.at; from++) bound.push(params[from]);
      bound.push(...now.params);
    }
    for (; from < params.length; from++) bound.push(params[from]);
    if (found.last === undefined || conditions.some((c, i) => c !== found.last!.conditions[i])) {
      found.last = { conditions, sql: places.map((p, i) => p.text + conditions[i]).join('') + tail };
    }
    return { sql: found.last.sql, params: bound };
  };
}

/**
 * The leaves over the connections of the models: `DBModel`'s own, and those of a model a statement names as its `db`. A
 * write fails outside a transaction as the method of its model does.
 */
// @implements GEN-8, GEN-6, TX-9
function leavesOf(dialect: DialectName, modelOf: (name: string) => typeof DBModel, records: Readonly<Record<string, ModelRecord>>, first: Readonly<Record<string, ModelRecord>>, asked: ((sql: string, params: unknown[]) => Asked) | undefined): GeneratedLeaves {
  const made = new WeakMap<object, GeneratedLeaves>();
  const on = (model: typeof DBModel): GeneratedLeaves => {
    const execAsync = model._statements();
    let leaves = made.get(execAsync);
    if (leaves === undefined) made.set(execAsync, (leaves = leafHandlersAsync({ execAsync, dialect })));
    return leaves;
  };
  const of = (declared: Value): readonly [GeneratedLeaves, Value] => {
    const opts = declared as unknown as _ExecOptions | null;
    if (opts === null || opts.db === null) return [on(DBModel), declared];
    const model = modelOf(opts.db);
    return [on(model), { ...opts, db: connectionOf(model as unknown as ModelClassLike) ?? null } as unknown as Value];
  };
  const write = (call: string): void => {
    const [model, op] = call.split('.');
    modelOf(model)._statements(op.startsWith('create') ? 'INSERT' : op.startsWith('update') ? 'UPDATE' : 'DELETE');
  };
  const run = <T>(body: () => Promise<T>) => (): Promise<T> => body().catch((e: unknown) => {
    throw failureOf(e);
  });
  return {
    ...on(DBModel),
    transaction: (body, db, options) => (db === null ? DBModel : modelOf(db)).transaction(run(body), transactionOptionsOf(options) as TransactionOptions),
    withWriter: <T>(body: () => Promise<T>, db: string | null) => (db === null ? DBModel : modelOf(db)).withWriter(run(body)),
    attach(parents, keys, children, childKeys, relation, single) {
      if (!(parents[0] instanceof DBModel)) return attach(parents, keys, children, childKeys, relation, single);
      const own = childrenOf(keys, children, childKeys);
      (parents as DBModel[]).forEach((parent, i) => (parent._relationCache ??= new Map<string, unknown>()).set(relation, single ? (own[i]?.[0] ?? null) : (own[i] ?? [])));
      return parents;
    },
    attachOne(parent, children, relation) {
      if (!(parent instanceof DBModel)) return attachOne(parent, children, relation);
      (parent._relationCache ??= new Map<string, unknown>()).set(relation, children);
      return parent;
    },
    async query<T>(sql: string, params: unknown[], call: string, lead: string, at: unknown, paramsAt: unknown, opts: Value, fields: ResultFields, read: ReadRows<T>): Promise<T[]> {
      const [leaves, own] = of(opts);
      const record = records[fields.model];
      if (asked !== undefined) ({ sql, params } = asked(sql, params));
      const rows = await leaves.query(sql, params, call, lead, at, paramsAt, own, fields, read, record, first[fields.model]?.first);
      if (record?.loads === true && rows.length > 1) {
        const models = rows as unknown as DBModel[];
        const deferred: [typeof DBModel, DBModel[]] = [record.model, models];
        for (const model of models) model._deferredContext = deferred;
      }
      return rows;
    },
    writable(call) {
      write(call);
      return 0n;
    },
    async takeLock(sql, db) {
      const model = db === null ? DBModel : modelOf(db);
      if (model.inTransaction()) await model.execute(sql);
      return 0n;
    },
    writeSQL(sql, params, call, lead, at, paramsAt, opts) {
      write(call);
      const [leaves, own] = of(opts);
      return leaves.writeSQL(sql, params, call, lead, at, paramsAt, own);
    },
    writeReturning(sql, params, keys, call, lead, at, paramsAt, opts, fields, read) {
      write(call);
      const [leaves, own] = of(opts);
      return leaves.writeReturning(sql, params, keys, call, lead, at, paramsAt, own, fields, read);
    },
    async runSQL(sql, params, db) {
      const { rowCount } = await (db === null ? DBModel : modelOf(db)).execute(sql, params);
      return BigInt(rowCount ?? 0);
    },
  };
}

/** What the generated statements of `models` depend on, as text: a change of it makes them wrong. What `changing` names ({@link saidBy}) is in none. */
// @implements GEN-8
export function modelStamp(models: readonly (typeof DBModel)[], changing: readonly string[] = []): string {
  const seen = new WeakSet<object>();
  const plain = (_key: string, v: unknown): unknown => {
    if (typeof v === 'bigint') return `${v}n`;
    if (isColumn(v)) return `${v.tableName}.${v.columnName}`;
    if (typeof v === 'function') return v.prototype instanceof DBModel ? DBModel._nameOfModel(v as typeof DBModel) : String(v);
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      if (seen.has(v)) return '…';
      seen.add(v);
    }
    return v;
  };
  const declared = models.map((m) => {
    const name = DBModel._nameOfModel(m);
    // What may change is not asked for: its function may fail outside a call.
    const said = <T>(what: Said, read: () => T): T | undefined => (changing.includes(saidBy(name, what)) ? undefined : read());
    return {
      name,
      ...m._declaration((option, read) => said({ option }, read)),
      columns: [...(getColumnMeta(m) ?? [])].map(([property, c]) => [property, c.columnName, c.sqlCast ?? c.baseSqlType, c.primaryKey === true, c.autoIncrement === true]),
      relations: getRelationMeta(m).map((r) => {
        const of = (option: 'order' | 'where'): unknown => said({ relation: r.propertyKey, option }, () => r.options?.[option]?.());
        return [r.propertyKey, r.type, r.keysFactory(), of('order'), of('where'), r.options?.limit, r.options?.hardLimit];
      }),
    };
  });
  return createHash('sha256').update(JSON.stringify(declared, plain)).digest('hex').slice(0, 16);
}
