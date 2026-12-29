/** What the bench calls a library through, and the connections all of them open. */

import { MYSQL_CONFIG, PG_CONFIG } from '../ts-cell/cell.js';

// @implements BENCH-3
export type Dialect = 'postgres' | 'mysql' | 'sqlite';

/** The inputs of an operation, as `contract.ts` declares them. */
// @implements BENCH-3
export type Input = any;

// @implements BENCH-3
export interface Library {
  run(op: string, input: Input): unknown;
  /** SQLite: the database is in memory, one for each library, which writes the fixture to its own. */
  seed?(statements: readonly string[]): unknown;
  /** The result as plain objects, where it is not. */
  plain?(result: unknown): Promise<unknown>;
  close(): unknown;
}

// @implements BENCH-3
export const PG = { host: PG_CONFIG.host, port: PG_CONFIG.port, database: PG_CONFIG.database, user: PG_CONFIG.user, password: PG_CONFIG.password };
// @implements BENCH-3
export const MYSQL = { host: MYSQL_CONFIG.host, port: MYSQL_CONFIG.port, database: MYSQL_CONFIG.database, user: MYSQL_CONFIG.user, password: MYSQL_CONFIG.password };
/** Every library has a pool of this size; the operations run one after another, so one connection of it is used. */
// @implements BENCH-3
export const POOL = 4;

/** `check` and `texts` note the statements as the drivers send them; otherwise nothing is added to the drivers. */
// @implements BENCH-3
export const sent: string[] | undefined = process.argv.includes('check') || process.argv.includes('texts') ? [] : undefined;
/** The texts of those sent as prepared statements: with a name to `pg`, through `execute` to `mysql2`. */
// @implements BENCH-3
export const prepared = new Set<string>();
// @implements BENCH-3
export const note = (sql: unknown, by?: unknown): void => {
  const text = typeof sql === 'string' ? sql : ((sql as { text?: string; sql?: string })?.text ?? (sql as { sql?: string })?.sql ?? '');
  if (!/^(\(\d+\) |CLOSE PREPARE|PING)/.test(text)) {
    sent?.push(text);
    if (by === 'execute' || (sql as { name?: string }).name !== undefined) prepared.add(text);
  }
};
// @implements BENCH-3
export const SQLITE = sent === undefined ? {} : { verbose: note };

// @implements BENCH-3
const watched = new Set<unknown>();

/** For `check` and `texts`: the statements of `pg` and `mysql2`, as `load` finds them, are noted. */
// @implements BENCH-3
export function watch(load: (name: string) => any): void {
  if (sent === undefined) return;
  for (const [prototype, methods] of [[load('pg').Client.prototype, ['query']], [load('mysql2').Connection.prototype, ['query', 'execute']]] as const) {
    if (watched.has(prototype)) continue;
    watched.add(prototype);
    for (const name of methods) {
      const own = prototype[name];
      prototype[name] = function (statement: unknown, ...rest: unknown[]) {
        if (statement) note(statement, name);
        return own.call(this, statement, ...rest);
      };
    }
  }
}
