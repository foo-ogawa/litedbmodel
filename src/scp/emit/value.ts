/**
 * litedbmodel v2 SCP — the values and types `lowerBehaviors` works with while it reads a `@behavior` method.
 *
 * A method's argument has no value when the code is generated, so {@link Dyn} stands in for it. It is a {@link DBToken}:
 * every condition the library builds takes one, writes its `?` and leaves it in `params` at the slot that `?` occupies.
 */

import type { ValueKind } from '../../value-types';
import { DBToken, listOf, replacePlaceholders, type SqlCastFormatter } from '../../DBValues';
import type { PortableType } from '../coltype';
import type { DialectName } from '../dialect';
import { pgAnyOf } from '../../drivers/pg-array-param';
import { LIST_START } from '../makesql/value-lists';
import { ABSENT, bytesListPredicate, COLUMN_LAST, inListPredicate, isDecimal, type Given } from '../makesql/json-array';
import { Unsupported } from '../unsupported';

/** The type of an expression. A row type carries the name of its interface. */
// @implements GEN-1
export type PType =
  | 'int' | 'float' | 'bool' | 'string' | 'null'
  /** A `Date`, as its ISO text: each column takes it in its own form ({@link Dyn.bindTo}). */
  | 'time'
  /** A `Uint8Array`: base64 in the other languages, as a column of bytes is read. */
  | 'bytes'
  | { readonly opt: PType }
  | { readonly arr: PType }
  | RowType;

/** A relation a method has read for its rows. */
// @implements REL-8
export interface HeldRelation {
  readonly of: RowType;
  readonly many: boolean;
  /** The key of a row, and its type. */
  readonly key: (row: string) => string;
  readonly keyType: string;
}

// @implements GEN-7
export interface RowType {
  readonly obj: Readonly<Record<string, PType>>;
  readonly name: string;
  /** The class of the model it is a row of. */
  readonly model?: string;
  /** It is the `{ key, values }` of a write to this model. */
  readonly keys?: string;
  /** The relations a method has read for it, by name: the row has them beside its fields. */
  readonly held?: Readonly<Record<string, HeldRelation>>;
  /** A list of it is what a write in a transaction gave: the primary keys of this model. */
  readonly keyOf?: unknown;
  /** The fields an argument may not have, and that are never `null`: the other languages have such a field as null. */
  readonly omits?: readonly string[];
  /** The fields an argument may not have, or have as `null`: only TypeScript has the two apart. */
  readonly gaps?: readonly string[];
}

/**
 * The fields a document of type `t` is written without where they are `null`, at any depth, each by its path (`geo.alt`). A
 * list is seen through. With `apart`, {@link ABSENT} is one of them.
 */
// @implements GEN-12-3, GEN-12-4
export function omitted(t: PType, apart: boolean): string[] {
  const of = nonNull(t);
  if (typeof of !== 'object' || 'opt' in of) return [];
  if ('arr' in of) return omitted(of.arr, apart);
  const inner = Object.entries(of.obj).flatMap(([name, type]) => {
    const paths = [...(of.omits?.includes(name) === true ? [name] : []), ...omitted(type, apart).map((p) => `${name}.${p}`)];
    if ((paths.length > 0 || of.gaps?.includes(name) === true) && /[.,]/.test(name)) throw new Unsupported(`'${name}' has a '.' or a ',' in its name, and it, or a field in it, may be left out: declare it as a value or null`);
    return paths;
  });
  return apart && of.gaps !== undefined ? [...inner, ABSENT] : inner;
}

/** `t` without `null`. */
// @implements GEN-1
export function nonNull(t: PType): PType {
  return typeof t === 'object' && 'opt' in t ? t.opt : t;
}

/** `t`, or `null`. */
// @implements GEN-1
export function orNull(t: PType): PType {
  return t === 'null' || (typeof t === 'object' && 'opt' in t) ? t : { opt: t };
}

/** The element type of a list, or `undefined`. */
// @implements GEN-1
export function elementOf(t: PType): PType | undefined {
  const of = nonNull(t);
  return typeof of === 'object' && 'arr' in of ? of.arr : undefined;
}

