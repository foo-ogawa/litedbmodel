/**
 * litedbmodel v2 SCP — the primary key of the rows a write wrote, on MySQL, which has no `RETURNING`.
 *
 * How the key is known follows from the write alone, so the plan is made where the statement is ({@link insertKeys},
 * {@link updateManyKeys}, {@link whereKeys}) and nothing is derived from a statement's text:
 *
 *  | write                                      | the key                                                              |
 *  |--------------------------------------------|----------------------------------------------------------------------|
 *  | create                                     | what the call gave ({@link KeysOf.given}); AUTO_INCREMENT: the insert id |
 *  | createMany                                 | what the call gave; AUTO_INCREMENT: read after the write, from the insert id up |
 *  | upsert, the conflict on the primary key    | as create / createMany                                               |
 *  | upsert, the conflict on another key        | read after the write, by that key                                    |
 *  | insert-or-ignore of one record             | as create; a duplicate key is no row                                 |
 *  | insert-or-ignore of many                   | as createMany, of the records that are no duplicate                  |
 *  | update / updateMany / delete               | read, and the rows locked, before the write                          |
 *  | updateMany that writes the primary key     | read after the write, by the key and the primary key of each record; |
 *  |                                            | with a default filter, before it: the primary key each record writes |
 *
 * A given value is the answer only where MySQL reads the column as it was written ({@link readsAsGiven}); a key of
 * another type is read after the write, by the values given.
 *
 * The reads run on the connection of the write, inside its transaction (`pool-executor.mysqlReturning`); a write has one.
 */

import { append } from '../../append';
import type { ListItem } from '../../drivers/statement-shape';
import { normalizeSqlTypeToken, sqlTypeToBcScalar } from '../coltype';
import { decimalList, mysqlKeyElement, tuplesIn, valuesIn, type ColumnTypes, type KeyElement } from './json-array';
import { textMemo } from './text-memo';
import { Unsupported } from '../unsupported';

/** Why a write that changes a primary key is refused. */
// @implements CRUD-4
const KEY_CHANGED = 'MySQL cannot return the primary key of an update that changes it';

/** MySQL's duplicate-key error (`ER_DUP_ENTRY`). */
// @implements CRUD-4, CRUD-5-1
export const MYSQL_ER_DUP_ENTRY = 1062;

/** A read of primary keys: `sql`, the WHERE of the write where it is given beside it ({@link KeysOf.shared}), `tail`. */
// @implements CRUD-4, CRUD-4-1
export interface KeyRead {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly tail: string;
}

/** What the connection does beside a write that returns the keys of its rows. */
// @implements CRUD-4, CRUD-4-1
export interface MysqlKeys {
  /** The column the insert id is the value of; `''` when none is. */
  readonly idColumn: string;
  /** Read, and the rows locked, before the write: the rows are the answer. None: the write does not run. */
  readonly before: KeyRead | null;
  /** Read after the write. */
  readonly after: KeyRead | null;
  /**
   * Run before the write, `''` when none is: it fixes what the transaction sees, and {@link after} then binds the insert
   * id alone. The ids of a bulk INSERT need not be consecutive (`innodb_autoinc_lock_mode=2`): the rows other sessions
   * insert meanwhile stay unseen (REPEATABLE READ), and {@link counted} fails what is left.
   */
  readonly anchorSql: string;
  /** The write must write as many rows as were read. */
  readonly counted: boolean;
  /** A duplicate key is a row that was left out: the answer is empty. */
  readonly skipsDuplicate: boolean;
  /**
   * Of a list, read once a duplicate failed the write: the text of a statement over the list, the first param of the write, or
   * NULL. The rows of that one are its records, in order, that have the key of a row (`found`) or of another record, by any
   * unique index; `keys` names the keys a record has in common with others. The write and {@link after} have three more
   * params, the first and the last record they are of and a JSON list of the numbers they leave out. Nothing is told to skip
   * a duplicate: the write fails on one, so that what is written is this call's in every isolation level.
   */
  readonly duplicates: KeyRead | null;
  /**
   * Of a list whose values are parameters of their own: the statements of some of its records, by their numbers from 0. {@link duplicates}
   * is then the text of a statement with `{rows}` where the records are written, each after its number from 1.
   */
  readonly some?: {
    readonly count: number;
    readonly write: (of: readonly number[]) => Bound;
    readonly after: (of: readonly number[]) => KeyRead | null;
    readonly rows: Bound;
  };
}

