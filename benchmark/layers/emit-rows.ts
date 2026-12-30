/**
 * What the database answers to the operations of the layered bench, as JSON on stdout: of each statement the
 * generated code runs, its text, its columns and the rows. The rows are those of the cross-language bench's fixture
 * (`../crosslang/orm-domain.ts`), so the cells of every language replay the same answers and need no database.
 */

import { ORM_OP_INPUT } from '../crosslang/contract';
import { seedTables } from '../crosslang/orm-domain';
import { bind } from '../crosslang/ts-cell/bench_postgres/behaviors';
import { bind as bindMysql } from '../crosslang/ts-cell/bench_mysql/behaviors';

// @implements BENCH-2
type Row = Record<string, unknown>;

// @implements BENCH-2
const tables = new Map(seedTables().map(({ table, columns, rows }) => [table, rows.map((r): Row => Object.fromEntries(columns.map((c, i) => [c, r[i]])))]));
// @implements BENCH-2
const of = (name: string): Row[] => tables.get(`benchmark_${name}`)!;
// @implements BENCH-2
const by = (column: string) => (a: Row, b: Row): number => (a[column] as number) - (b[column] as number);
/** The rows of `table` whose columns `fk` are the columns `pk` of one of `parents`. */
// @implements BENCH-2
function children(table: string, fk: string[], parents: Row[], pk: string[]): Row[] {
  const keys = new Set(parents.map((r) => pk.map((c) => r[c]).join()));
  return of(table).filter((r) => keys.has(fk.map((c) => r[c]).join()));
}

// @implements BENCH-2
const users = of('users').slice(0, 100);
// @implements BENCH-2
const posts = children('posts', ['author_id'], users, ['id']);
// @implements BENCH-2
const tenantUsers = [...of('tenant_users')].sort(by('user_id')).slice(0, 100);
// @implements BENCH-2
const tenantPosts = children('tenant_posts', ['tenant_id', 'user_id'], tenantUsers, ['tenant_id', 'user_id']).sort(by('post_id'));

/** The rows of each statement of an operation, in the order it runs them; of a write, the number of rows it writes. */
// @implements BENCH-2
const ANSWERS: Record<string, (Row[] | number)[]> = {
  findUnique: [of('users').filter((u) => u.email === ORM_OP_INPUT.findUnique.email)],
  findAll: [users],
  nestedRelations: [users, posts, children('comments', ['post_id'], posts, ['id'])],
  compositeRelations: [tenantUsers, tenantPosts, children('tenant_comments', ['tenant_id', 'post_id'], tenantPosts, ['tenant_id', 'post_id']).sort(by('comment_id'))],
  create: [1],
  createMany: [10],
};
/** On MySQL, whose create gives back the insert id: 100. */
// @implements BENCH-2
const MYSQL_ANSWERS: typeof ANSWERS = { nestedCreate: [1, 1] };
// @implements BENCH-2
const INSERT_ID = 100;

/** The PostgreSQL type of a column of the fixture (`ddl` of `orm-domain.ts`). */
// @implements BENCH-2
const typeOf = (column: string, value: unknown): string => (column === 'created_at' ? 'timestamp' : column === 'published' ? 'int2' : typeof value === 'number' ? 'int4' : 'text');

// @implements BENCH-2
const replayed = (dialect: typeof bind, all: typeof ANSWERS): Record<string, unknown> => Object.fromEntries(
  Object.entries(all).map(([op, answers]) => {
    const input = 'parents' in ORM_OP_INPUT[op] ? { parents: 100 } : JSON.parse(JSON.stringify(ORM_OP_INPUT[op]).replaceAll('{it}', '1'));
    const statements: unknown[] = [];
    const next = (sql: string): Row[] | number => {
      const answer = answers[statements.length];
      const rows = typeof answer === 'number' ? [] : answer;
      const columns = Object.keys(rows[0] ?? {});
      statements.push({ sql, columns: columns.map((name) => ({ name, type: typeOf(name, rows[0][name]) })), rows: rows.map((r) => columns.map((c) => r[c])), affected: typeof answer === 'number' ? answer : rows.length });
      return answer;
    };
    const run = dialect({
      query: next,
      writable: () => 0n,
      writeSQL: (sql: string) => BigInt(next(sql) as number),
      writeReturning: (sql: string) => (next(sql), [{ id: BigInt(INSERT_ID) }]),
      one: (rows: Row[]) => rows[0],
      pageCount: (_clause: string, count: bigint) => count,
      first: (rows: Row[]) => rows[0] ?? null,
      distinct: (keys: unknown[]) => keys,
      firsts: () => [],
      seconds: () => [],
      attach: (parents: Row[]) => parents,
    } as never) as unknown as Record<string, (input: unknown) => unknown>;
    run[op](input);
    if (statements.length !== answers.length) throw new Error(`${op} runs ${statements.length} statements, not ${answers.length}`);
    return [op, { input, statements }];
  }),
);
// @implements BENCH-2
process.stdout.write(JSON.stringify({ ops: replayed(bind, ANSWERS), mysql: { insertId: INSERT_ID, ops: replayed(bindMysql as never, MYSQL_ANSWERS) } }) + '\n');
