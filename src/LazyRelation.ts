/**
 * litedbmodel - Lazy Loading Relations
 *
 * Provides efficient batch loading of relations to avoid N+1 query problems.
 * Records in the same context share relation cache for optimal performance.
 *
 * Batch loading strategies by driver:
 * - PostgreSQL: Uses `= ANY($1::type[])` for single keys, `unnest + JOIN` for composite keys
 * - MySQL/SQLite: Uses traditional `IN (?, ?, ...)` clause
 *
 * Usage with decorators:
 * ```typescript
 * @model('posts')
 * class Post extends DBModel {
 *   @column.bigint() id?: bigint;
 *   @column.bigint() author_id?: bigint;
 *
 *   @belongsTo(() => [Post.author_id, User.id])
 *   declare author: Promise<User | null>;
 *
 *   @hasMany(() => [Post.id, Comment.post_id], {
 *     order: () => Comment.created_at.asc(),
 *   })
 *   declare comments: Promise<Comment[]>;
 * }
 *
 * // Access with await
 * const post = await Post.findOne([[Post.id, 1]]);
 * const author = await post.author;     // Loads from DB and caches
 * const author2 = await post.author;    // Returns cached value
 * const comments = await post.comments; // Loads from DB and caches
 * ```
 */

import { DBModel } from './DBModel';
import { type ConditionObject, mergeConditions } from './DBConditions';
import { dbTupleIn } from './DBValues';
import type { SelectOptions } from './types';
import { declaredOf, getSqlCastMap, type RelationType } from './decorators';
import { checkKeys } from './value-types';
import { keyIdentity, dedupeKeys, distinctKeys, inForms, type KeyForm, keyForm, type KeyIdentity, keysToMatch, withEqualKeys } from './scp/grouping';
import { inferPgType, pgAnyOf } from './drivers/pg-array-param';
import { tableOf } from './drivers/types';
import { BYTES, isTextType } from './scp/coltype';
import { equalKeysSelect } from './scp/relation';
import { assembleMakeSQL, type MakeSQL } from './scp/makesql/makesql';
import { compileSelect, pageCountText } from './scp/makesql/compile-select';
import { compileSingleKeyLimited, pgKeyArray, pgKeysJoin, pgKeysLateral, pgKeysOfOne } from './scp/makesql/compile-relation';
import { encodeJsonArrayParam, isDecimal, pgAnyBytes } from './scp/makesql/json-array';

// ============================================
// Type Inference Helpers
// ============================================

/**
 * Infer PostgreSQL array type from sample values or use sqlCast if provided
 */
// @implements REL-1-1
function inferPgArrayType(values: unknown[], sqlCast?: string): string {
  return `${sqlCast ?? inferPgType(values)}[]`;
}

/** The key values of the target's `column` as an array to `UNNEST`, of the type the values have when the declaration does not say it. */
// @implements REL-1-1, QM-1
const keyArray = (target: typeof DBModel, column: string, values: unknown[], sqlCast?: string): ReturnType<typeof pgKeyArray> =>
  holdsBytes(values) ? pgKeyArray(target.getTableName(), column, BYTES, values.map(hexOf), undefined) : pgKeyArray(target.getTableName(), column, sqlCast ?? inferPgType(values), values, target._resolveQuery());

/** Are the `values` of a key bytes? The declaration of such a column does not say so. They are sent as texts, as the generated code sends them ({@link BYTES}). */
// @implements REL-1, REL-1-1
const holdsBytes = (values: readonly unknown[]): boolean => values.some((v) => v instanceof Uint8Array);
/** The identity of a key by the {@link KeyForm}s of its columns: none that {@link keyIdentity} gives a key as it is written. */
// @implements REL-1
const formIdentity = (key: readonly unknown[], forms: readonly (KeyForm | undefined)[]): KeyIdentity => `\u0000form\u0000${String(keyIdentity(inForms(key, forms)))}`;
// @implements REL-1-1
const hexOf = (v: unknown): unknown => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);

/**
 * MySQL: which rows of the target have in `columns` a key the database takes for equal to one of `keys`: the number of that key from 1, as
 * `_lm_n`, and the key of the row, each way one is written once. A text of the list of keys takes the collation of the column.
 */