/** A column's (or a derived row's) type as a {@link PType}; an embedded object takes `name`. */
// @implements TYPE-1
export function fromPortable(t: PortableType, name: string): PType {
  if (typeof t === 'string') return t as PType;
  if ('opt' in t) return { opt: fromPortable(t.opt as PortableType, name) };
  if ('arr' in t) return { arr: fromPortable(t.arr as PortableType, name) };
  if ('obj' in t) return { obj: Object.fromEntries(Object.entries(t.obj as Record<string, PortableType>).map(([k, v]) => [k, fromPortable(v, `${name}_${k}`)])), name };
  throw new Unsupported(`the type ${JSON.stringify(t)} has no form in the generated code`);
}

/** An expression of the generated code. */
// @implements GEN-1
export interface Expr {
  readonly text: string;
  readonly type: PType;
  /** It reads a column of a row: `null` there is the database's, never an argument left out. */
  readonly column?: true;
  /** A column read through `?.` of a row that may be missing: `undefined` in TypeScript then, `null` in the other languages. */
  readonly chained?: true;
  /** It is a text that is known to write a number. */
  readonly numeral?: true;
  /** It is the text of a JSON document. */
  readonly json?: true;
  /** It reads a column of no type the library casts (`@column.passthrough()`): in the other languages, a text made to be read. */
  readonly uncast?: true;
  /** The row it is a column of, as the driver gave it, and the column. */
  readonly of?: { readonly row: Expr; readonly key: string };
  /** The rows are one at most: that row, or `null`, with its relations. */
  readonly row?: Expr;
  /** It is the row of a relation of one row, or `null`: a call, and `bc` reads a field of a name alone. */
  readonly called?: true;
}

// @implements GEN-1
export function expr(text: string, type: PType): Expr {
  return { text, type };
}

/** The SQL type of the elements of a list that is compared with no column of the model, as DBModel infers it from them. */
// @implements SQL-2
const VALUE_TYPES: Readonly<Record<Exclude<Extract<PType, string>, 'null' | 'bytes'>, string>> = { string: 'text', int: 'bigint', float: 'numeric', bool: 'boolean', time: 'timestamp' };

/** Is `t` a number or a boolean, which a column of texts is compared with as its text? */
// @implements COND-12, GEN-4
export const isNumeric = (t: PType): boolean => ['int', 'float', 'bool'].includes(nonNull(t) as string);

/** What the values of the type `t` are to a column of a list. */
// @implements COND-12, SQL-2
export const givenAs = (t: PType): Given | undefined => (isNumeric(t) ? 'number' : nonNull(t) === 'string' ? 'text' : undefined);

/** The text of `text`, a number or a boolean that may be null by its `type`. */
// @implements COND-12, GEN-4
function textIn(text: string, type: PType): string {
  const written = nonNull(type) === 'float' ? `Db.numberText(${text})` : `Db.jsonText(${text}, "")`;
  return type === nonNull(type) ? written : `(${text} === null ? null : ${written})`;
}

/** What a value of each type is to a column ({@link import('../../value-types').VALUE_TYPES}). */
// @implements COL-4, GEN-4
const KINDS: Readonly<Record<Exclude<Extract<PType, string>, 'null'>, ValueKind>> = { string: 'text', int: 'integer', float: 'number', bool: 'boolean', time: 'time', bytes: 'bytes' };

/** An {@link Expr} where the library takes a value. */
// @implements GEN-4
export class Dyn extends DBToken {
  /** The declared SQL type of the column it is compared with, or written to. */
  private sqlType: string | undefined;
  /** What it may be besides its value: `null`, or an argument left out. */
  absent: { readonly null: boolean; readonly undefined: boolean } = { null: false, undefined: false };

  // @implements GEN-1
  constructor(private given: Expr, private readonly dialect: DialectName) {
    super(null);
    this.asGiven = given;
  }

