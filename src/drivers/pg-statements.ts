/**
 * Which SQL texts run as named prepared statements on PostgreSQL. A named statement is parsed once per
 * connection and reused, so a text that repeats is parsed and planned again only without a name.
 */

/** How one SQL text is sent. */
export interface PgStatement {
  /** The SQL in PostgreSQL's `$N` form. */
  convertedSql: string;
  /** Several statements in one text: PostgreSQL prepares only one, so it is sent as plain text. */
  isMulti: boolean;
  /** Prepared statement name; absent until the SQL text is seen a second time. */
  name?: string;
}

/**
 * Upper bounds. A prepared statement lives on every pooled connection until the connection closes, so
 * naming every distinct SQL text (e.g. `IN (${ids})` per list length) would grow the client map and the
 * server-side statements without limit. A text is named only when it repeats, and at most
 * {@link MAX_NAMED_STATEMENTS} texts are ever named; a text seen once is kept (unnamed) in a FIFO window
 * of {@link MAX_UNNAMED_QUERIES}.
 */
const MAX_NAMED_STATEMENTS = 1000;
const MAX_UNNAMED_QUERIES = 1000;

/** The statements of one SQL form. `prefix` keeps the names of two instances apart on a shared connection. */
// @implements FR-511
export class PgStatements {
  private counter = 0;
  private readonly named: Map<string, PgStatement> = new Map();
  private readonly unnamed: Map<string, PgStatement> = new Map();

  constructor(private readonly prefix: string, private readonly convert: (sql: string) => string) {}

  /**
   * How `sql` is sent. On a named hit (the common ORM path), this is a single Map lookup — no regex, no
   * string allocation.
   */
  resolve(sql: string): PgStatement {
    let cached = this.named.get(sql);
    if (cached) return cached;
    cached = this.unnamed.get(sql);
    if (cached) {
      if (this.counter < MAX_NAMED_STATEMENTS) {
        this.unnamed.delete(sql);
        cached.name = `${this.prefix}${++this.counter}`;
        this.named.set(sql, cached);
      }
      return cached;
    }
    const convertedSql = this.convert(sql);
    // Multi-statement detection without intermediate allocations
    let isMulti = false;
    let end = convertedSql.length - 1;
    while (end >= 0 && (convertedSql[end] === ' ' || convertedSql[end] === '\n' || convertedSql[end] === '\t' || convertedSql[end] === '\r')) end--;
    if (end >= 0 && convertedSql[end] === ';') end--;
    for (let i = 0; i <= end; i++) {
      if (convertedSql[i] === ';') { isMulti = true; break; }
    }
    cached = { convertedSql, isMulti };
    if (this.unnamed.size >= MAX_UNNAMED_QUERIES) {
      this.unnamed.delete(this.unnamed.keys().next().value as string);
    }
    this.unnamed.set(sql, cached);
    return cached;
  }

  /** Forget every text. Only for when every connection that holds a name is closed. */
  clear(): void {
    this.named.clear();
    this.unnamed.clear();
    this.counter = 0;
  }
}