// @implements REL-1, REL-1-1
function equalKeysOfValues(target: typeof DBModel, columns: readonly string[], types: readonly (string | undefined)[], keys: readonly (readonly unknown[])[]): MakeSQL {
  const query = target._resolveQuery();
  const tableName = target.getTableName();
  const own = columns.map((c) => `${tableOf(tableName).ref}.${c}`);
  // MySQL compares a DECIMAL with a text as DOUBLEs.
  const each = types.map((type) => (isDecimal(type) ? 'CAST(? AS DECIMAL(65,30))' : '?')).join(', ');
  const list = keys.map((_, n) => `ROW(${n + 1}, ${each})`).join(', ');
  return compileSelect({
    dialect: 'mysql', tableName, cte: query === null ? undefined : { name: tableName, ...query },
    select: ['_lm_keys._lm_n', ...own.map((c, i) => `MIN(${c}) AS ${columns[i]}`)].join(', '),
    join: `JOIN (VALUES ${list}) AS _lm_keys(_lm_n, ${columns.map((_, i) => `_lm_k${i}`).join(', ')}) ON ${own.map((c, i) => `${c} = _lm_keys._lm_k${i}`).join(' AND ')}`,
    joinParams: keys.flat(),
    group: ['_lm_keys._lm_n', ...own.map((c) => `CAST(${c} AS BINARY)`)].join(', '),
  });
}

// ============================================
// Types
// ============================================

// @implements REL-2
export type { RelationType };

/** @internal */
// @implements REL-2, REL-3, LIMIT-1
export interface RelationConfig {
  targetClass: typeof DBModel;
  conditions?: ConditionObject;
  order?: string | null;
  /** Single target key (for simple relation) */
  targetKey?: string;
  /** Single source key (for simple relation) */
  sourceKey?: string;
  /** Multiple target keys (for composite key relation) */
  targetKeys?: string[];
  /** Multiple source keys (for composite key relation) */
  sourceKeys?: string[];
  /** SQL LIMIT for hasMany (per parent key) */
  limit?: number;
  /** Hard limit - throws if exceeded (overrides global hasManyHardLimit) */
  hardLimit?: number | null;
  /** Relation name for error messages */
  relationName?: string;
}

// ============================================
// Helper Functions
// ============================================

// ============================================
// LazyRelationContext
// ============================================

/**
 * Context for managing lazy-loaded relations across a set of records.
 * All records in the same context share the relation cache for batch loading.
 * @internal
 */
// @implements REL-1, REL-6
export class LazyRelationContext {
  private sourceClass: typeof DBModel;
  private records: DBModel[];
  /** Batch loads by cache key — held from the start, so concurrent first accesses share one load. */
  private batchCache: Map<string, Promise<Map<KeyIdentity, unknown>>> = new Map();
  private readonly formsOf = new Map<string, readonly (KeyForm | undefined)[]>();

  // @implements REL-1, REL-6
  constructor(
    sourceClass: typeof DBModel,
    records: DBModel[]
  ) {
    this.sourceClass = sourceClass;
    this.records = records;

    // Attach context to all records
    for (const record of records) {
      record._setRelationContext(this);
    }
  }

  /**
   * Get or load a relation for a specific record (batch mode)
   */
  // @implements REL-2, REL-6
  async getRelation<T extends DBModel>(
    record: DBModel,
    relationType: RelationType,
    config: RelationConfig
  ): Promise<T | T[] | null> {
    const cacheKey = this.getCacheKey(relationType, config);

    // Load relation for all records in the batch, unless that load is already done or in flight
    let pending = this.batchCache.get(cacheKey);
    if (!pending) {
      const load = this.batchLoadRelation(relationType, config);
      pending = load;
      this.batchCache.set(cacheKey, load);
      // A failed load is not kept, so the next access loads again.
      load.catch(() => {
        if (this.batchCache.get(cacheKey) === load) this.batchCache.delete(cacheKey);
      });
    }

    const relationMap = await pending;
    const isCompositeKey = (config.targetKeys && config.targetKeys.length > 0) || 
                           (config.sourceKeys && config.sourceKeys.length > 0);
    
    const tuple = isCompositeKey
      ? config.sourceKeys!
          .map(key => (record as unknown as Record<string, unknown>)[key])
      : [this.getSourceKeyValue(record, config)];
    // The grouping core's rule (childrenOf): a key with a null/undefined part relates to nothing.
    // Stringified, NULL became 'null' (and '' in a composite) and matched a related row whose key is
    // that text — loaded because another record of the same batch references it (#357).
    const result = tuple.some(v => v === undefined || v === null) ? undefined : (relationMap.get(keyIdentity(this.written(tuple, relationType, config))) ?? relationMap.get(formIdentity(tuple, this.keyForms(relationType, config))));

    if (relationType === 'hasMany') {
      return (result as T[]) || [];
    }
    return (result as T) || null;
  }

