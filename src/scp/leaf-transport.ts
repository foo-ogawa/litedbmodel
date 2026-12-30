/**
 * litedbmodel v2 SCP — the op-INDEPENDENT leaf DECLARATION (the `@leaf static` SSoT).
 *
 * This module DECLARES the leaves on behavior-contracts' native TS authoring surface and NOTHING else: it
 * imports only `behavior-contracts`, holds no implementation, and is READ by `bc generate --from` (the bodies
 * are never executed — bc derives each leaf's catalog entry from the signature alone).
 *
 * Every authored / emitted litedbmodel model imports `Db` FROM HERE, so there is exactly one leaf catalog in
 * the repo: change a port here and every generated module in every language follows. The runtime side of the
 * same symbols lives in `./leaves` and in each language's runtime; it is deliberately a DIFFERENT module so a
 * `--from` typecheck of an authored model pulls in the declaration only, never the driver stack.
 *
 * ## The types
 *
 * A leaf whose result is rows, or is made of what it is given, has a type parameter: the call names the declared row type
 * (`Db.query<User>(…)`), and bc hands the leaf the function that makes a `User` of the cells of a row. A row has its type
 * from there on. A value a statement binds is `unknown`: the leaf takes it as the language has it.
 *
 * ## The three statement leaves
 *
 * A read runs on {@link Db.query}, a write on {@link Db.writeSQL} (it yields the number of rows written),
 * and a write that yields the rows it wrote on {@link Db.writeReturning}. The three take the same leading
 * ports, in this order:
 *
 *   - `sql`, `params` — the statement text and its bound values.
 *   - `call` — the operation the statement belongs to, as the per-kind middleware names it (`"User.find"`).
 *   - `lead` — the word that joins a condition the per-kind middleware adds: `" AND "` or `" WHERE "`.
 *   - `at` — the position in `sql` where its WHERE region ends, which is where such a condition goes.
 *   - `paramsAt` — how many of `params` the text before `at` binds.
 *
 * `call`, `lead`, `at` and `paramsAt` are constants the emitter writes at each call site. A relation read
 * belongs to no operation of its own and carries `""`, `""`, `0`, `0`.
 *
 * Everything else a statement carries rides in ONE optional control record, {@link _ExecOptions} (`opts`):
 * which database it runs on, the parts it may leave out, its row cap, and the columns whose type the database
 * reads differently. A plain statement omits `opts`; every other statement spells the whole record, so
 * absence is the `null` value of a NAMED field and never a stand-in value. bc typed-native lowers a non-null
 * struct into the `opt<named>` port via `optSome`, so the record is a native struct literal with no boxing.
 *
 * ## The statement the leaf runs
 *
 * The leaf builds the statement from `sql` and `opts.parts` ({@link _StatementPart}) by concatenation and never
 * scans the text: the statement is `sql`, then for each part — the part's `lead` followed by the `sql` of its
 * items that are not skipped, joined with the part's `join` (nothing when none is left) — and then the part's
 * `tail`. `lead`, `join` and `tail` are appended verbatim, spaces included. The params bind in the order of
 * that text: `params`, then for each part the `params` of its remaining items and then its `tailParams`. When a
 * part that is `needed` has no item left, the statement is not run: {@link Db.writeSQL} yields `0`, and the
 * two row leaves yield an empty list. This is CLAUDE.md §2's vocabulary — SQL text, params and a SKIP flag —
 * and it covers a WHERE, a SET list and an INSERT column list alike.
 */

import { leaf, type Float, type Int } from 'behavior-contracts';

/**
 * The body of every declaration below. A `@leaf` body is never lowered and never executed — bc derives the
 * catalog entry from the SIGNATURE alone — so calling a leaf on the TS plane is a wiring bug, and this throws
 * rather than returning a plausible empty result. Taking `args` keeps every declared parameter genuinely
 * referenced (they are the PORT NAMES; they may not be renamed or dropped).
 */
// @implements BC-1
function declarationStub(leafName: string, args: readonly unknown[]): never {
  void args;
  throw new Error(
    `litedbmodel Db.${leafName} is a leaf DECLARATION read by \`bc generate\` — it has no TS body. ` +
      `The executable transport is the leaves \`leafHandlers\` / \`leafHandlersAsync\` return, in ./leaves.`,
  );
}