/** A statement, or a part of one, and its parameters. */
// @implements CRUD-4, CRUD-4-1
export interface Bound {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** The answer of a write: {@link given} from the call's own values, the rest from the connection. */
// @implements CRUD-4, CRUD-4-1
export interface KeysOf {
  /** `null`: every column is given, and the write returns nothing. */
  readonly plan: MysqlKeys | null;
  /** The columns whose value is the one the call gave. */
  readonly given: readonly string[];
  /** The insert id is 0 where an upsert found its row as it writes it: the column then has the value given. */
  readonly idOrGiven?: true;
  /** The write's WHERE completes {@link MysqlKeys.before}. */
  readonly shared?: true;
}

/** The primary key of a table. */
// @implements CRUD-4, CRUD-4-1
export interface PrimaryKey {
  readonly columns: readonly string[];
  readonly autoInc: string | null;
}

// @implements CRUD-4, CRUD-4-1
const NOTHING: MysqlKeys = { idColumn: '', before: null, after: null, anchorSql: '', counted: false, skipsDuplicate: false, duplicates: null };

/** Does MySQL read a value of this type as it was written? Not a DECIMAL (its scale), a time (its precision), a CHAR (its padding). */
// @implements CRUD-4, CRUD-4-1
function readsAsGiven(sqlType: string | undefined): boolean {
  if (sqlType === undefined) return false;
  const base = normalizeSqlTypeToken(sqlType);
  return base === 'TEXT' || base === 'VARCHAR' || base === 'UUID' || sqlTypeToBcScalar(sqlType) === 'int';
}

/** What the answer of an INSERT depends on. */
// @implements CRUD-4, CRUD-4-1
export interface InsertFacts {
  readonly table: string;
  readonly pk: PrimaryKey;
  /** The columns it writes. */
  readonly columns: readonly string[];
  readonly types: ColumnTypes;
  /** The columns of no declared type ({@link InsertFacts.types} says how their values are passed, not what they are). */
  readonly uncast?: ReadonlySet<string>;
  readonly conflict?: readonly string[];
  readonly ignore?: boolean;
  /** Of one record: each column's value. */
  readonly one?: readonly ListItem[];
  /** Of a list: the columns some record gives SQL for. */
  readonly sqlColumns?: ReadonlySet<string>;
  /** Of a list: the JSON of its records. */
  readonly many?: unknown;
  /** Of a list: how each column is read of the JSON of its records. */
  readonly reads?: Readonly<Record<string, { readonly type: string; readonly text: boolean }>>;
  /** Of a list, where the call has its values: those of a column ({@link mysqlKeyElement}). */
  readonly valuesOf?: (column: string) => readonly unknown[];
  /** Of a list whose values are parameters of their own, instead of {@link many}: those of some columns, record by record. */
  readonly rows?: (columns: readonly string[]) => readonly (readonly unknown[])[];
  /** Of such a list where a duplicate is left out: the INSERT of some of its records, by their numbers from 0. */
  readonly write?: (of: readonly number[]) => Bound;
  /** Every record has a value of its own in the AUTO_INCREMENT column, where it is written. */
  readonly idsGiven?: boolean;
}

/** The answer of an INSERT. */
// @implements CRUD-4, CRUD-4-1
export function insertKeys(f: InsertFacts): KeysOf {
  const { table, pk: { columns: pk, autoInc }, columns, types, one } = f;
  const gives = (c: string): boolean => columns.includes(c) && (one === undefined ? f.sqlColumns?.has(c) !== true : one.some((i) => i.column === c && i.sql === '?'));
  const needs = (keys: readonly string[], why: string): void => {
    const none = keys.find((k) => !gives(k));
    if (none !== undefined) throw new Unsupported(`MySQL returns ${why}: '${none}' needs a value, which is not SQL`);
  };
  const skipsDuplicate = f.ignore === true;
  const duplicates = skipsDuplicate && one === undefined ? duplicatesOf(f) : null;
  const head = `SELECT ${pk.join(', ')} FROM ${table} WHERE `;
  const tail = ` ORDER BY ${pk.join(', ')}`;
  const some = (keys?: readonly string[]): Pick<MysqlKeys, 'some'> => (duplicates === null || f.rows === undefined || f.write === undefined ? {} : { some: {
    count: f.rows(pk).length, write: f.write, rows: numbered(f.rows(Object.keys(f.reads ?? {}))),
    after: (of) => (keys === undefined ? null : { ...keyed({ ...f, rows: (c) => { const all = f.rows!(c); return of.map((i) => all[i]); } }, head, keys), tail }),
  } });
  const read = (keys: readonly string[], counted: boolean): KeysOf => ({ plan: { ...NOTHING, after: { ...keyed(f, head, keys), tail }, counted, skipsDuplicate, duplicates, ...some(keys) }, given: [] });
  const upsert = f.conflict !== undefined && f.ignore !== true;
  if (upsert && f.conflict!.some((c) => !pk.includes(c))) {
    needs(f.conflict!, 'the keys of an upsert by the columns of its conflict');
    return read(f.conflict!, false);
  }
  const id = autoInc !== null && pk.includes(autoInc) ? autoInc : undefined;
  // The keys of a list are read of what the call gave, which SQL is not.
  if (one === undefined) needs(pk.filter((c) => f.sqlColumns?.has(c) === true), 'the primary key a create gives');
  const own = pk.filter((c) => c !== id);
  needs(own, 'the primary key a create gives');
  // A value the call gave to a column of no declared type is not the key as the table has it.
  const exact = own.every((c) => readsAsGiven(types[c])) && !pk.some((c) => f.uncast?.has(c) === true && columns.includes(c));
  // MySQL makes the value.
  const made = one !== undefined ? id !== undefined : id !== undefined && !columns.includes(id);
  if (made && one !== undefined && exact) return { plan: { ...NOTHING, idColumn: id!, skipsDuplicate }, given: own, ...(upsert && gives(id!) ? { idOrGiven: true as const } : {}) };
  if (made) return { plan: { ...NOTHING, after: { sql: `${head}${id} ${one === undefined ? '>=' : '='} ?`, params: [], tail }, anchorSql: `SELECT 1 FROM ${table} LIMIT 1`, counted: true, skipsDuplicate, duplicates, ...some() }, given: [] };
  if (duplicates !== null || !exact || (id !== undefined && f.idsGiven !== true)) return read(pk, !upsert);
  return { plan: skipsDuplicate ? { ...NOTHING, skipsDuplicate } : null, given: pk };
}

/** The number of a record in the list, a column of its JSON_TABLE; and the records a statement of some of them is of ({@link MysqlKeys.duplicates}). */
// @implements CRUD-5-1
export const ORDINAL = '_lm_n FOR ORDINALITY';
// @implements CRUD-5-1
export const inRange = (ref: string): string => ` WHERE ${ref}._lm_n BETWEEN ? AND ? AND ${ref}._lm_n NOT IN (SELECT /*+ SUBQUERY(MATERIALIZATION) */ s.n FROM JSON_TABLE(?, '$[*]' COLUMNS(n BIGINT PATH '$')) AS s)`;

/**
 * {@link MysqlKeys.duplicates}: MySQL has the unique indexes, so MySQL is asked to write the statement that looks for them. Left
 * out is an index of a column the write does not name, whose value no record has; and one of a part of a column, of an
 * expression, or of a type or a character set whose values a record's might equal only once they are stored. The write then
 * fails again on a duplicate by such a one.
 */
// @implements CRUD-5-1
function duplicatesOf(f: InsertFacts): KeyRead {
  const text = (s: string): string => `'${s.replace(/'/g, "''")}'`;
  const bare = (name: string): string => name.replace(/`/g, '');
  const table = bare(f.table).split('.');
  const reads = Object.entries(f.reads ?? {});
  if (reads.length === 0) return { sql: 'SELECT NULL AS `text`', params: [], tail: '' };
  const written = reads.map(([c, r]) => `SELECT ${text(bare(c))} AS name, ${text(`u{i}.${c}`)} AS own, ${text(f.rows !== undefined ? (r.text ? `CONVERT(v.${c} USING utf8mb4)` : `CAST(v.${c} AS ${castOf(r.type, f.rows([c]))})`) : r.text ? `JSON_UNQUOTE(v.${c})` : `v.${c}`)} AS given, ${r.text} AS is_text`).join(' UNION ALL ');
  const list = f.rows !== undefined ? `(VALUES {rows}) AS v(_lm_n, ${reads.map(([c]) => c).join(', ')})` : `JSON_TABLE(', CHAR(63 USING utf8mb4), ', ''$[*]'' COLUMNS(${ORDINAL}, ${reads.map(([c, r]) => `${c} ${r.type} PATH ${text(text(`$.${c}`)).slice(1, -1)}`).join(', ')})) AS v`;
  const each = (piece: string, separator: string): string => `GROUP_CONCAT(REPLACE(${piece}, '{i}', i) ORDER BY i SEPARATOR ${text(separator)})`;
  // `{i}` is the number of the index.
  const indexes = `SELECT ROW_NUMBER() OVER (ORDER BY s.INDEX_NAME) AS i, MIN(w.own) AS own, GROUP_CONCAT(CONCAT(w.own, ' = ', w.given, IF(w.is_text, CONCAT(' COLLATE ', c.COLLATION_NAME), '')) SEPARATOR ' AND ') AS same, GROUP_CONCAT(CONCAT(w.given, IF(w.is_text, CONCAT(' COLLATE ', c.COLLATION_NAME), ''))) AS given, GROUP_CONCAT(CONCAT(w.given, ' IS NULL') SEPARATOR ' OR ') AS absent FROM information_schema.STATISTICS AS s LEFT JOIN information_schema.COLUMNS AS c ON c.TABLE_SCHEMA = s.TABLE_SCHEMA AND c.TABLE_NAME = s.TABLE_NAME AND c.COLUMN_NAME = s.COLUMN_NAME LEFT JOIN (${written}) AS w ON w.name = s.COLUMN_NAME WHERE s.TABLE_SCHEMA = ${table.length > 1 ? text(table[0]) : 'DATABASE()'} AND s.TABLE_NAME = ${text(table[table.length - 1])} AND s.NON_UNIQUE = 0 GROUP BY s.INDEX_NAME HAVING SUM(CASE WHEN s.SUB_PART IS NOT NULL OR w.name IS NULL THEN 1 WHEN w.is_text THEN NOT (c.DATA_TYPE IN ('char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext') AND c.CHARACTER_SET_NAME = 'utf8mb4') ELSE c.DATA_TYPE NOT IN ('tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'decimal') END) = 0`;
  const found = "CONCAT(own, ' IS NOT NULL')";
  return {
    sql: `SELECT /*+ SET_VAR(group_concat_max_len = 1048576) */ CONCAT('SELECT v._lm_n AS n, ', ${each(found, ' OR ')}, ' AS found, CONCAT_WS('','', ', ${each("'IF(v._lm_c{i} > 1, CONCAT(''{i}:'', v._lm_g{i}), NULL)'", ', ')}, ') AS \`keys\` FROM (SELECT v.*, ', ${each("CONCAT('IF(', absent, ', 0, COUNT(*) OVER (PARTITION BY ', given, ')) AS _lm_c{i}, MIN(v._lm_n) OVER (PARTITION BY ', given, ') AS _lm_g{i}')", ', ')}, ' FROM ${list}) AS v', ${each(`CONCAT(${text(` LEFT JOIN ${f.table} AS u{i} ON `)}, same)`, '')}, ' WHERE ', ${each(`CONCAT('v._lm_c{i} > 1 OR ', ${found})`, ' OR ')}, ' ORDER BY v._lm_n FOR UPDATE OF ', ${each("'u{i}'", ', ')}) AS \`text\` FROM (${indexes}) AS x`,
    params: [],
    tail: '',
  };
}

/** The rows whose `columns` are one of `rows`, each value a parameter. */
// @implements CRUD-4, CRUD-4-1
const among = (columns: readonly string[], types: readonly (string | undefined)[], rows: readonly (readonly unknown[])[]): Bound =>
  columns.length === 1 ? valuesIn(columns[0], types[0], rows.map(([v]) => v)) : tuplesIn(columns, types, rows);

/** What `CAST` calls the type a column of a list of records is read as, with a scale that holds every one of `values`. */
// @implements CRUD-5-1
const castOf = (type: string, values: readonly (readonly unknown[])[]): string => (/INT\b/.test(type) ? 'DECIMAL(65,0)' : decimalList(type, values.map(([v]) => v)));

/** The records of a list in a `VALUES`, each after its number from 1. */
// @implements CRUD-5-1
const numbered = (rows: readonly (readonly unknown[])[]): Bound => ({ sql: rows.map((r, i) => `ROW(${[i + 1, ...r.map(() => '?')].join(', ')})`).join(', '), params: rows.flat() });

/** The rows whose `keys` are those of the call. */
// @implements CRUD-4, CRUD-4-1
function keyed(f: InsertFacts, head: string, keys: readonly string[]): { sql: string; params: readonly unknown[] } {
  if (f.one !== undefined) return { sql: head + keys.map((k) => `${k} = ?`).join(' AND '), params: keys.flatMap((k) => f.one!.find((i) => i.column === k)!.params ?? []) };
  if (f.rows !== undefined) {
    const found = among(keys, keys.map((k) => f.types[k]), f.rows(keys));
    return { sql: head + found.sql, params: found.params };
  }
  const { columns, reads } = recordKeys(keys, f.types, 'v', f.valuesOf);
  const [ordinal, range] = f.ignore === true ? [`${ORDINAL}, `, inRange('v')] : ['', ''];
  const also = reads.flatMap((r) => (r.also === undefined ? [] : [r.also(r.key)])).join(' AND ');
  const where = also === '' ? range : range === '' ? ` WHERE ${also}` : `${range} AND ${also}`;
  return { sql: `${head}(${keys.join(', ')}) IN (SELECT ${reads.map((r) => r.select).join(', ')} FROM JSON_TABLE(?, '$[*]' COLUMNS(${ordinal}${columns.join(', ')})) AS v${where})`, params: [f.many] };
}

/** `keys` of the records in a JSON parameter: the columns of its JSON_TABLE, called `ref`, and how each key column is compared with it. */
// @implements CRUD-4, CRUD-4-1
export function recordKeys(keys: readonly string[], types: ColumnTypes | undefined, ref: string, valuesOf?: (column: string) => readonly unknown[] | undefined): { columns: string[]; reads: (Pick<KeyElement, 'value' | 'also'> & { key: string; select: string })[] } {
  const elements = keys.map((key) => ({ key, ...mysqlKeyElement(key, `$.${key}`, types?.[key], valuesOf?.(key), `${ref}.`) }));
  return { columns: elements.flatMap((e) => e.columns), reads: elements.map(({ key, select, value, also }) => ({ key, select, value, also })) };
}

/** What the key column `column` of a row is, where it is that of a record. */
// @implements CRUD-4, CRUD-4-1
export const sameKey = (column: string, read: Pick<KeyElement, 'select' | 'also'>): string => `${column} = ${read.select}${read.also === undefined ? '' : ` AND ${read.also(column)}`}`;

/** The answer of an UPDATE (`set`: the columns it changes) or a DELETE: the rows its WHERE names, which the caller adds ({@link KeysOf.shared}). */
// @implements CRUD-4, CRUD-4-1
export function whereKeys(table: string, pk: readonly string[], set?: readonly string[]): KeysOf {
  if (set?.some((c) => pk.includes(c))) throw new Unsupported(KEY_CHANGED);
  return { plan: { ...NOTHING, before: { sql: `SELECT ${pk.join(', ')} FROM ${table}`, params: [], tail: ` ORDER BY ${pk.join(', ')} FOR UPDATE` }, counted: set === undefined }, given: [], shared: true };
}

/** The `CAST` that holds every one of `values`, where each is an integer or the digits of one; `undefined` where one is not. */
// @implements CRUD-4
function integerCast(values: readonly unknown[]): 'SIGNED' | 'UNSIGNED' | undefined {
  const digits = (v: unknown): boolean => typeof v === 'bigint' || Number.isSafeInteger(v) || (typeof v === 'string' && /^(0|-?[1-9][0-9]*)$/.test(v));
  if (values.length === 0 || !values.every(digits)) return undefined;
  const all = values.map((v) => BigInt(v as string));
  if (all.every((v) => v >= -(2n ** 63n) && v < 2n ** 63n)) return 'SIGNED';
  return all.every((v) => v >= 0n && v < 2n ** 64n) ? 'UNSIGNED' : undefined;
}

/**
 * How a primary key column that a record writes is read of it (`ref`, the alias of its JSON_TABLE, and `target`, that of the
 * table) before the write: the column of the JSON_TABLE, and the value as the table will have it. `values` are those the
 * records write, where they are known. Fails for a type MySQL does not read as it was written ({@link readsAsGiven}), and for
 * no type.
 */
// @implements CRUD-4, CRUD-4-1
export function writtenKeyRead(column: string, sqlType: string | undefined, ref: string, target: string, values: readonly unknown[]): { column: string; select: string } {
  const number = writtenNumber(sqlType, `${ref}.${column}`, `${target}.${column}`, values);
  if (number !== undefined) return { column: `${column} DECIMAL(65,0) PATH '$.${column}'`, select: number };
  const { columns, reads } = recordKeys([column], { [column]: sqlType! }, ref, () => (values.length === 0 ? undefined : values));
  return { column: columns.join(', '), select: reads[0].value };
}

/** `value`, a DECIMAL that a record writes to the primary key column `target`, as the table will have it; `undefined` where the values are texts. */
// @implements CRUD-4, CRUD-4-1
function writtenNumber(sqlType: string | undefined, value: string, target: string, values: readonly unknown[]): string | undefined {
  if (sqlType === undefined || !readsAsGiven(sqlType)) throw new Unsupported(KEY_CHANGED);
  if (sqlTypeToBcScalar(sqlType) === 'int') {
    // Past a BIGINT, CAST gives the largest one: the sum then overflows, and the read fails.
    return `CAST(${value} AS SIGNED) + (${value} > 9223372036854775807) * 9223372036854775807`;
  }
  // A column declared TEXT may be of another type (`passthrough`): IF gives the value in the type of the column.
  const cast = integerCast(values);
  return cast === undefined ? undefined : `IF(0, ${target}, CAST(${value} AS ${cast}))`;
}

/**
 * The answer of an UPDATE joined to the records of a JSON parameter: `from` is the join, `u` the table in it. The rows are read
 * before the write, by the primary key they have or, with `select`, by what each of its columns will be. With `written`, which
 * finds a row by what the records wrote, they are read after it instead.
 */
// @implements CRUD-4, CRUD-4-1
export function joinedKeys(pk: readonly string[], from: { readonly sql: string; readonly params: readonly unknown[] }, written?: string, select?: readonly string[]): KeysOf {
  const keys = pk.map((c) => `u.${c}`).join(', ');
  const [columns, order] = select === undefined ? [keys, keys] : [select.map((s, i) => `${s} AS ${pk[i]}`).join(', '), pk.map((_, i) => i + 1).join(', ')];
  const read = { sql: `SELECT DISTINCT ${columns} FROM ${from.sql}`, params: from.params, tail: ` ORDER BY ${order}` };
  if (written !== undefined) return { plan: { ...NOTHING, after: { ...read, sql: `SELECT DISTINCT ${keys} FROM ${written}`, params: from.params.slice(0, 1) } }, given: [] };
  return { plan: { ...NOTHING, before: { ...read, tail: `${read.tail} FOR UPDATE OF u` } }, given: [] };
}

/** What the answer of a batch UPDATE depends on whose values are parameters of their own. */
// @implements CRUD-4, CRUD-4-1
export interface UpdateFacts {
  readonly table: string;
  readonly pk: readonly string[];
  readonly types: ColumnTypes;
  /** The columns whose type the declaration does not say. */
  readonly uncast?: ReadonlySet<string>;
  /** The columns that find the row of a record, and those it writes. */
  readonly keys: readonly string[];
  readonly set: readonly string[];
  readonly records: readonly Readonly<Record<string, unknown>>[];
  /** Does the record leave the column as it is? */
  readonly skips: (record: number, column: string) => boolean;
  /** A value that is SQL, as it is written. */
  readonly sqlOf: (value: unknown) => Bound | undefined;
  /** The table called `t`, joined to the records called `v`, of which `_skip_c` tells those that leave `c` as it is. */
  readonly joined: Bound;
  /** The columns of {@link joined} that some record leaves as they are. */
  readonly skipped: readonly string[];
  /** The default filter of the model, on `t`. */
  readonly filter: Bound;
}

/**
 * The answer of a batch UPDATE. Where the records write no primary key, the rows are read before the write by the keys of the
 * records. Where they write one, a row is found after it by what they wrote (a value SQL makes names no row). A default filter
 * cannot be asked then, as the write may change what it names: the keys are what the records write, read before it of the rows
 * the filter admits.
 */
// @implements CRUD-4, CRUD-4-1
export function updatedKeys(f: UpdateFacts): KeysOf {
  const { table, pk, types, keys, records, sqlOf, filter } = f;
  const order = pk.map((_, i) => i + 1).join(', ');
  const plain = `SELECT ${pk.map((c) => `t.${c}`).join(', ')} FROM ${table} AS t WHERE `;
  const where = filter.sql === '' ? '' : ` AND ${filter.sql}`;
  const set = pk.filter((c) => f.set.includes(c));
  if (set.length === 0) {
    // Read through the join of the write, which locks the rows it updates: a list of many keys is read as a scan of the table.
    const sql = `SELECT DISTINCT ${pk.map((c) => `t.${c}`).join(', ')} FROM ${f.joined.sql}${filter.sql === '' ? '' : ` WHERE ${filter.sql}`}`;
    return { plan: { ...NOTHING, before: { sql, params: [...f.joined.params, ...filter.params], tail: ` ORDER BY ${order} FOR UPDATE OF t` } }, given: [] };
  }
  if (where === '') {
    const found = named(records, (r, i) => [...keys, ...set.filter((c) => !f.skips(i, c) && sqlOf(r[c]) === undefined)]);
    return { plan: { ...NOTHING, after: { sql: plain + found.sql, params: found.params, tail: ` ORDER BY ${order}` } }, given: [] };
  }
  const select = pk.map((c) => {
    if (!set.includes(c)) return `t.${c}`;
    // What SQL makes is not known before the write, and bytes are no text of a key.
    const given = records.map((r) => r[c]).filter((v) => v !== undefined);
    const type = given.some((v) => sqlOf(v) !== undefined || v instanceof Uint8Array) ? undefined : f.uncast?.has(c) === true ? 'TEXT' : types[c];
    const value = writtenNumber(type, `CAST(v.${c} AS DECIMAL(65,0))`, `t.${c}`, given) ?? `v.${c}`;
    return f.skipped.includes(c) ? `IF(v._skip_${c}, t.${c}, ${value})` : value;
  });
  return { plan: { ...NOTHING, before: { sql: `SELECT DISTINCT ${select.map((v, i) => `${v} AS ${pk[i]}`).join(', ')} FROM ${f.joined.sql} WHERE ${filter.sql}`, params: [...f.joined.params, ...filter.params], tail: ` ORDER BY ${order} FOR UPDATE OF t` } }, given: [] };

  /** The rows that have in some columns the values of a record: the records of the same columns are one list. */
  function named(of: typeof records, columnsOf: (record: (typeof records)[number], i: number) => readonly string[]): Bound {
    const lists = new Map<string, { columns: readonly string[]; rows: unknown[][] }>();
    const parts: string[] = [];
    const params: unknown[] = [];
    of.forEach((r, i) => {
      const columns = columnsOf(r, i);
      const row = columns.map((c) => r[c]);
      if (row.some((v) => sqlOf(v) !== undefined)) {
        parts.push(`(${columns.map((c, at) => { const own = sqlOf(row[at]); append(params, own?.params ?? [row[at]]); return `t.${c} = ${own?.sql ?? '?'}`; }).join(' AND ')})`);
        return;
      }
      const list = lists.get(columns.join());
      if (list === undefined) lists.set(columns.join(), { columns, rows: [row] });
      else list.rows.push(row);
    });
    for (const { columns, rows } of lists.values()) {
      const found = among(columns.map((c) => `t.${c}`), columns.map((c) => types[c]), rows);
      parts.push(found.sql);
      append(params, found.params);
    }
    return { sql: parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`, params };
  }
}

/** `plan` with the WHERE of the write, where it is its to have. */
// @implements CRUD-4, CRUD-4-1
export function withWhere(keys: KeysOf, where: { readonly sql: string; readonly params: readonly unknown[] }): KeysOf {
  const { plan, shared } = keys;
  if (shared !== true || where.sql === '') return keys;
  return { ...keys, plan: { ...plan!, before: { ...plan!.before!, sql: `${plan!.before!.sql} WHERE ${where.sql}`, params: where.params } } };
}

/** The rows of an INSERT of `records`: what each record gave, beside what the connection answered. */
// @implements CRUD-4, CRUD-4-1
export function writtenRows(keys: KeysOf, records: readonly Record<string, unknown>[], answer: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const given = (r: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(keys.given.map((c) => [c, r[c]]));
  if (keys.plan === null) return records.map(given);
  if (keys.plan.after !== null) return [...answer];
  const id = keys.plan.idColumn;
  return answer.map((row) => ({ ...given(records[0]), ...(keys.idOrGiven === true && row[id] === 0n ? { [id]: records[0][id] } : row) }));
}

/**
 * `DELETE FROM t WHERE … RETURNING …` of the application's own SQL: its rows are read, and locked, before the write. The other
 * writes need the primary key of the table, which a text does not say: MySQL is sent their RETURNING, and refuses it.
 */
// @implements CRUD-4, CRUD-4-1
export function deleteReturning(sql: string, params: readonly unknown[]): { readonly sql: string; readonly keys: MysqlKeys } | undefined {
  const own = deleteParts(sql);
  return own === null ? undefined : { sql: own.write, keys: { ...NOTHING, before: { sql: own.read, params, tail: ' FOR UPDATE' }, counted: true } };
}

// @implements RAW-2-1, PERF-3
const deleteParts = textMemo((sql): { readonly write: string; readonly read: string } | null => {
  if (!/^\s*delete\b/i.test(sql)) return null;
  const [, write, table, where, columns] = /^\s*(delete\s+from\s+(\S+)([\s\S]*?\swhere\s[\s\S]*))\sreturning\s([\s\S]+)$/i.exec(sql) ?? [];
  return write === undefined ? null : { write, read: `SELECT ${columns} FROM ${table}${where}` };
});