  /** How the texts of the key columns of a relation are compared, by position. */
  // @implements REL-1
  private keyForms(relationType: RelationType, config: RelationConfig): readonly (KeyForm | undefined)[] {
    const name = this.getCacheKey(relationType, config);
    let forms = this.formsOf.get(name);
    if (forms === undefined) {
      const [source, target] = [getSqlCastMap(this.sourceClass), getSqlCastMap(config.targetClass)];
      const sourceKeys = config.sourceKeys ?? [config.sourceKey!];
      const targetKeys = config.targetKeys ?? [config.targetKey!];
      sourceKeys.forEach((key, i) => checkKeys(declaredOf(this.sourceClass, key), declaredOf(config.targetClass, targetKeys[i])));
      forms = sourceKeys.map((key, i) => keyForm(config.targetClass.getDriverType(), source.get(key), target.get(targetKeys[i])));
      this.formsOf.set(name, forms);
    }
    return forms;
  }

  /**
   * A key as it is compared first: on MySQL as it is written, as a DECIMAL has one text for each number there and a column of texts that is
   * declared one has several; elsewhere by its {@link KeyForm}s, as a `NUMERIC` of PostgreSQL keeps the zeros each value was given.
   */
  // @implements REL-1
  private written(key: readonly unknown[], relationType: RelationType, config: RelationConfig): readonly unknown[] {
    return config.targetClass.getDriverType() === 'mysql' ? key : inForms(key, this.keyForms(relationType, config));
  }

  /**
   * Get cache key for a relation configuration.
   * Since relationName (property key) is unique within a class and all config
   * values are fixed per property, we use just relationType + relationName.
   */
  // @implements REL-6
  getCacheKey(relationType: RelationType, config: RelationConfig): string {
    // Fast path: use relationName if available (from @hasMany/@belongsTo/@hasOne decorators)
    if (config.relationName) {
      return `${relationType}:${config.relationName}`;
    }
    // Fallback for programmatic usage without relationName
    const targetKey = config.targetKey || (config.targetKeys ? config.targetKeys.join(',') : '');
    return `${relationType}:${config.targetClass.name}:${targetKey}`;
  }

  /**
   * Clear all cached relations
   */
  // @implements REL-6
  clearCache(): void {
    this.batchCache.clear();
  }