// ── the CONCRETE control-port structs (the leaf-contract SSoT; read by `bc generate --from`) ─────────────────
//
// Their names start with `_`: the generated code of a language builds them, and an application never meets one.

/** Rust: what a row shares with those it was read with. It is the transport's own: no generated code reads what is in it. */
// @implements REL-8
export interface _RowGroup {
  readonly keys: string;
}

/** A row with the others of its batch, or a composite key of two values. */
export interface _Pair<A, B> {
  readonly a: A;
  readonly b: B;
}

/**
 * ONE item of a {@link _StatementPart}: its SQL text, its bound `params`, and a SKIP FLAG. `skipped` carries the
 * per-call SKIP decision as DATA, so every item of a part is the SAME struct — never a `cond`-to-null variant,
 * which the native-codegen emitters reject. A skipped item's text and params are left out, so a `null` among
 * its params is inert.
 */
// @implements GEN-15, COND-6
export interface _PartItem {
  readonly skipped: boolean;
  readonly sql: string;
  /** The item's bound params, in the order the item's `?`s appear. */
  readonly params: (unknown | null)[];
}

/**
 * A part of a statement whose items may be left out — a WHERE's optional conditions, a SET list, an INSERT
 * column list or its values. The leaf appends `lead` and the remaining items joined with `join` (nothing when
 * no item remains), and then `tail`, whose placeholders `tailParams` binds.
 */
// @implements GEN-15
export interface _StatementPart {
  /** Appended before the first remaining item, verbatim (`" WHERE "`, `" AND "`, `""`). */
  readonly lead: string;
  /** Appended between two remaining items, verbatim (`" AND "`, `", "`). */
  readonly join: string;
  readonly items: readonly _PartItem[];
  /** Appended after the part whether or not an item remains, verbatim; `""` when there is none. */
  readonly tail: string;
  /** The params `tail`'s own placeholders bind, after those of the remaining items. */
  readonly tailParams: (unknown | null)[];
  /** The statement is not run when this part has no item left (an update that leaves out every column). */
  readonly needed: boolean;
}

/**
 * The row cap a statement carries — the bc wire-construction twin of the runtime
 * {@link import('./limit-config').RelationGuard}: the leaf asserts the fetched row count against it and fails
 * with `LimitExceededError` when the rows overrun it. `relation` names the capped relation; `""` is the cap
 * of a `find` (`findHardLimit`). `model` is the name of the model whose cap it is, which
 * `LimitExceededError` reports, `null` when there is none. `limit` is bc's `Int` brand so the native struct
 * field is an integer.
 */
// @implements GEN-10, LIMIT-1
export interface _CapGuard {
  readonly limit: Int;
  readonly model: string | null;
  readonly relation: string;
}

/**
 * EVERYTHING a statement carries besides its text, its bound values and its middleware constants — the ONE
 * optional control argument of the three statement leaves. A plain statement OMITS it; every other statement
 * spells the WHOLE record, because bc types a port by the literal wired into it and rejects a partial one.
 */
// @implements GEN-15, GEN-10, GEN-6
export interface _ExecOptions {
  /**
   * The NAME of the connection (database) this statement runs on — the multi-DB routing key. `null` ⇒ the
   * DEFAULT connection. It is a property of the statement's MODEL, resolved at emit time from
   * {@link import('./decorator-adapter').connectionOf}; an unregistered name fails the statement.
   */
  readonly db: string | null;
  /** The parts of the statement that may be left out ({@link _StatementPart}), in text order; `null` when none. */
  readonly parts: readonly _StatementPart[] | null;
  /** The row cap ({@link _CapGuard}); `null` when the statement has none. */
  readonly guard: _CapGuard | null;
  /** The columns whose declared type the database does not have ({@link _CastColumns}); `null` when none. */
  readonly cast: _CastColumns | null;
}

/**
 * The result columns a statement's rows declare as a type their database has no value of: MySQL and SQLite store a
 * BOOLEAN as `0` / `1`, SQLite a DECIMAL as an integer or a float. The transport reads them as the declared type.
 */
