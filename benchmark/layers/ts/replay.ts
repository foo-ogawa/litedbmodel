/** The answers of `../.rows.json`, as the leaves of the generated code get them (layer 1) and as `pg` or `mysql2` gives them (layer 2). */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// @implements BENCH-2
export type Row = Record<string, unknown>;
// @implements BENCH-2
interface Statement {
  readonly sql: string;
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly rows: readonly (readonly (string | number)[])[];
  readonly affected: number;
}

// @implements BENCH-2
type Ops = Record<string, { input: Record<string, unknown>; statements: Statement[] }>;
// @implements BENCH-2
const held = JSON.parse(readFileSync(new URL('../.rows.json', import.meta.url), 'utf8')) as { ops: Ops; mysql: { insertId: number; ops: Ops } };
/** `mysql`: the operations on MySQL, which a process of their own runs. */
// @implements BENCH-2
export const MYSQL = process.argv[2] === 'mysql';
// @implements BENCH-2
const ops = MYSQL ? held.mysql.ops : held.ops;

// @implements BENCH-2
export const OPS = Object.keys(ops);
// @implements BENCH-2
export const input = (op: string): Record<string, unknown> => ops[op].input;
// @implements BENCH-2
const dollar = (sql: string): string => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };
/** The texts of an operation's statements: as the generated code has them, and with the placeholders of PostgreSQL. */
// @implements BENCH-2
export const texts = (op: string): string[] => ops[op].statements.map((s) => s.sql);
// @implements BENCH-2
export const pgTexts = (op: string): string[] => texts(op).map(dollar);

/** The number `pg` has for a type. */
// @implements BENCH-2
const OID: Readonly<Record<string, number>> = { int2: 21, int4: 23, text: 25, timestamp: 1114 };
// @implements BENCH-2
interface Answer { readonly rows: Row[]; readonly cells: string[][]; readonly fields: readonly { readonly name: string; readonly dataTypeID: number }[]; readonly affected: number }
// @implements BENCH-2
const answers = new Map<string, Answer>();
// @implements BENCH-2
for (const { statements } of Object.values(ops)) {
  for (const { sql, columns, rows, affected } of statements) {
    // Layer 1 has an integer as a bigint, as a leaf gives it; layer 2 has every cell as its text.
    const answer = { affected, cells: rows.map((r) => r.map(String)), fields: columns.map(({ name, type }) => ({ name, dataTypeID: OID[type] })), rows: rows.map((r): Row => Object.fromEntries(columns.map(({ name, type }, i) => [name, type.startsWith('int') ? BigInt(r[i]) : r[i]]))) };
    answers.set(sql, answer).set(dollar(sql), answer);
  }
}
for (const sql of ['BEGIN', 'COMMIT', 'ROLLBACK']) answers.set(sql, { rows: [], cells: [], fields: [], affected: 0 });
// @implements BENCH-2
function answerOf(sql: string): Answer {
  const answer = answers.get(sql);
  if (answer === undefined) throw new Error(`no answer is held for: ${sql}`);
  return answer;
}

/** The parameters of the last statement that had any: what a write sent. */
// @implements BENCH-2
export const sent: { params: unknown } = { params: null };

// @implements BENCH-2
export function rowsOf(sql: string, params: unknown[]): Row[] {
  if (params.length > 0) sent.params = params;
  return answerOf(sql).rows.map((r) => ({ ...r })); // new rows on every call, as a driver reads them
}
/** {@link rowsOf} for the hand-written side: one asynchronous function reads a statement, as the leaf of the generated side does. */
// @implements BENCH-2
export async function read(sql: string, params: unknown[]): Promise<Row[]> {
  return rowsOf(sql, params);
}
// @implements BENCH-2
export async function write(sql: string, params: unknown[]): Promise<bigint> {
  sent.params = params;
  return BigInt(answerOf(sql).affected);
}

/** The parsers of `pg` the library sets, by the number of a type. */
// @implements BENCH-2
const parsers = new Map<number, (text: string) => unknown>();
// @implements BENCH-2
const asText = (text: string): unknown => text;
// @implements BENCH-2
const types = { setTypeParser: (oid: number, parse: (text: string) => unknown): void => void parsers.set(oid, parse), getTypeParser: (oid: number) => parsers.get(oid) ?? asText };

/** The connection of `pg` without a server: every result has rows of its own, as one that was read has. Both sides read the cells as texts (`rowMode: 'array'`), and make the integers of them. */
// @implements BENCH-2
class Client {
  readonly getTypeParser = types.getTypeParser;
  // @implements BENCH-2
  async query(query: string | { text: string; values?: unknown[]; rowMode?: 'array' }): Promise<{ rows: string[][]; fields: Answer['fields']; rowCount: number }> {
    const { text, values } = typeof query === 'string' ? { text: query, values: undefined } : query;
    if (values !== undefined && values.length > 0) sent.params = values;
    const { cells, fields, affected } = answerOf(text);
    return { rows: cells.map((r) => [...r]), fields, rowCount: affected };
  }
  // @implements BENCH-2
  release(): void {}
  // @implements BENCH-2
  on(): void {}
  // @implements BENCH-2
  removeListener(): void {}
}
// @implements BENCH-2
const client = new Client();
// @implements BENCH-2
export class Pool {
  readonly query = client.query;
  // @implements BENCH-2
  async connect(): Promise<Client> { return client; }
  // @implements BENCH-2
  on(): void {}
  // @implements BENCH-2
  async end(): Promise<void> {}
}
/** The connection of `mysql2` without a server. */
// @implements BENCH-2
class MysqlConnection {
  // @implements BENCH-2
  async query(query: string | { sql: string }, values?: unknown[]): Promise<[unknown, undefined]> {
    const sql = typeof query === 'string' ? query : query.sql;
    if (values !== undefined && values.length > 0) sent.params = values;
    return [{ affectedRows: answerOf(sql).affected, insertId: held.mysql.insertId }, undefined];
  }
  // @implements BENCH-2
  release(): void {}
  // @implements BENCH-2
  on(): void {}
}
// @implements BENCH-2
const mysqlConnection = new MysqlConnection();
// @implements BENCH-2
export const mysqlPool = { query: mysqlConnection.query, getConnection: async (): Promise<MysqlConnection> => mysqlConnection, on: (): void => {}, end: async (): Promise<void> => {} };

// The drivers the library loads: benchmark/ may have some of its own.
// @implements BENCH-2
const load = createRequire(new URL('../../../dist/index.cjs', import.meta.url));
// @implements BENCH-2
if (MYSQL) (load('mysql2/promise') as { createPool: unknown }).createPool = () => mysqlPool;
else Object.assign(load('pg') as object, { Pool, types });