  /**
   * Batch load relation for all records.
   * Uses optimized loading strategy based on database driver:
   * - PostgreSQL: `= ANY($1::type[])` for single keys, `unnest + JOIN` for composite keys
   *   - With limit: Uses LATERAL JOIN for efficient per-key limiting
   * - MySQL/SQLite: Traditional `IN (?, ?, ...)` clause
   *   - With limit: Uses ROW_NUMBER() OVER (PARTITION BY ...) window function
   */
  // @implements REL-1, REL-1-1, REL-3, REL-5
  private async batchLoadRelation(
    relationType: RelationType,
    config: RelationConfig
  ): Promise<Map<KeyIdentity, unknown>> {
    const TargetClass = config.targetClass;
    const isCompositeKey = (config.targetKeys && config.targetKeys.length > 1) || 
                           (config.sourceKeys && config.sourceKeys.length > 1);

    // Get all source key values from records
    const sourceKeyValues: unknown[] = [];
    const compositeKeyValues: Record<string, unknown>[] = [];
    const forms = this.keyForms(relationType, config);

    for (const record of this.records) {
      if (isCompositeKey) {
        const value = this.getCompositeSourceKeyValue(record, relationType, config);
        if (value && Object.values(value).every(v => v !== undefined && v !== null)) {
          compositeKeyValues.push(value);
        }
      } else {
        const value = this.getSourceKeyValue(record, config);
        if (value !== undefined && value !== null) {
          sourceKeyValues.push(...this.written([value], relationType, config));
        }
      }
    }

    // If no values, nothing to load
    if (sourceKeyValues.length === 0 && compositeKeyValues.length === 0) {
      return new Map();
    }

    // Use target model's driver type (important for multi-DB scenarios)
    const driverType = TargetClass.getDriverType();
    let results: DBModel[];
    let targetKeys: string[];

    // Check if we need limited loading (hasMany with limit option)
    const needsLimitedLoading = relationType === 'hasMany' && config.limit != null;

    if (isCompositeKey && compositeKeyValues.length > 0) {
      // Composite key batch loading
      targetKeys = config.targetKeys!;
      const sourceKeys = config.sourceKeys!;
      
      // Build unique tuples
      const uniqueTuples = dedupeKeys(compositeKeyValues, sourceKeys) as unknown[][];
      
      if (uniqueTuples.length === 0) {
        return new Map();
      }

      if (needsLimitedLoading) {
        // Limited loading for composite keys
        if (driverType === 'postgres') {
          results = await this.batchLoadWithLateralComposite(TargetClass, targetKeys, uniqueTuples, config);
        } else {
          results = await this.batchLoadWithRowNumberComposite(TargetClass, targetKeys, uniqueTuples, config);
        }
      } else if (driverType === 'postgres') {
        // PostgreSQL: Use unnest + JOIN for composite keys
        results = await this.batchLoadWithUnnestJoin(TargetClass, targetKeys, uniqueTuples, config);
      } else {
        // MySQL/SQLite: Use traditional (col1, col2) IN ((v1, v2), ...) clause
        results = await this.batchLoadWithCompositeIn(TargetClass, targetKeys, uniqueTuples, config);
      }
    } else {
      // Single key batch loading
      const targetKey = config.targetKey!;
      targetKeys = [targetKey];
      
      // Remove duplicates (objects fall back to JSON)
      let uniqueValues: unknown[];
      if (sourceKeyValues.length > 0 && typeof sourceKeyValues[0] !== 'object') {
        uniqueValues = distinctKeys(sourceKeyValues);
      } else if (sourceKeyValues[0] instanceof Uint8Array) {
        // JSON would make an object of the bytes.
        uniqueValues = dedupeKeys(sourceKeyValues.map((k) => ({ k })), ['k']);
      } else {
        uniqueValues = [...new Set(sourceKeyValues.map(v => JSON.stringify(v)))].map(v => JSON.parse(v));
      }
      
      if (needsLimitedLoading) {
        // Limited loading for single key
        results = await this.batchLoadLimited(TargetClass, targetKey, uniqueValues, config);
      } else if (driverType === 'postgres') {
        // PostgreSQL: Use = ANY($1::type[]) for single key
        results = await this.batchLoadWithAnyArray(TargetClass, targetKey, uniqueValues, config);
      } else {
        // MySQL/SQLite: Use traditional IN (?, ?, ...) clause
        results = await this.batchLoadWithIn(TargetClass, targetKey, uniqueValues, config);
      }
    }

    // Build relation map
    const relationMap = new Map<KeyIdentity, unknown>();
    const hold = (key: KeyIdentity, result: DBModel): void => {
      const held = relationMap.get(key);
      if (relationType === 'hasMany') {
        if (held === undefined) relationMap.set(key, [result]);
        else (held as unknown[]).push(result);
      } else if (held === undefined) relationMap.set(key, result); // One row per key (belongsTo, hasOne): the first, as the relation's order puts it
    };
    const keys = (): unknown[][] => (isCompositeKey ? compositeKeyValues.map((key) => config.sourceKeys!.map((k) => key[k])) : sourceKeyValues.map((key) => [key]));
    const equal = await this.askForEqualKeys(relationType, config, keys, results, targetKeys);
    if (equal === undefined) {
      // The database gave the rows whose keys are equal to one of the batch. One written as a key of the batch is of that alone: a column
      // of texts that is declared a DECIMAL holds `1.5` and `1.50` as two. Another is of the keys that are the same number, or time.
      const given = driverType !== 'mysql' || forms.every((form) => form === undefined) ? undefined : new Set(keys().map(keyIdentity));
      for (const result of results) {
        const key = this.keyOf(result, targetKeys, relationType, config);
        const id = keyIdentity(key);
        hold(given === undefined || given.has(id) ? id : formIdentity(key, forms), result);
      }
    }
    else for (const { a, b } of equal) hold(keyIdentity(a as readonly unknown[]), b);

    return relationMap;
  }

  /** The key of a related record. */
  // @implements REL-1, REL-2
  private keyOf(result: DBModel, targetKeys: readonly string[], relationType: RelationType, config: RelationConfig): readonly unknown[] {
    return this.written(targetKeys.map((key) => (result as unknown as Record<string, unknown>)[key]), relationType, config);
  }

