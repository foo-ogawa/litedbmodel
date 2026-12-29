/**
 * litedbmodel - Middleware System
 * 
 * Class-based middleware with per-request instance via AsyncLocalStorage.
 */

import { currentRequestScope, openRequestScope, runInRequestScope } from './RequestScope';
import type { DBModel } from './DBModel';
import type { SelectOptions, InsertOptions, UpdateOptions, DeleteOptions, UpdateManyOptions, PkeyResult } from './types';
import type { Column, Conds } from './Column';

// ===========================================
// Execute Result Type
// ===========================================

/** 
 * Result from SQL execution 
 */
// @implements MW-1, RAW-2
export interface ExecuteResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

// ===========================================
// Next Function Types
// ===========================================

/** Calls the next `find` in the chain. */
// @implements MW-1
export type NextFind<T extends typeof DBModel> = (
  conditions: Conds,
  options?: SelectOptions
) => Promise<InstanceType<T>[]>;

/** Calls the next `findOne` in the chain. */
// @implements MW-1
export type NextFindOne<T extends typeof DBModel> = (
  conditions: Conds,
  options?: SelectOptions
) => Promise<InstanceType<T> | null>;

/** Calls the next `findById` in the chain. */
// @implements MW-1
export type NextFindById<T extends typeof DBModel> = (
  id: unknown | PkeyResult,
  options?: SelectOptions
) => Promise<InstanceType<T>[]>;

/** Calls the next `count` in the chain. */
// @implements MW-1
export type NextCount = (
  conditions: Conds
) => Promise<number>;

/** Calls the next `create` in the chain. */
// @implements MW-1
export type NextCreate = (
  pairs: readonly (readonly [Column<any, any>, any])[],
  options?: InsertOptions
) => Promise<PkeyResult | null>;

/** Calls the next `createMany` in the chain. */
// @implements MW-1
export type NextCreateMany = (
  pairsArray: readonly (readonly (readonly [Column<any, any>, any])[])[],
  options?: InsertOptions
) => Promise<PkeyResult | null>;

/** Calls the next `update` in the chain. */
// @implements MW-1
export type NextUpdate = (
  conditions: Conds,
  values: readonly (readonly [Column<any, any>, any])[],
  options?: UpdateOptions
) => Promise<PkeyResult | null>;

/** Calls the next `updateMany` in the chain. */
// @implements MW-1
export type NextUpdateMany = (
  records: readonly (readonly (readonly [Column<any, any>, any])[])[],
  options?: UpdateManyOptions
) => Promise<PkeyResult | null>;

/** Calls the next `delete` in the chain. */
// @implements MW-1
export type NextDelete = (
  conditions: Conds,
  options?: DeleteOptions
) => Promise<PkeyResult | null>;

/** Runs the statement through the next `execute` hook and returns its result. */
// @implements MW-1
export type NextExecute = (
  sql: string,
  params?: unknown[]
) => Promise<ExecuteResult>;

/** Calls the next `query` in the chain. */
// @implements MW-1
export type NextQuery<T extends typeof DBModel> = (
  sql: string,
  params?: unknown[]
) => Promise<InstanceType<T>[]>;

// ===========================================
// Middleware Base Class
// ===========================================

/**
 * Base class for middlewares.
 * 
 * Middlewares keep per-request instances in AsyncLocalStorage. A request is the scope opened by
 * {@link Middleware.run} at the request entry; on first access within it, a new instance is created.
 * 
 * Middleware hooks are called in the following flow:
 * - Method-level: `find`, `findOne`, `findById`, `count`, `create`, `createMany`, `update`, `updateMany`, `delete`
 * - Instantiation-level: `query` — returns model instances from raw SQL
 * - SQL-level: `execute` — intercepts ALL SQL queries
 * 
 * @category Middleware
 */
// @implements MW-1, MW-2
export abstract class Middleware {
  /**
   * Get the current request's instance of this middleware. Inside a {@link Middleware.run} scope the
   * instance is created on first access and shared by the rest of the scope; outside any scope each
   * call gets a new instance that lives only for that call.
   */
  // @implements MW-2
  static getCurrentContext<T extends Middleware>(this: new () => T): T {
    const scope = currentRequestScope();
    let instance = scope?.middlewares.get(this) as T | undefined;
    if (!instance) {
      instance = new this();
      instance.init?.();
      scope?.middlewares.set(this, instance);
    }
    return instance;
  }