// @implements COL-2, COL-8
export interface _CastColumns {
  /** `0` ⇒ `false`, `1` ⇒ `true`. Any other value stays, for the declared type to refuse. */
  readonly bool?: string[] | null;
  /** A number ⇒ its shortest decimal text, without an exponent. */
  readonly text?: string[] | null;
  /** The columns of no type the library casts (`@column.passthrough()`): bytes ⇒ base64, any other value ⇒ its text. TypeScript takes the value of the driver, an integer of SQLite as `find` gives it. */
  readonly passthrough?: string[] | null;
}

/** A read of primary keys on MySQL: `sql`, the last part of the write ({@link _StatementPart}) when it has parts, then `tail`. */
// @implements CRUD-4-1
export interface _KeyRead {
  readonly sql: string;
  readonly params: (unknown | null)[];
  readonly tail: string;
}

/**
 * What a write on MySQL, which has no RETURNING, yields the primary keys of its rows by.
 *
 *  - `before`: read, and the rows locked, first. The rows are the answer; when there is none, the write is not run.
 *  - `after`: read after the write. The rows are the answer.
 *  - neither: the answer is one row, `{ <idColumn>: <insert id> }`, or one of no column when `idColumn` is `""`.
 */
// @implements CRUD-4-1
export interface _WrittenKeys {
  /** The column the insert id is the value of, `""` when none is. */
  readonly idColumn: string;
  readonly before: _KeyRead | null;
  readonly after: _KeyRead | null;
  /** Run before the write, `""` when there is none. With it, `after` binds the insert id alone, and its `params` are empty. */
  readonly anchorSql: string;
  /** Fail unless the write wrote as many rows as were read. */
  readonly counted: boolean;
  /** A duplicate key (error 1062) is a row that was left out: the answer is empty. */
  readonly skipsDuplicate: boolean;
  /** Of a list, read once a duplicate failed the write: the text of a statement over the list, the first param of the write, or NULL. The rows of that one are its records, in order, that have the key of a row (`found`) or of another record, by any unique index; `keys` names the keys a record has in common with others. The write and `after` have three more params: the first and the last record they are of, and a JSON list of the numbers they leave out. */
  readonly duplicates: _KeyRead | null;
}

/**
 * The options of a {@link Db.transaction}: the fields of the public `TransactionOptions` a generated module may
 * set. A field left out (or `null`) takes the default of `DBModel.transaction`: `retryOnError` `true`,
 * `retryLimit` `3` (the first try counts), `retryDuration` `200` (ms; attempt k waits `retryDuration · 2^(k-1)`),
 * `rollbackOnly` `false`.
 */
// @implements GEN-3, TX-10
export interface _TransactionOptions {
  readonly retryOnError?: boolean | null;
  readonly retryLimit?: Int | null;
  readonly retryDuration?: Int | null;
  readonly rollbackOnly?: boolean | null;
}

/**
 * The OP-AGNOSTIC leaves. The bodies are declaration stubs — `bc generate --from` reads this source and derives
 * the catalog from the signatures; the executable side is the handler map in `./leaves` (TS) and the
 * per-language runtime transports.
 */
// @implements BC-1
export class Db {
  /**
   * A READ: builds the statement from `sql` and `opts.parts`, binds the params, runs it through the central
   * execute seam, and yields its rows. With `opts.guard`, it fails when the rows overrun the cap.
   */
  // @implements GEN-15, GEN-10
  @leaf static query<T>(sql: string, params: (unknown | null)[], call: string, lead: string, at: Int, paramsAt: Int, opts?: _ExecOptions | null): T[] { return declarationStub('query', [sql, params, call, lead, at, paramsAt, opts]); }

  /** A WRITE (INSERT / UPDATE / DELETE): builds and runs the statement through the write seam, and yields the number of rows written. */
  // @implements GEN-15, TX-9
  @leaf static writeSQL(sql: string, params: (unknown | null)[], call: string, lead: string, at: Int, paramsAt: Int, opts?: _ExecOptions | null): Int { return declarationStub('writeSQL', [sql, params, call, lead, at, paramsAt, opts]); }