  /**
   * The `results`, each with its key, and once more with every other key of the batch (`keys`) the database takes for equal to
   * that: the collation of a text, and the spaces a `CHAR` ends with, are its own. It is asked, by one more statement, only
   * when a result has a key written as none of the batch is, or when a key of a belongsTo relation has found no row; else
   * `undefined`, and each result is of the key it is written with.
   */
  // @implements REL-1
  private async askForEqualKeys(
    relationType: RelationType,
    config: RelationConfig,
    keys: () => readonly (readonly unknown[])[],
    results: readonly DBModel[],
    targetKeys: readonly string[]
  ): Promise<{ readonly a: unknown; readonly b: DBModel }[] | undefined> {
    const TargetClass = config.targetClass;
    const declared = TargetClass._typesOf(targetKeys);
    const dialect = TargetClass.getDriverType();
    if (!declared.some((type) => isTextType(dialect, type))) return undefined;
    const given = [...new Map(keys().map((key) => [keyIdentity(key), key])).values()];
    const types = declared.map((type, i) => (holdsBytes(given.map((key) => key[i])) ? BYTES : type));
    if (!types.some((type) => isTextType(dialect, type))) return undefined;
    const own = results.map((result) => this.keyOf(result, targetKeys, relationType, config));
    if (given.length === 1) return results.map((result) => ({ a: given[0], b: result }));
    const asked = keysToMatch(given, own, relationType === 'belongsTo');
    if (asked.length === 0) return undefined;
    if (dialect === 'mysql') {
      const { sql, params } = assembleMakeSQL(equalKeysOfValues(TargetClass, targetKeys, types, asked));
      const rows = await TargetClass._selectForRelation(sql, params as unknown[]);
      return withEqualKeys(results, own, asked, rows.map((row) => ({ a: (row as unknown as { _lm_n: unknown })._lm_n, b: this.keyOf(row, targetKeys, relationType, config) })));
    }
    const lists = dialect === 'postgres' ? targetKeys.map((_, i) => asked.map((key) => hexOf(key[i]))) : [encodeJsonArrayParam(dialect, asked.map((key) => (key.length === 1 ? key[0] : key)))];
    const query = TargetClass._resolveQuery();
    const tableName = TargetClass.getTableName();
    const { sql, params } = assembleMakeSQL(equalKeysSelect({ dialect, tableName, columns: targetKeys, types, cte: query === null ? undefined : { name: tableName, ...query }, keys: lists, number: '_lm_n', names: targetKeys }));
    const equal = await TargetClass._selectForRelation(sql, params as unknown[]);
    return withEqualKeys(results, own, asked, equal.map((row) => ({ a: (row as unknown as { _lm_n: unknown })._lm_n, b: this.keyOf(row, targetKeys, relationType, config) })));
  }

  /**
   * PostgreSQL optimized: Single key batch load using = ANY($1::type[])
   */
  // @implements REL-1, REL-1-1
  private async batchLoadWithAnyArray(
    TargetClass: typeof DBModel,
    targetKey: string,
    values: unknown[],
    config: RelationConfig
  ): Promise<DBModel[]> {
    const { ref } = tableOf(TargetClass.getTableName());
    // Get sqlCast from target model's column metadata
    const sqlCastMap = getSqlCastMap(TargetClass);
    const sqlCast = sqlCastMap.get(targetKey);
    const bytes = holdsBytes(values);
    
    // Build conditions
    const conditions: ConditionObject = mergeConditions(
      { __raw__: [bytes ? pgAnyBytes(`${ref}.${targetKey}`) : pgAnyOf(`${ref}.${targetKey}`, inferPgArrayType(values, sqlCast)), [bytes ? values.map(hexOf) : values]] },
      config.conditions,
    );
    
    const options: SelectOptions = {};
    if (config.order) options.order = config.order;
    
    return await TargetClass._selectForRelation(conditions, options, {
      hardLimit: config.hardLimit,
      propertyKey: config.relationName,
      sourceModelName: DBModel._nameOfModel(this.sourceClass),
    });
  }

