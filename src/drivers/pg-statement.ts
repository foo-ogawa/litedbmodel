/**
 * How every PostgreSQL statement reaches `pg`: a text that repeats runs as a prepared statement, which the server parses
 * once per connection.
 */

import { isReadOnlyStatement } from '../scp/raw';
import { noteBits } from '../scp/coltype';

// @implements PERF-1-1
interface PgStatement {
  /** Runs without a name: several statements in one text, or transaction control. */
  readonly simple: boolean;
  /** Its columns are those the table has when it runs: a `*` other than that of `count(*)`. */
  readonly star: boolean;
  /** Prepared statement name; absent until the SQL text is seen a second time. */
  name?: string;
}

/**
 * Upper bounds of the statement cache. A prepared statement lives on every pooled connection until the
 * connection closes, so naming every distinct SQL text (e.g. `IN (${ids})` per list length) would grow
 * the client map and the server-side statements without limit. A text is named only when it repeats,
 * and at most {@link MAX_NAMED_STATEMENTS} texts are ever named; a text seen once is kept (unnamed) in a
 * FIFO window of {@link MAX_UNNAMED_QUERIES}.
 */
// @implements PERF-1-1
const MAX_NAMED_STATEMENTS = 1000;
// @implements PERF-1-1
const MAX_UNNAMED_QUERIES = 1000;

// @implements PERF-1-1
let names = 0;
// @implements PERF-1-1
const named: Map<string, PgStatement> = new Map();
// @implements PERF-1-1
const unnamed: Map<string, PgStatement> = new Map();

// @implements PERF-1-1
const TX_CONTROL = /^\s*(?:BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET)\b/i;

/** What `text` runs as. On a named hit (the common ORM path) this is a single Map lookup. */
// @implements PERF-1-1
function statementOf(text: string): PgStatement {
  let statement = named.get(text);
  if (statement !== undefined) return statement;
  statement = unnamed.get(text);
  if (statement !== undefined) {
    if (!statement.simple && named.size < MAX_NAMED_STATEMENTS) {
      unnamed.delete(text);
      statement.name = `ldb_${++names}`;
      named.set(text, statement);
    }
    return statement;
  }
  const body = text.trimEnd();
  const semicolon = body.indexOf(';');
  statement = { simple: (semicolon >= 0 && semicolon < body.length - 1) || TX_CONTROL.test(text), star: /(?<!\()\*/.test(text) };
  if (unnamed.size >= MAX_UNNAMED_QUERIES) unnamed.delete(unnamed.keys().next().value as string);
  unnamed.set(text, statement);
  return statement;
}

/** Forget every statement (called when pools are closed). */
// @implements PERF-1-1
export function clearPgStatements(): void {
  named.clear();
  unnamed.clear();
  names = 0;
}

/** The parsers of a query's column types (`pg`'s `types`). */
// @implements PERF-1-1
export interface PgTypeParsers {
  getTypeParser(oid: number, format?: string): (value: string) => unknown;
}

/** How `pg` gives the rows of a query: `array`, the cells in the order of the columns. */
export interface PgReadOptions {
  readonly types?: PgTypeParsers;
  readonly rowMode?: 'array';
}

/** The part of a `pg` client this module calls. */
// @implements PERF-1-1
export interface PgQueryable {
  query(
    query: string | { name?: string; text: string; values?: unknown[] } & PgReadOptions,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; fields?: readonly { readonly name: string; readonly dataTypeID: number }[]; rowCount?: number | null; command?: string }>;
}

/** Whether a repeated text is prepared where `preparedStatements` is not given. */
// @implements PERF-1-1
export const PREPARES = true;

/** The clients a transaction is open on. */
// @implements PERF-1-1
const inTransaction = new WeakSet<PgQueryable>();

/**
 * Run `text` (its placeholders already `$N`) on `client`. Without `prepares` it has no name: nothing is left on the server.
 *
 * After a change to a table, the server refuses a prepared statement whose result or parameters would have other types
 * (`0A000`, or an error of the statement itself, class `42`). Its name is dropped, and a read runs once more without one: a
 * write may have saved a part of what it did (a `CALL`). In a transaction the refusal aborts all of it, so there a statement of the columns the table has (`*`)
 * runs without a name.
 */
// @implements PERF-1-1, SQL-4
export async function queryPg(client: PgQueryable, text: string, values: unknown[] | undefined, prepares: boolean, read?: PgReadOptions) {
  const statement = prepares ? statementOf(text) : undefined;
  const query: PgQueryable['query'] = async (...args) => {
    const result = await client.query(...args);
    if (read?.rowMode === undefined && Array.isArray(result.rows)) noteBits(result.rows, result.fields);
    return result;
  };
  const plain = () => query(read === undefined ? text : { text, ...read }, values);
  if (statement === undefined) return plain();
  if (statement.simple) {
    const result = await plain();
    if (/^\s*(?:BEGIN|START)\b/i.test(text)) inTransaction.add(client);
    else if (/^\s*(?:COMMIT|ROLLBACK(?!\s+TO\b))\b/i.test(text)) inTransaction.delete(client);
    return result;
  }
  const open = inTransaction.has(client);
  if (open && statement.star) return plain();
  try {
    return await query({ name: statement.name, text, values, ...read });
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (statement.name === undefined || typeof code !== 'string' || (code !== '0A000' && !code.startsWith('42'))) throw e;
    named.delete(text);
    if (open || !isReadOnlyStatement(text)) throw e;
    return plain().catch(() => { throw e; });
  }
}