  /** Fails where a write does, outside a transaction: said once before a write that may have nothing to send. `call` is the method. */
  // @implements GEN-4, TX-9
  @leaf static writable(call: string, db?: string | null): Int { return declarationStub('writable', [call, db]); }

  /** Runs `sql`, which takes the lock a read of SQLite asks for, inside a transaction. Outside one, where the lock would end with it, nothing runs. */
  // @implements GEN-4, CRUD-9
  @leaf static takeLock(sql: string, db?: string | null): Int { return declarationStub('takeLock', [sql, db]); }

  /** A WRITE that yields the rows it wrote: those of its RETURNING (`keys` is `null`), or what `keys` says ({@link _WrittenKeys}). */
  // @implements GEN-15, GEN-5, CRUD-4-1
  @leaf static writeReturning<T>(sql: string, params: (unknown | null)[], keys: _WrittenKeys | null, call: string, lead: string, at: Int, paramsAt: Int, opts?: _ExecOptions | null): T[] { return declarationStub('writeReturning', [sql, params, keys, call, lead, at, paramsAt, opts]); }

  /**
   * `DBModel.execute`: runs a raw statement through the execute middleware on the connection named `db` (`null` ⇒ the
   * default) — a certainly read-only statement on the reader, any other on the writer, and inside a transaction on its
   * connection; outside one it may still write. Yields the number of its rows (a read) or of the rows it wrote, and
   * drops the rows.
   */
  // @implements RAW-2, TX-9-1, SQL-3
  @leaf static runSQL(sql: string, params: (unknown | null)[], db?: string | null): Int { return declarationStub('runSQL', [sql, params, db]); }

  /**
   * `DBModel.transaction`: runs `body` in one transaction on the connection named `db` (`null` ⇒ the default) and
   * yields its result. COMMIT when `body` succeeds (ROLLBACK with `options.rollbackOnly`), ROLLBACK when it fails;
   * after a deadlock, a serialization failure or a lost connection `body` runs again, as `options` allow, with
   * its arguments computed again. Inside a transaction it joins the transaction. A failure of `body` is
   * yielded as it is.
   */
  // @implements GEN-3, TX-10, TX-10-2
  @leaf static transaction<T>(body: () => T, db?: string | null, options?: _TransactionOptions | null): T { return declarationStub('transaction', [body, db, options]); }

  /**
   * `DBModel.withWriter`: runs `body` with its reads on the writer (read-your-writes) and yields its result; a
   * write inside it fails. The writer scope covers every database the body reads, `db` among them.
   */
  // @implements GEN-3, RW-3
  @leaf static withWriter<T>(body: () => T, db?: string | null): T { return declarationStub('withWriter', [body, db]); }

  /** {@link Db.transaction} for a `body` that yields a `Promise` (TypeScript). */
  // @implements GEN-3, TX-10, TX-10-2
  @leaf static transactionAsync<T>(body: () => Promise<T>, db?: string | null, options?: _TransactionOptions | null): Promise<T> { return declarationStub('transactionAsync', [body, db, options]); }

  /** {@link Db.withWriter} for a `body` that yields a `Promise` (TypeScript). */
  // @implements GEN-3, RW-3
  @leaf static withWriterAsync<T>(body: () => Promise<T>, db?: string | null): Promise<T> { return declarationStub('withWriterAsync', [body, db]); }

  /** The keys of a relation, each once, without `null`, in the order they appear. A composite key is a {@link _Pair}. */
  @leaf static distinct<K>(keys: (K | null)[]): K[] { return declarationStub('distinct', [keys]); }

  /**
   * The keys of `keys` to ask the database about, which of its keys are equal to them: all, when one of `childKeys` is written
   * as none of them is; else, with `always`, those without a child; else none.
   */
  // @implements REL-1
  @leaf static keysToMatch<K>(keys: K[], childKeys: (K | null)[], always: boolean): K[] { return declarationStub('keysToMatch', [keys, childKeys, always]); }