  /**
   * PostgreSQL optimized: Composite key batch load using unnest + JOIN
   */
  // @implements REL-1, REL-1-1, QM-1
  private async batchLoadWithUnnestJoin(
    TargetClass: typeof DBModel,
    targetKeys: string[],
    tuples: unknown[][],
    config: RelationConfig
  ): Promise<DBModel[]> {
    const { ref } = tableOf(TargetClass.getTableName());
    
    // Get sqlCast map from target model
    const sqlCastMap = getSqlCastMap(TargetClass);
    
    // Transpose tuples to column arrays: [[1,a], [2,b]] -> [[1,2], [a,b]]
    const columnArrays: unknown[][] = targetKeys.map((_, colIndex) => 
      tuples.map(tuple => tuple[colIndex])
    );
    
    const keys = columnArrays.map((arr, i) => keyArray(TargetClass, targetKeys[i], arr, sqlCastMap.get(targetKeys[i])));
    const keyParams = keys.flatMap((key) => key.params);
    
    const { rows, names, unnest, on } = pgKeysJoin(ref, targetKeys, keys.map((key) => key.sql));
    
    // Keys that hold the QUERY go into a CTE before the model's own: past it, a QUERY named as the table it
    // reads would read itself.
    const readsQuery = keys.some((key) => key.readsQuery);
    const options: SelectOptions = readsQuery
      ? {
          cte: { name: rows, sql: `SELECT * FROM ${unnest} AS _k(${names})`, params: keyParams },
          join: `JOIN ${rows} ON ${on}`,
        }
      : { join: `JOIN ${unnest} AS ${rows}(${names}) ON ${on}`, joinParams: keyParams };
    // The model's columns, not those of the key rows
    options.select = TargetClass._selectOf(ref);
    if (config.order) options.order = config.order;
    
    return await TargetClass._selectForRelation(config.conditions || {}, options, {
      hardLimit: config.hardLimit,
      propertyKey: config.relationName,
      sourceModelName: DBModel._nameOfModel(this.sourceClass),
    });
  }

  /**
   * MySQL/SQLite: Single key batch load using IN (?, ?, ...)
   */
  // @implements REL-1, REL-1-1
  private async batchLoadWithIn(
    TargetClass: typeof DBModel,
    targetKey: string,
    values: unknown[],
    config: RelationConfig
  ): Promise<DBModel[]> {
    // The key set first, then the relation's conditions — the order the SCP batch binds them in.
    const conditions: ConditionObject = mergeConditions({ [targetKey]: values }, config.conditions);

    const options: SelectOptions = {};
    if (config.order) options.order = config.order;
    
    return await TargetClass._selectForRelation(conditions, options, {
      hardLimit: config.hardLimit,
      propertyKey: config.relationName,
      sourceModelName: DBModel._nameOfModel(this.sourceClass),
    });
  }

  /**
   * MySQL/SQLite: Composite key batch load using (col1, col2) IN ((v1, v2), ...)
   */
  // @implements REL-1, REL-1-1
  private async batchLoadWithCompositeIn(
    TargetClass: typeof DBModel,
    targetKeys: string[],
    tuples: unknown[][],
    config: RelationConfig
  ): Promise<DBModel[]> {
    const conditions: ConditionObject = mergeConditions(config.conditions, { __tuple__: dbTupleIn(targetKeys, tuples) });

    const options: SelectOptions = {};
    if (config.order) options.order = config.order;
    
    return await TargetClass._selectForRelation(conditions, options, {
      hardLimit: config.hardLimit,
      propertyKey: config.relationName,
      sourceModelName: DBModel._nameOfModel(this.sourceClass),
    });
  }

  // ============================================
  // Limited Loading Methods (with LIMIT per parent key)
  // ============================================

  /** Single key batch load with a LIMIT per parent, as the generated code's ({@link compileSingleKeyLimited}). */
  // @implements REL-3, REL-1-1, MODEL-3
  private batchLoadLimited(TargetClass: typeof DBModel, targetKey: string, values: unknown[], config: RelationConfig): Promise<DBModel[]> {
    const read = TargetClass._limitedRead();
    const { sql, params } = compileSingleKeyLimited({
      ...read, targetKey, values, limit: config.limit!, order: config.order || undefined, conditions: TargetClass._scopedConditions(config.conditions),
      keys: read.dialect === 'postgres' ? keyArray(TargetClass, targetKey, values, getSqlCastMap(TargetClass).get(targetKey)) : undefined,
    });
    // The limit is in the statement: no hardLimit check
    return TargetClass._selectForRelation(sql, params, read.dialect === 'postgres' ? undefined : { without: '_lm_rn' });
  }