  /** In a condition: `null` is IS NULL, and an argument left out is no row. The other languages have one of the two. */
  // @implements GEN-4
  get mayBeNull(): boolean {
    if (this.absent.null && this.absent.undefined) throw new Unsupported(`'${this.given.text}' may be null (IS NULL) and undefined (no row), and the other languages have one of the two; say which with '?? null', or leave the condition out with '?? SKIP'`);
    return this.absent.null;
  }

  // @implements GEN-1
  get expr(): Expr {
    return this.given;
  }

  /** It has no value here: what would write one into a statement fails. */
  // @implements GEN-19
  toJSON(): never {
    throw new Unsupported(`'${this.given.text}' has no form in the generated code where it is written; write it as a value of its own`);
  }

  // @implements GEN-19
  override toString(): never {
    return this.toJSON();
  }

  // @implements COL-4, GEN-4
  override argument(): { readonly kind: ValueKind | undefined; readonly list: boolean } | undefined {
    if (this.cast !== undefined) return undefined; // the caller converts it
    const element = elementOf(this.asGiven.type);
    const type = nonNull(element ?? this.asGiven.type);
    if (type === 'null') return undefined;
    return { kind: typeof type === 'string' ? KINDS[type] : 'obj' in type ? 'object' : 'list', list: element !== undefined };
  }

  /** The same argument, for another column. */
  // @implements GEN-1
  again(): Dyn {
    const other = new Dyn(this.given, this.dialect);
    other.absent = this.absent;
    return other;
  }

  /** This value as the text of a JSON document. {@link omitted} says what `apart` is. */
  // @implements GEN-12-3, GEN-12-4
  asJson(apart: boolean): Dyn {
    if (this.given.json === true) return this;
    const { text, type } = this.given;
    const own = nonNull(type);
    if (own === 'null') return this;
    const written = `Db.jsonText(${text}, ${JSON.stringify(omitted(own, apart).join(','))})`;
    const other = new Dyn({ ...expr(own === type ? written : `(${text} === null ? null : ${written})`, own === type ? 'string' : orNull('string')), json: true }, this.dialect);
    other.absent = this.absent;
    return other;
  }

  /** It is bound to a column of `sqlType`. */
  // @implements GEN-11, GEN-4-1
  bindTo(sqlType: string): this {
    this.sqlType = sqlType;
    this.given = this.timed(this.given, sqlType);
    return this;
  }

  /** It is bound to a column of `sqlType`, where that is known, unless it is bound to one. */
  // @implements SQL-2, COND-14
  private boundFirst(sqlType: string | undefined): void {
    if (this.sqlType === undefined && sqlType !== undefined) this.bindTo(sqlType);
  }

  /** Is it bytes? Its text is base64, which the statement decodes. */
  // @implements GEN-12-5
  get isBytes(): boolean {
    return nonNull(this.given.type) === 'bytes';
  }

  private inHex = false;

  /** The bytes as a list of records has them: in hex, but for PostgreSQL. */
  // @implements GEN-12-5
  inRecord(): Expr {
    const { text, type } = this.given;
    if (!this.isBytes || this.inHex || this.dialect === 'postgres') return this.given;
    return { ...this.given, text: type === 'bytes' ? `Db.hexText(${text})` : `(${text} === null ? null : Db.hexText(${text}))` };
  }

  private isText = false;

  /** A number or a boolean is compared with a text: on MySQL as the text it is stored as there, on PostgreSQL as its own. */
  // @implements COND-12, GEN-4
  override asText(): this {
    const isNumber = isNumeric;
    const { text, type } = this.given;
    if (this.dialect === 'mysql') this.isText = isNumber(type);
    else if (isNumber(type)) this.given = expr(textIn(text, type), type === nonNull(type) ? 'string' : orNull('string'));
    else if (this.isList && isNumber(elementOf(type)!)) {
      const element = elementOf(type)!;
      const list: PType = { arr: element === nonNull(element) ? 'string' : orNull('string') };
      const texts = `${text}.map((x) => ${textIn('x', element)})`;
      this.given = expr(type === nonNull(type) ? texts : `(${text} === null ? null : ${texts})`, type === nonNull(type) ? list : orNull(list));
    }
    return this;
  }