  /**
   * The `children` in their order, each with its key before it, and once more with every other key of `asked` the database
   * takes for equal to that: `equal` has the number of the key in `asked`, from 1, and the key of a child.
   */
  // @implements REL-1
  @leaf static withEqualKeys<K, C>(children: C[], childKeys: (K | null)[], asked: K[], equal: _Pair<Int, K>[]): _Pair<K, C>[] { return declarationStub('withEqualKeys', [children, childKeys, asked, equal]); }

  /** Composite keys as a statement takes them: the JSON list of their tuples. A key of more than two values is a {@link _Pair} whose `b` is one. */
  @leaf static tuples<A, B>(keys: _Pair<A, B>[]): string { return declarationStub('tuples', [keys]); }

  /** The first value of each composite key: the array of a column, as PostgreSQL takes them. */
  @leaf static firsts<A, B>(keys: _Pair<A, B>[]): A[] { return declarationStub('firsts', [keys]); }

  /** The second value of each composite key, which is a {@link _Pair} of a key of more than two values. */
  @leaf static seconds<A, B>(keys: _Pair<A, B>[]): B[] { return declarationStub('seconds', [keys]); }

  /**
   * TypeScript, Python and PHP: gives each parent the children of its key, as its relation `relation` (`hasMany:posts`):
   * the list of them, or with `single` the first, or none. `keys` and `childKeys` are the key of each parent and child.
   */
  @leaf static attach<P, C, K>(parents: P[], keys: (K | null)[], children: C[], childKeys: (K | null)[], relation: string, single: boolean): P[] { return declarationStub('attach', [parents, keys, children, childKeys, relation, single]); }

  /** TypeScript, Python and PHP: gives `parent` its children, as {@link Db.attach} gives each parent its own: a list, or one, or none. */
  @leaf static attachOne<P, C>(parent: P, children: C, relation: string): P { return declarationStub('attachOne', [parent, children, relation]); }

  /**
   * {@link Db.query} of rows that read their relations when they are used: the rows of one read share what is read of a
   * relation, and it is read for all of them. The keys are taken from the rows when a relation is first used.
   */
  // @implements REL-8
  @leaf static queryRows<T>(sql: string, params: (unknown | null)[], call: string, lead: string, at: Int, paramsAt: Int, opts?: _ExecOptions | null): T[] { return declarationStub('queryRows', [sql, params, call, lead, at, paramsAt, opts]); }

  /** Rust: what a row that was read with no other shares. */
  // @implements REL-8
  @leaf static rowGroup(): _RowGroup { return declarationStub('rowGroup', []); }

  /** Rust: `rows`, those of one read, as {@link Db.queryRows} gives them. */
  // @implements REL-8
  @leaf static joined<T>(rows: T[], keys: string): T[] { return declarationStub('joined', [rows, keys]); }

  /** `parents`, the rows of one read, with the relation `relation` read already: `children` are its rows, and `childKeys` the key each is of. */
  // @implements REL-8
  @leaf static loadedMany<P, C, K>(parents: P[], relation: string, children: C[], childKeys: (K | null)[]): P[] { return declarationStub('loadedMany', [parents, relation, children, childKeys]); }

  /** {@link Db.loadedMany} of the one row `parent`, whose are all the `children`. */
  // @implements REL-8
  @leaf static loadedOne<P, C>(parent: P, relation: string, children: C[]): P { return declarationStub('loadedOne', [parent, relation, children]); }

  /** Go, Python and PHP: {@link Db.loadedMany}, whose `keys` are those the children were read for: the rows may change after. */
  // @implements REL-8
  @leaf static loadedManyKeyed<P, C, K>(parents: P[], relation: string, children: C[], childKeys: (K | null)[], keys: K[]): P[] { return declarationStub('loadedManyKeyed', [parents, relation, children, childKeys, keys]); }

  /** Go, Python and PHP: {@link Db.loadedOne}, with the key the children were read for. */
  // @implements REL-8
  @leaf static loadedOneKeyed<P, C, K>(parent: P, relation: string, children: C[], key: K | null): P { return declarationStub('loadedOneKeyed', [parent, relation, children, key]); }