  /**
   * Run `fn` as one request. Call it at the request entry. Everything `fn` does (directly or through
   * DBModel operations, at any `await` depth) shares the request's state and no other request sees
   * it: the middleware instances and the request's connections,
   * so the state of a middleware built with `createMiddleware` is the request's own and is released with it. `Middleware.run` opens a new
   * request; `X.run` inside a request gives `X` a fresh instance and keeps the rest of the enclosing
   * request.
   *
   * **Connections.** SQL runs only inside a request scope; outside one it is an `SqlOutsideScopeError`
   * (a `transaction()` / `withWriter()` called outside any scope is a request scope of its own, and so
   * is each HTTP request a Node HTTP server serves, until its response closes). The
   * request holds one connection per pool: taken at its first statement on that pool, used by every
   * later statement (transactions included, one statement at a time), and given back at the end of the
   * request. A pool the request does not use is never taken from. A `Middleware.run` inside a request
   * A request holds its connections to its end, so size every pool to at least the number of requests
   * handled at the same time.
   * that holds its connections uses them, and they are given back at the end of that enclosing request;
   * one started after the enclosing request ended has connections of its own. Which server a statement goes to is
   * decided as outside a request (a transaction, a write or DDL statement, and `withWriter` go to the
   * writer); once the request has used a database's writer, every later statement of the request on
   * that database uses the writer until the end of the request — it does not return to the reader. A
   * statement outside a transaction waits for the transaction on the same connection, at most as long as
   * for a connection from the pool. Statements still running after the end take a connection each, of
   * the writer's pool if the request used the writer.
   *
   * **Middlewares.** `DBModel.use` registers a middleware for the whole process, also when it is called inside a request. With
   * `inherit: false` the request has none of them: those registered inside it are its own, `DBModel.removeMiddleware` and
   * `DBModel.clearMiddlewares` inside it take off its own, and a `Middleware.run` inside it has them too.
   *
   * The end of the request:
   * - `fn` returns a Promise ⇒ when it settles, fulfilled or rejected; `run` then settles the same way;
   * - `fn` returns anything else (the `done` callback form) on a Node HTTP server ⇒ when the response
   *   closes (it ended, or the client went away);
   * - `fn` returns anything else outside an HTTP request ⇒ not known: SQL in the request is an
   *   `SqlOutsideScopeError` — return the work as a Promise instead.
   */
  // @implements REQ-1, REQ-4, MW-2, RW-2
  static run<R>(fn: () => R, options: { readonly inherit?: boolean } = {}): R {
    const enclosing = currentRequestScope();
    const registered = options.inherit === false ? ownRegistered() : undefined;
    if (this === Middleware || enclosing === undefined) return openRequestScope(fn, registered);
    const middlewares = new Map(enclosing.middlewares);
    middlewares.delete(this);
    return runInRequestScope({ ...enclosing, middlewares, ...(registered !== undefined ? { registered } : {}) }, fn);
  }

  /**
   * Check if the current request scope holds an instance of this middleware
   */
  // @implements MW-2
  static hasContext(): boolean {
    return currentRequestScope()?.middlewares.has(this) ?? false;
  }

  /**
   * Drop this middleware's instance from the current request scope (for testing)
   */
  // @implements MW-2
  static clearContext(): void {
    currentRequestScope()?.middlewares.delete(this);
  }

  // ===========================================
  // Hooks (override in subclass)
  // ===========================================
  
  /** Called when instance is created */
  // @implements MW-2
  init?(): void;
  
  /** Intercept find() */
  // @implements MW-1
  find?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextFind<T>,
    conditions: Conds,
    options?: SelectOptions
  ): Promise<InstanceType<T>[]>;
  
  /** Intercept findOne() */
  // @implements MW-1
  findOne?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextFindOne<T>,
    conditions: Conds,
    options?: SelectOptions
  ): Promise<InstanceType<T> | null>;
  
  /** Intercept findById() */
  // @implements MW-1
  findById?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextFindById<T>,
    id: unknown | PkeyResult,
    options?: SelectOptions
  ): Promise<InstanceType<T>[]>;
  
  /** Intercept count() */
  // @implements MW-1
  count?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextCount,
    conditions: Conds
  ): Promise<number>;
  
  /** Intercept create() */
  // @implements MW-1
  create?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextCreate,
    pairs: readonly (readonly [Column<any, any>, any])[],
    options?: InsertOptions
  ): Promise<PkeyResult | null>;
  
  /** Intercept createMany() */
  // @implements MW-1
  createMany?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextCreateMany,
    pairsArray: readonly (readonly (readonly [Column<any, any>, any])[])[],
    options?: InsertOptions
  ): Promise<PkeyResult | null>;
  
  /** Intercept update() */
  // @implements MW-1
  update?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextUpdate,
    conditions: Conds,
    values: readonly (readonly [Column<any, any>, any])[],
    options?: UpdateOptions
  ): Promise<PkeyResult | null>;
  
  /** Intercept updateMany() */
  // @implements MW-1
  updateMany?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextUpdateMany,
    records: readonly (readonly (readonly [Column<any, any>, any])[])[],
    options?: UpdateManyOptions
  ): Promise<PkeyResult | null>;
  
  /** Intercept delete() */
  // @implements MW-1
  delete?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextDelete,
    conditions: Conds,
    options?: DeleteOptions
  ): Promise<PkeyResult | null>;
  
  /** Intercept execute() */
  // @implements MW-1, MW-1-1
  execute?(
    this: InstanceType<typeof Middleware>,
    next: NextExecute,
    sql: string,
    params?: unknown[]
  ): Promise<ExecuteResult>;
  
  /** Intercept query() */
  // @implements MW-1, MW-3
  query?<T extends typeof DBModel>(
    this: InstanceType<typeof Middleware>,
    model: T,
    next: NextQuery<T>,
    sql: string,
    params?: unknown[]
  ): Promise<InstanceType<T>[]>;
}