  /** What stands for the value in the statement. A text that is no base64 fails: `FROM_BASE64` of MySQL gives NULL for one. */
  // @implements GEN-12-5
  private get placeholder(): string {
    // Not `CAST(? AS CHAR)`: the collation of that is one of its own, which may not be mixed with the one of the column
    if (!this.isBytes) return this.isText ? 'CONCAT(?)' : '?';
    if (this.dialect === 'postgres') return "decode(?, 'base64')";
    this.given = this.inRecord();
    this.inHex = true;
    return 'unhex(?)';
  }

  /** `e`, a time or a text of a number, or a list of them, as a column of `sqlType` takes it. */
  // @implements GEN-4-1
  private timed(e: Expr, sqlType: string): Expr {
    const { type } = e;
    if (e.numeral === true) return e;
    if (type === 'time') return { ...e, text: timeText(e.text, sqlType, this.dialect), type: 'string' };
    // PostgreSQL refuses such a text itself, and a column read has a number
    if (type === 'string' && isDecimal(sqlType) && this.dialect !== 'postgres' && e.column === undefined) return { ...e, text: `Db.numeral(${e.text})`, numeral: true };
    if (typeof type !== 'object' || 'obj' in type) return e;
    const [name, inner] = 'arr' in type ? ['x', type.arr] : [e.text, type.opt];
    const x = this.timed(expr(name, inner), sqlType);
    if (x.type === inner && x.text === name) return e;
    const numeral = x.numeral === undefined ? {} : { numeral: x.numeral };
    if ('arr' in type) return { ...e, ...numeral, text: x.text === name ? e.text : `${e.text}.map((x) => ${x.text})`, type: { arr: x.type } };
    return { ...e, ...numeral, text: x.text === name ? e.text : `(${e.text} === null ? null : ${x.text})`, type: { opt: x.type } };
  }

  /** It as it was given, before the column gave it its form. */
  private readonly asGiven: Expr;

  /** The type `dbCastIn` gives the elements of a list. */
  private cast: string | undefined;

  // @implements COND-8
  castTo(sqlType: string): this {
    this.cast = sqlType;
    return this;
  }

  /** The list is a param of its IN form ({@link among}), so no value of the statement. @internal */
  inForm = false;

  /** Is it a list? */
  // @implements SQL-2
  get isList(): boolean {
    return elementOf(nonNull(this.given.type)) !== undefined;
  }

  /** `ref`, of `sqlType` where that is known, is in this list, as {@link import('../makesql/json-array').listFormatter} writes it. */
  // @implements COND-8
  private member(ref: string, not: boolean | undefined, sqlType: string | undefined): string {
    const given = elementOf(this.given.type)!;
    const element = nonNull(given);
    if (element === 'bytes') return this.bytesMember(ref, not);
    return this.cast !== undefined && this.dialect === 'postgres' ? pgAnyOf(ref, `${this.cast}[]`, not) : inListPredicate(this.dialect, ref, sqlType ?? this.cast ?? (typeof element === 'string' && element !== 'null' ? VALUE_TYPES[element] : undefined), not, givenAs(element), given !== element);
  }

  /** A list of bytes is base64: PostgreSQL decodes it in the statement, MySQL and SQLite take it in hex. */
  // @implements GEN-12-5
  private bytesMember(ref: string, not?: boolean): string {
    if (this.cast !== undefined && this.cast !== 'bytea') throw new Unsupported(`'${this.given.text}' is a list of bytes, which is not of the type '${this.cast}'`);
    if (this.dialect !== 'postgres' && !this.inHex) {
      const { text, type } = this.given;
      const opt = typeof type === 'object' && 'opt' in type;
      const element = elementOf(type)!;
      const hex = typeof element === 'object' && 'opt' in element ? '(x === null ? null : Db.hexText(x))' : 'Db.hexText(x)';
      const list = opt ? `(${text} === null ? null : ${text}.map((x) => ${hex}))` : `${text}.map((x) => ${hex})`;
      this.given = { ...this.given, text: list };
      this.inHex = true;
    }
    return bytesListPredicate(this.dialect, ref, not);
  }