  /**
   * PostgreSQL: Composite key batch load with LIMIT using LATERAL JOIN.
   */
  // @implements REL-3, REL-1-1, MODEL-3
  private async batchLoadWithLateralComposite(
    TargetClass: typeof DBModel,
    targetKeys: string[],
    tuples: unknown[][],
    config: RelationConfig
  ): Promise<DBModel[]> {
    const { ref } = tableOf(TargetClass.getTableName());
    const limit = config.limit!;
    
    // Get sqlCast map from target model
    const sqlCastMap = getSqlCastMap(TargetClass);
    
    // Transpose tuples to column arrays
    const columnArrays: unknown[][] = targetKeys.map((_, colIndex) => 
      tuples.map(tuple => tuple[colIndex])
    );
    
    const keys = columnArrays.map((arr, i) => keyArray(TargetClass, targetKeys[i], arr, sqlCastMap.get(targetKeys[i])));
    
    // Build LATERAL inner SQL using buildSelectSQL
    const lateralParams: unknown[] = [];
    const lateralConditions: ConditionObject = TargetClass._scopedConditions(mergeConditions({ __raw__: pgKeysOfOne(ref, targetKeys) }, config.conditions));
    const { sql: lateralSql } = TargetClass.buildSelectSQL(
      lateralConditions,
      {
        order: config.order || undefined,
        limit,
      },
      lateralParams
    );
    
    // Build final SQL
    const sql = pgKeysLateral(ref, keys.map((key) => key.sql), lateralSql);
    const params = [...keys.flatMap((key) => key.params), ...lateralParams];
    
    // Use raw SQL mode - limit is already applied at SQL level, so no hardLimit check needed
    return await TargetClass._selectForRelation(sql, params);
  }

  /** The rows of `rankedSql` that `_lm_rn` numbers up to `limit`. The number is not a column of theirs. */
  // @implements REL-3
  private async selectRanked(TargetClass: typeof DBModel, rankedSql: string, rankedParams: unknown[], limit: number): Promise<DBModel[]> {
    const params: unknown[] = [];
    const { sql } = TargetClass.buildSelectSQL(
      { __raw__: `_lm_rn <= ${pageCountText('LIMIT', limit)}` },
      {
        tableName: 'ranked',
        cte: { name: 'ranked', sql: rankedSql, params: rankedParams },
      },
      params
    );
    
    // Use raw SQL mode - limit is already applied at SQL level, so no hardLimit check needed
    return await TargetClass._selectForRelation(sql, params, { without: '_lm_rn' });
  }

  /**
   * MySQL/SQLite: Composite key batch load with LIMIT using ROW_NUMBER().
   */
  // @implements REL-3, MODEL-3
  private async batchLoadWithRowNumberComposite(
    TargetClass: typeof DBModel,
    targetKeys: string[],
    tuples: unknown[][],
    config: RelationConfig
  ): Promise<DBModel[]> {
    const limit = config.limit!;
    const orderBy = config.order || targetKeys.join(', ');
    const partitionBy = targetKeys.join(', ');
    
    const cteParams: unknown[] = [];
    
    const cteConditions: ConditionObject = TargetClass._scopedConditions(mergeConditions({ __tuple__: dbTupleIn(targetKeys, tuples) }, config.conditions));
    
    // Build inner SQL using buildSelectSQL
    const { sql: cteSql } = TargetClass.buildSelectSQL(
      cteConditions,
      {
        select: `*, ROW_NUMBER() OVER (PARTITION BY ${partitionBy} ORDER BY ${orderBy}) AS _lm_rn`,
      },
      cteParams
    );
    
    return this.selectRanked(TargetClass, cteSql, cteParams, limit);
  }

  /**
   * Get composite source key value as object
   */
  // @implements REL-2
  private getCompositeSourceKeyValue(
    record: DBModel,
    relationType: RelationType,
    config: RelationConfig
  ): Record<string, unknown> {
    const sourceKeys = config.sourceKeys!;
    const values = this.written(sourceKeys.map((key) => (record as unknown as Record<string, unknown>)[key]), relationType, config);
    return Object.fromEntries(sourceKeys.map((key, i) => [key, values[i]]));
  }

  /**
   * Get source key value from a record
   */
  // @implements REL-2
  private getSourceKeyValue(
    record: DBModel,
    config: RelationConfig
  ): unknown {
    const sourceKey = config.sourceKey!;
    return (record as unknown as Record<string, unknown>)[sourceKey];
  }
}