/** A middleware class as {@link DBModel.use} registers it: one that extends Middleware, or one made by {@link createMiddleware}. */
// @implements MW-1
export type MiddlewareClass = { getCurrentContext(): object };

/** The middlewares {@link DBModel.use} registered for the process, the first of them outermost. */
// @implements MW-1, MDB-1
const registered: MiddlewareClass[] = [];

/** Was a scope opened without the middlewares of the process? Until then no statement looks for a scope's own. */
// @implements MW-1
let scopesHaveOwn = false;

// @implements MW-1
function ownRegistered(): MiddlewareClass[] {
  scopesHaveOwn = true;
  return [];
}

/** The middlewares of the current execution, the first of them outermost: the scope's own, or those of the process. @internal */
// @implements MW-1, MDB-1
export function registeredHere(): MiddlewareClass[] {
  return scopesHaveOwn ? ((currentRequestScope()?.registered as MiddlewareClass[] | undefined) ?? registered) : registered;
}

/** What a statement of generated code gives: rows, or what a write did. */
// @implements MW-1
interface WriteInfo { readonly changes: number | bigint; readonly lastInsertRowid: number | bigint }
// @implements MW-1
type SeamOut = readonly Record<string, unknown>[] | WriteInfo;
// @implements MW-1
type Seam = (sql: string, params: readonly unknown[]) => unknown;

// @implements MW-1
const NO_HOOKS: readonly never[] = [];
// @implements MW-1
const isPromise = (v: unknown): v is Promise<unknown> => typeof (v as { then?: unknown } | null)?.then === 'function';
// @implements MW-1
const after = (v: unknown, fn: (v: unknown) => unknown): unknown => (isPromise(v) ? v.then(fn) : fn(v));

/**
 * The `execute` hooks of the registered middlewares, as the leaves of generated code run their statements through them: the
 * hook is given the {@link ExecuteResult} of the statement, and what it returns is what the leaf gives. The isolation `SET`,
 * BEGIN, COMMIT and ROLLBACK of a transaction pass them too. @internal
 */
// @implements MW-1, MW-1-1
export function executeHooks(): readonly ((sql: string, params: readonly unknown[], next: Seam, write: boolean) => unknown)[] {
  const here = registeredHere();
  if (here.length === 0) return NO_HOOKS;
  return here.flatMap((mw) => {
    const instance = mw.getCurrentContext() as Partial<Middleware>;
    const hook = instance.execute;
    if (typeof hook !== 'function') return [];
    return [(sql: string, params: readonly unknown[], next: Seam, write: boolean): unknown => {
      let ran: WriteInfo = { changes: 0, lastInsertRowid: 0 };
      const core = (s: string, p: readonly unknown[] = []): unknown =>
        after(next(s, p), (out) => {
          if (Array.isArray(out)) return { rows: out, rowCount: out.length };
          ran = out as WriteInfo;
          return { rows: [], rowCount: Number(ran.changes) };
        });
      return after(hook.call(instance as Middleware, core as NextExecute, sql, [...params]), (r): SeamOut => {
        const { rows, rowCount } = r as ExecuteResult;
        return write ? { ...ran, changes: rowCount ?? 0 } : rows;
      });
    }];
  });
}

// ===========================================
// createMiddleware Factory Function
// ===========================================

/**
 * Configuration object for createMiddleware.
 * All hook functions receive `this` bound to the state object.
 * 
 * Hook signature matches the Middleware class:
 * - Method-level hooks: `(model, next, ...args)`
 * - execute hook: `(next, sql, params)`
 * 
 * @typeParam S - Type of the state object (defaults to empty object)
 */
// @implements MW-1, MW-2
export interface MiddlewareConfig<S extends object = Record<string, never>> {
  /** 
   * Initial state for each request context.
   * A fresh copy is created for each request via structuredClone.
   * Access via `this` in hook functions or `getCurrentContext()`.
   */
  state?: S;
  