  /** The rows of the relation `relation`, read already, that `row` has. `key` is the key of the row. */
  // @implements REL-8
  @leaf static held<P, C, K>(row: P, relation: string, key: K | null): C[] { return declarationStub('held', [row, relation, key]); }

  /** {@link Db.held}, of what the row shares (Rust): `none` when it has none. */
  // @implements REL-8
  @leaf static heldIn<C, K>(group: _RowGroup, relation: string, key: K | null, none: C[]): C[] { return declarationStub('heldIn', [group, relation, key, none]); }

  /** The first row, or `null` when there is none. */
  @leaf static first<T>(rows: T[]): T | null { return declarationStub('first', [rows]); }

  /** The first row; fails when there is none. */
  @leaf static one<T>(rows: T[]): T { return declarationStub('one', [rows]); }

  /** TypeScript: `value`, which the model declares to hold no `null`: fails when it does. `name` is its column (`User.id`). */
  @leaf static present<T>(value: T | null, name: string): T { return declarationStub('present', [value, name]); }

  /** The rows of every list, one list after another. */
  @leaf static concat<T>(lists: T[][]): T[] { return declarationStub('concat', [lists]); }

  /**
   * `rows` in runs of `size` (`0` ⇒ one run), each split by `by`, a number for each row, in the order they first appear: the
   * first row of each, and its rows, which keep their order. A negative number splits with its neighbours only.
   */
  // @implements CRUD-8, COND-6
  @leaf static batches<T>(rows: T[], by: Int[], size: Int): _Pair<T, T[]>[] { return declarationStub('batches', [rows, by, size]); }

  /** The current time in UTC, as ISO 8601 text with milliseconds and `Z` (`2026-01-02T03:04:05.678Z`). */
  // @implements GEN-4-1
  @leaf static now(): string { return declarationStub('now', []); }

  /**
   * `time` (ISO 8601 text) as text of the form `form`: `"localDate"` ⇒ `YYYY-MM-DD` in the local time zone,
   * `"utcDate"` ⇒ `YYYY-MM-DD` in UTC, `"localTime"` ⇒ `YYYY-MM-DD HH:MM:SS.mmm` in the local time zone.
   */
  // @implements GEN-4-1, COL-7
  @leaf static dateText(time: string, form: string): string { return declarationStub('dateText', [time, form]); }

  /** `text` for a LIKE pattern: `\` is put before each `%`, `_` and `\`, then `%` before it when `front` and after it when `back`. */
  // @implements COND-4
  @leaf static likeText(text: string, front: boolean, back: boolean): string { return declarationStub('likeText', [text, front, back]); }

  /** The bytes of the `base64` text, in hex: how SQLite, which decodes no base64, takes them, and a list of records on MySQL. Another text fails. */
  // @implements GEN-12-5
  @leaf static hexText(base64: string): string { return declarationStub('hexText', [base64]); }

  /** `text`, given for a DECIMAL column, as it is. One that writes no number fails: MySQL and SQLite would take it for another value. */
  // @implements COL-4, GEN-11
  @leaf static numeral(text: string): string { return declarationStub('numeral', [text]); }

  /** The `text` of a DECIMAL or a time in a key, as the database compares it: without the zeros its column writes at the end of the fraction. */
  // @implements REL-1
  @leaf static fractionKey(text: string): string { return declarationStub('fractionKey', [text]); }

  /** `value` as JavaScript writes it (`7`, `0.1`, `1e+21`, `1e-7`): how PostgreSQL is sent a number to compare with a text. */
  // @implements COND-12, GEN-4
  @leaf static numberText(value: Float): string { return declarationStub('numberText', [value]); }

  /** `count`, the value of a `LIMIT` or an `OFFSET` (`clause`): a negative one fails, before its statement is sent. */
  // @implements COND-3
  @leaf static pageCount(clause: string, count: Int): Int { return declarationStub('pageCount', [clause, count]); }

  /**
   * `value` as the text of a JSON document, without the fields `omit` names that are `null`: paths, joined with `,`
   * (`zip,geo.alt`), of what the caller may not give.
   */
  // @implements GEN-12-3, GEN-12-4
  @leaf static jsonText(value: unknown, omit: string): string { return declarationStub('jsonText', [value, omit]); }
}