  /** `operand`, of `sqlType` where that is known, is in this list, or is not; where it is empty, what follows one: the list is a param of it, and `more` those after it. */
  // @implements SQL-2
  among(not: boolean, operand: string, sqlType: string | undefined): { sql: string; more: Dyn[] } {
    this.boundFirst(sqlType);
    this.inForm = true;
    // A named column is not always the one the value was bound to: the text may name more.
    const sql = this.member(operand, not, operand === '' ? this.sqlType : sqlType);
    const more = [...this.repeated(sql), ...(not ? [this.notEmpty()] : [])];
    return { sql: not ? `${sql} AND ?` : sql, more };
  }

  /** This list for each place of it in `sql` after the first. */
  // @implements SQL-2
  private repeated(sql: string): Dyn[] {
    return Array.from({ length: sql.split(LIST_START).length - 2 }, () => this);
  }

  /** `NOT IN` an empty list holds for no row, as DBModel writes it (`NOT IN (NULL)`). A list left out is null, and so is its condition. */
  // @implements SQL-2
  private notEmpty(): Dyn {
    const { text, type } = this.asGiven;
    const some = `${text}.length > 0`;
    return new Dyn(expr(nonNull(type) === type ? some : `(${text} === null ? false : ${some})`, 'bool'), this.dialect);
  }

  // @implements SQL-2, GEN-4
  override compile(params: unknown[], key?: string, formatter?: SqlCastFormatter): string {
    params.push(this);
    if (key === undefined) return this.placeholder;
    if (elementOf(this.given.type) !== undefined) {
      // A list of a length known only at the call is ONE param, in the dialect's own membership form.
      const written = listOf(key);
      if (written === undefined && key.includes('?')) {
        const [, head, not, rest] = /^([^?]*?)\s+(NOT\s+)?IN\s*\(\s*\?\s*\)([^?]*)$/i.exec(key) ?? [];
        if (head === undefined) throw new Unsupported(`'${key}' takes the list '${this.given.text}' as one value: write it as '… IN (?)'`);
        const [, before = head, operand = ''] = COLUMN_LAST.exec(head) ?? [];
        const { sql, more } = this.among(not !== undefined, operand, operand === '' ? undefined : formatter?.declared?.(operand));
        params.push(...more);
        return before + sql + rest;
      }
      const notEmpty = written?.not === true ? this.notEmpty() : undefined;
      const ref = written?.ref ?? key;
      // The conditions before the column in one text are no part of it, and may be of other columns: the value was bound to none of these.
      const [, ahead = '', named = ref] = COLUMN_LAST.exec(ref) ?? [];
      const declared = formatter?.declared?.(named);
      this.boundFirst(declared);
      const member = this.member(ref, written?.not, ahead === '' ? this.sqlType : declared);
      params.push(...this.repeated(member));
      if (notEmpty === undefined) return member;
      params.push(notEmpty);
      return `(${member} AND ?)`;
    }
    const value = this.placeholder;
    if (key.includes('?')) return replacePlaceholders(key, () => value);
    if (!this.mayBeNull) return `${key} = ${value}`;
    // DBModel writes IS NULL for a null, and here one text is for both.
    params.push(new Dyn(expr(`${this.given.text} === null`, 'bool'), this.dialect));
    return `(${key} = ${value} OR (? AND ${key} IS NULL))`;
  }
}

/** A time as DBModel hands it to the driver: a date is the local one; of a time, PostgreSQL and SQLite take the instant, MySQL the local wall clock. */
// @implements GEN-4-1
export function timeText(iso: string, sqlType: string, dialect: DialectName): string {
  if (/^date\b/i.test(sqlType)) return `Db.dateText(${iso}, "localDate")`;
  return dialect === 'mysql' ? `Db.dateText(${iso}, "localTime")` : iso;
}

/** A value or a condition that is left out (`SKIP`) when `skipped` holds at the call. */
// @implements GEN-4, GEN-15
export class Optional {
  /** @param either One of the two forms of one condition, of which every call has one. */
  // @implements GEN-4, GEN-15
  constructor(readonly skipped: string, readonly value: unknown, readonly either = false) {}
}