  /** Called when a new context is created */
  init?: (this: S) => void;
  
  /** Intercept find() */
  find?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextFind<T>,
    conditions: Conds,
    options?: SelectOptions
  ) => Promise<InstanceType<T>[]>;
  
  /** Intercept findOne() */
  findOne?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextFindOne<T>,
    conditions: Conds,
    options?: SelectOptions
  ) => Promise<InstanceType<T> | null>;
  
  /** Intercept findById() */
  findById?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextFindById<T>,
    id: unknown | PkeyResult,
    options?: SelectOptions
  ) => Promise<InstanceType<T>[]>;
  
  /** Intercept count() */
  count?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextCount,
    conditions: Conds
  ) => Promise<number>;
  
  /** Intercept create() */
  create?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextCreate,
    pairs: readonly (readonly [Column<any, any>, any])[],
    options?: InsertOptions
  ) => Promise<PkeyResult | null>;
  
  /** Intercept createMany() */
  createMany?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextCreateMany,
    pairsArray: readonly (readonly (readonly [Column<any, any>, any])[])[],
    options?: InsertOptions
  ) => Promise<PkeyResult | null>;
  
  /** Intercept update() */
  update?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextUpdate,
    conditions: Conds,
    values: readonly (readonly [Column<any, any>, any])[],
    options?: UpdateOptions
  ) => Promise<PkeyResult | null>;
  
  /** Intercept updateMany() */
  updateMany?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextUpdateMany,
    records: readonly (readonly (readonly [Column<any, any>, any])[])[],
    options?: UpdateManyOptions
  ) => Promise<PkeyResult | null>;
  
  /** Intercept delete() */
  delete?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextDelete,
    conditions: Conds,
    options?: DeleteOptions
  ) => Promise<PkeyResult | null>;
  
  /** Intercept execute() - lowest level, catches ALL SQL queries */
  execute?: (
    this: S,
    next: NextExecute,
    sql: string,
    params?: unknown[]
  ) => Promise<ExecuteResult>;
  
  /** Intercept query() - catches raw SQL that returns model instances */
  query?: <T extends typeof DBModel>(
    this: S,
    model: T,
    next: NextQuery<T>,
    sql: string,
    params?: unknown[]
  ) => Promise<InstanceType<T>[]>;
}

/**
 * Type for the middleware class created by createMiddleware.
 * Provides typed access to state via getCurrentContext().
 * 
 * @typeParam S - The state object type
 */
// @implements MW-1, MW-2
export interface CreatedMiddlewareClass<S extends object> {
  /** Get the current request's state (creates new instance if none exists) */
  getCurrentContext(): S;
  /** Run a function with a fresh middleware context */
  run<R>(fn: () => R): R;
  /** Check if a context exists for the current request */
  hasContext(): boolean;
  /** Clear the current context (useful for testing) */
  clearContext(): void;
  /** Constructor */
  new(): Middleware & S;
};

/**
 * Create a middleware class from a configuration object.
 * 
 * This is a simpler alternative to extending the Middleware class directly.
 * Relation loads do not call the method hooks (`find` and so on): they pass through `query` and `execute`.
 * Each request (a {@link Middleware.run} scope) gets its own copy of the state object.
 * 
 * @param config - Middleware configuration with state and hook functions
 * @returns A middleware class that can be passed to DBModel.use()
 * 
 * @category Middleware
 */
// @implements MW-1, MW-2, MW-3
export function createMiddleware<S extends object = Record<string, never>>(
  config: MiddlewareConfig<S>
): CreatedMiddlewareClass<S> {
  // Create a dynamic class extending Middleware
  class DynamicMiddleware extends Middleware {
    constructor() {
      super();
      // Copy initial state to this instance
      if (config.state) {
        // Use structuredClone for deep copy (handles nested objects/arrays)
        Object.assign(this, structuredClone(config.state));
      }
    }
    
    // Override init if provided
    init(): void {
      if (config.init) {
        config.init.call(this as unknown as S);
      }
    }
  }
  
  // Dynamically add hook methods from config
  const hookNames = [
    'find', 'findOne', 'findById', 'count',
    'create', 'createMany', 'update', 'updateMany', 'delete',
    'execute', 'query'
  ] as const;
  
  for (const hookName of hookNames) {
    const hookFn = config[hookName];
    if (hookFn) {
      // Wrap the hook to bind `this` correctly
       
      (DynamicMiddleware.prototype as any)[hookName] = function(
        this: Middleware,
        ...args: unknown[]
      ) {
         
        return (hookFn as any).apply(this, args);
      };
    }
  }
  
  return DynamicMiddleware as unknown as CreatedMiddlewareClass<S>;
}
