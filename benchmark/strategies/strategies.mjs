/**
 * Ways to read a relation, all written by hand with the driver, on the same rows, into the same objects. No library is compared
 * here, but for `library`, which sets Kysely beside its own statement sent by hand.
 *
 *  - `staged`: a statement for each level that is used; the keys of the level above are a parameter.
 *  - `json`: one statement, whatever is used, with the levels below as JSON (that of Kysely's `jsonArrayFrom`).
 *
 *   node benchmark/strategies/strategies.mjs <postgres|mysql|sqlite> setup
 *   node … <db> check
 *   node … <db> time <set>       way,<db>,<way>,<op>,<levels>,<parents>,<first level>,<round trip µs>,<set>,<median µs>,<CPU µs>
 *   node … <db> size             size,<db>,<way>,<op>,<levels>,<parents>,<first level>,<statements>,<bytes>,<ms in the database>
 *   node … <db> plan             the plan of each statement
 *   node … postgres library <set>  library,<kysely|byHand>,<op>,<set>,<median µs>,<CPU µs>   (the tables of benchmark/crosslang)
 */
// @implements BENCH-3, BENCH-4
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Kysely, MysqlDialect, PostgresDialect, SqliteDialect } from 'kysely';

const env = process.env;
const [db, mode, given = '0'] = process.argv.slice(2);
const set = Number(given);
const SERVER = db === 'mysql'
  ? { host: env.TEST_MYSQL_HOST ?? '127.0.0.1', port: Number(env.TEST_MYSQL_PORT ?? 3307), user: env.TEST_MYSQL_USER ?? 'testuser', password: env.TEST_MYSQL_PASSWORD ?? 'testpass', database: env.TEST_MYSQL_DB ?? 'testdb' }
  : { host: env.TEST_DB_HOST ?? 'localhost', port: Number(env.TEST_DB_PORT ?? 5433), user: env.TEST_DB_USER ?? 'testuser', password: env.TEST_DB_PASSWORD ?? 'testpass', database: env.TEST_DB_NAME ?? 'testdb' };

// ── the rows: 10,000 users of 5 posts of 4 comments, and the same under a key of two columns ─────────────────
const NUMBERS = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)';
const TEXT = db === 'postgres' ? (s) => `(${s})::text` : (s) => `CAST(${s} AS CHAR)`;
const words = (...parts) => (db === 'mysql' ? `CONCAT(${parts.join(', ')})` : parts.join(' || '));
const SETUP = [
  ...(db === 'mysql' ? ['SET SESSION cte_max_recursion_depth = 10000'] : []),
  ...['way_t_comments', 'way_t_posts', 'way_t_users', 'way_comments', 'way_posts', 'way_users'].map((t) => `DROP TABLE IF EXISTS ${t}`),
  'CREATE TABLE way_users (id INT PRIMARY KEY, email VARCHAR(100) NOT NULL, name VARCHAR(100) NOT NULL, score INT NOT NULL)',
  'CREATE TABLE way_posts (id INT PRIMARY KEY, author_id INT NOT NULL, title VARCHAR(100) NOT NULL, content VARCHAR(200) NOT NULL)',
  'CREATE TABLE way_comments (id INT PRIMARY KEY, post_id INT NOT NULL, body VARCHAR(200) NOT NULL)',
  'CREATE TABLE way_t_users (tenant_id INT NOT NULL, user_id INT NOT NULL, name VARCHAR(100) NOT NULL, score INT NOT NULL, PRIMARY KEY (tenant_id, user_id))',
  'CREATE TABLE way_t_posts (tenant_id INT NOT NULL, post_id INT NOT NULL, user_id INT NOT NULL, title VARCHAR(100) NOT NULL, PRIMARY KEY (tenant_id, post_id))',
  'CREATE TABLE way_t_comments (tenant_id INT NOT NULL, comment_id INT NOT NULL, post_id INT NOT NULL, body VARCHAR(200) NOT NULL, PRIMARY KEY (tenant_id, comment_id))',
  // The names are in another order than the ids.
  `INSERT INTO way_users ${db === 'mysql' ? NUMBERS : ''} ${db === 'mysql' ? '' : NUMBERS} SELECT i, ${words("'user'", TEXT('i'), "'@example.com'")}, ${words("'n'", TEXT('i * 7919 % 10007'))}, i % 100 FROM n`,
  `INSERT INTO way_posts SELECT (u.id - 1) * 5 + k.k, u.id, ${words("'post '", TEXT('u.id'))}, ${words("'the content of a post of '", 'u.email')} FROM way_users u CROSS JOIN (SELECT 1 AS k UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5) k`,
  `INSERT INTO way_comments SELECT (p.id - 1) * 4 + k.k, p.id, ${words("'a comment on '", 'p.title')} FROM way_posts p CROSS JOIN (SELECT 1 AS k UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) k`,
  'INSERT INTO way_t_users SELECT 1 + id % 10, id, name, score FROM way_users',
  'INSERT INTO way_t_posts SELECT 1 + author_id % 10, id, author_id, title FROM way_posts',
  'INSERT INTO way_t_comments SELECT 1 + p.author_id % 10, c.id, c.post_id, c.body FROM way_comments c JOIN way_posts p ON p.id = c.post_id',
  'CREATE INDEX way_posts_author ON way_posts (author_id)', 'CREATE INDEX way_comments_post ON way_comments (post_id)',
  'CREATE INDEX way_t_posts_user ON way_t_posts (tenant_id, user_id)', 'CREATE INDEX way_t_comments_post ON way_t_comments (tenant_id, post_id)',
  ...(db === 'mysql' ? ['ANALYZE TABLE way_users, way_posts, way_comments, way_t_users, way_t_posts, way_t_comments'] : [db === 'postgres' ? 'VACUUM ANALYZE' : 'ANALYZE']),
];

// ── the statements ─────────────────────────────────────────────────────────────────────────
/** The first level: by its key, or with no index: it reads every row, and sorts them. */
const FIRST = { light: (key) => `ORDER BY ${key}`, heavy: () => 'WHERE score >= 0 ORDER BY name' };
const OPS = {
  posts: [['way_users', ['id', 'email', 'name'], ['id']], ['way_posts', ['id', 'author_id', 'title', 'content'], ['id'], ['author_id'], 'posts']],
  comments: [['way_users', ['id', 'email', 'name'], ['id']], ['way_posts', ['id', 'author_id', 'title', 'content'], ['id'], ['author_id'], 'posts'], ['way_comments', ['id', 'post_id', 'body'], [], ['post_id'], 'comments']],
  author: [['way_posts', ['id', 'author_id', 'title', 'content'], ['author_id']], ['way_users', ['id', 'email', 'name'], [], ['id'], 'author']],
  composite: [['way_t_users', ['tenant_id', 'user_id', 'name'], ['tenant_id', 'user_id']], ['way_t_posts', ['tenant_id', 'post_id', 'user_id', 'title'], ['tenant_id', 'post_id'], ['tenant_id', 'user_id'], 'posts'], ['way_t_comments', ['tenant_id', 'comment_id', 'post_id', 'body'], [], ['tenant_id', 'post_id'], 'comments']],
};
const firstOf = (op, first, parents, columns) => `SELECT ${columns.join(', ')} FROM ${OPS[op][0][0]} ${FIRST[first](op === 'composite' ? 'user_id' : 'id')} LIMIT ${parents}`;
const orderOf = (table) => ({ way_users: 'id', way_posts: 'id', way_comments: 'id', way_t_posts: 'post_id', way_t_comments: 'comment_id' })[table];
/** The rows of `table` whose `of` are among the keys of a parameter, as the generated code of litedbmodel reads them. */
function byKeys([table, columns, , of]) {
  const [select, one] = [columns.map((c) => `t.${c}`).join(', '), of.length === 1];
  const tail = `ORDER BY t.${orderOf(table)}`;
  if (db === 'postgres') return one ? `SELECT ${select} FROM ${table} t WHERE t.${of[0]} = ANY($1::int[]) ${tail}` : `SELECT ${select} FROM ${table} t JOIN unnest($1::int[], $2::int[]) AS k(a, b) ON t.${of[0]} = k.a AND t.${of[1]} = k.b ${tail}`;
  if (db === 'mysql') return `SELECT ${select} FROM JSON_TABLE(?, '$[*]' COLUMNS(${of.map((_, i) => `k${i} INT PATH '$${one ? '' : `[${i}]`}'`).join(', ')})) k STRAIGHT_JOIN ${table} t ON ${of.map((c, i) => `t.${c} = k.k${i}`).join(' AND ')} ${tail}`;
  return one ? `SELECT ${select} FROM ${table} t WHERE t.${of[0]} IN (SELECT value FROM json_each(?)) ${tail}` : `SELECT ${select} FROM ${table} t WHERE (t.${of[0]}, t.${of[1]}) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ${tail}`;
}
const { jsonArrayFrom } = await import(`kysely/helpers/${db}`);
const DIALECT = { postgres: PostgresDialect, mysql: MysqlDialect, sqlite: SqliteDialect }[db];
const kysely = (options = db === 'sqlite' ? { database: undefined } : { pool: undefined }) => new Kysely({ dialect: new DIALECT(options) });
function jsonQuery(k, op, first, parents) {
  const below = (eb, level, above) => {
    const [table, columns, , of] = OPS[op][level];
    const alias = `t${level}`;
    let q = eb.selectFrom(`${table} as ${alias}`).select(columns.map((c) => `${alias}.${c}`));
    for (const [j, c] of of.entries()) q = q.whereRef(`${alias}.${c}`, '=', `${above}.${OPS[op][level - 1][2][j]}`);
    if (level + 1 < OPS[op].length) q = q.select((e) => jsonArrayFrom(below(e, level + 1, alias)).as(OPS[op][level + 1][4]));
    return q.orderBy(`${alias}.${orderOf(table)}`);
  };
  const [table, columns] = OPS[op][0];
  let q = k.selectFrom(`${table} as t0`).select(columns.map((c) => `t0.${c}`)).select((eb) => jsonArrayFrom(below(eb, 1, 't0')).as(OPS[op][1][4]));
  q = first === 'heavy' ? q.where('t0.score', '>=', 0).orderBy('t0.name') : q.orderBy(op === 'composite' ? 't0.user_id' : 't0.id');
  return q.limit(parents);
}

// ── the reads ──────────────────────────────────────────────────────────────────────────────
/** The rows of a level in the rows they are of. */
function put(parents, rows, [, , , of, into], key) {
  const one = key.length === 1;
  const by = new Map();
  for (const p of parents) {
    const k = one ? p[key[0]] : `${p[key[0]]},${p[key[1]]}`;
    if (!by.has(k)) by.set(k, []);
    p[into] = by.get(k);
  }
  for (const r of rows) by.get(one ? r[of[0]] : `${r[of[0]]},${r[of[1]]}`).push(r);
}
/** Two keys are of a parent each; one may be of several. */
const keysOf = (rows, key) => {
  if (key.length > 1) return db === 'postgres' ? key.map((c) => rows.map((r) => r[c])) : [JSON.stringify(rows.map((r) => key.map((c) => r[c])))];
  const keys = [...new Set(rows.map((r) => r[key[0]]))];
  return [db === 'postgres' ? keys : JSON.stringify(keys)];
};
const staged = async (send, { op, levels, parents, first }) => {
  let above;
  let top;
  for (let i = 0; i < levels; i++) {
    const key = i === 0 ? [] : OPS[op][i - 1][2];
    const rows = await send(i === 0 ? firstOf(op, first, parents, OPS[op][0][1]) : byKeys(OPS[op][i]), i === 0 ? [] : keysOf(above, key));
    if (i === 0) top = rows;
    else put(above, rows, OPS[op][i], key);
    above = rows;
  }
  return top;
};
const parsed = (v) => {
  const list = typeof v === 'string' ? JSON.parse(v) : v;
  for (const r of list) if (typeof r.comments === 'string') r.comments = JSON.parse(r.comments);
  return list;
};
// @implements BENCH-4
const WAYS = {
  staged,
  json: async (send, { op, parents, first }) => {
    const { sql, parameters } = jsonQuery(kysely(), op, first, parents).compile();
    const rows = await send(sql, [...parameters]);
    if (db === 'sqlite') for (const r of rows) r[OPS[op][1][4]] = parsed(r[OPS[op][1][4]]);
    return rows;
  },
};

// ── a connection, as from a machine of that round trip ───────────────────────────────────────────────────
async function connected(micros) {
  if (db === 'sqlite') {
    const { default: Database } = await import('better-sqlite3');
    const lite = new Database(env.WAY_SQLITE ?? '/tmp/way.sqlite');
    const held = new Map();
    const send = async (text, values) => {
      if (!held.has(text)) held.set(text, lite.prepare(text));
      const statement = held.get(text);
      return statement.reader ? statement.all(...values) : statement.run(...values);
    };
    return { send, bytes: async () => 0, close: async () => lite.close() };
  }
  const proxy = fork(join(import.meta.dirname, 'proxy.mjs'), [SERVER.host, String(SERVER.port), String(micros)]);
  const answer = () => new Promise((resolve) => proxy.once('message', resolve));
  const { port } = await answer();
  const at = { ...SERVER, host: '127.0.0.1', port };
  const bytes = async () => (proxy.send('take'), (await answer()).bytes);
  if (db === 'mysql') {
    const client = await (await import('mysql2/promise')).createConnection({ ...at, allowPublicKeyRetrieval: true });
    return { send: async (text, values) => (await client.query(text, values))[0], bytes, close: async () => { await client.end(); proxy.disconnect(); } };
  }
  const { default: pg } = await import('pg');
  const client = new pg.Client(at);
  await client.connect();
  const names = new Map();
  const send = async (text, values) => {
    if (!names.has(text)) names.set(text, `w${names.size}`);
    return (await client.query({ name: names.get(text), text, values })).rows;
  };
  return { send, plain: async (text, values) => (await client.query(text, values)).rows, bytes, close: async () => { await client.end(); proxy.disconnect(); } };
}
async function timed(calls, run) {
  for (let i = 0; i < Math.max(12, calls >> 1); i++) await run();
  const micros = [];
  const cpu = process.cpuUsage();
  for (let i = 0; i < calls; i++) {
    const at = process.hrtime.bigint();
    await run();
    micros.push(Number(process.hrtime.bigint() - at) / 1000);
  }
  const { user, system } = process.cpuUsage(cpu);
  return `${micros.sort((a, b) => a - b)[calls >> 1].toFixed(1)},${((user + system) / calls).toFixed(1)}`;
}

/** What is compared: how much is used, how many parents, a first level that is slow, and a round trip that is. */
const TRIPS = db === 'sqlite' ? [0] : [0, 500, 2000];
const CASES = Object.keys(OPS).flatMap((op) => [
  ...OPS[op].flatMap((_, i) => TRIPS.map((trip) => ({ op, levels: i + 1, parents: 100, first: 'light', trip }))),
  ...[1000, 10000].map((parents) => ({ op, levels: OPS[op].length, parents, first: 'light', trip: 0 })),
  ...(op === 'author' ? [] : TRIPS.slice(0, 2)).map((trip) => ({ op, levels: OPS[op].length, parents: 100, first: 'heavy', trip })),
]);
const named = (c) => `${c.op},${c.levels},${c.parents},${c.first}`;

if (mode === 'setup') {
  const { send, plain, close } = await connected(0);
  for (const text of SETUP) await (plain ?? send)(text, []);
  await close();
} else if (mode === 'check') {
  const { send, close } = await connected(0);
  const sorted = (v) => JSON.stringify(v, (_, x) => (Array.isArray(x) && x[0]?.body !== undefined ? [...x].sort((a, b) => (a.id ?? a.comment_id) - (b.id ?? b.comment_id)) : x));
  for (const c of CASES.filter((x) => x.trip === 0 && x.levels === OPS[x.op].length)) {
    const [a, j] = [await WAYS.staged(send, c), await WAYS.json(send, c)].map((v) => JSON.parse(sorted(v)));
    console.log(db, named(c), a.length, a.length !== c.parents ? 'NOT ALL ROWS' : isDeepStrictEqual(a, j) ? 'the same' : 'DIFFERENT');
  }
  await close();
} else if (mode === 'size' || mode === 'plan') {
  const { send, plain, bytes, close } = await connected(0);
  for (const c of CASES.filter((x) => x.trip === 0)) for (const [way, read] of Object.entries(WAYS)) {
    const sent = [];
    await read(async (text, values) => (sent.push([text, values]), send(text, values)), c);
    await bytes();
    await read(send, c);
    const took = await bytes();
    let ms = 0;
    for (const [text, values] of sent) {
      if (db === 'postgres') {
        const rows = await plain(`EXPLAIN (ANALYZE, BUFFERS, FORMAT ${mode === 'plan' ? 'TEXT' : 'JSON'}) ${text}`, values);
        if (mode === 'plan') console.log(`-- ${way} ${named(c)}\n${text}\n${rows.map((r) => r['QUERY PLAN']).join('\n')}\n`);
        else ms += rows[0]['QUERY PLAN'][0]['Execution Time'] + rows[0]['QUERY PLAN'][0]['Planning Time'];
      } else if (db === 'mysql') {
        const [{ EXPLAIN: plan }] = await send(`EXPLAIN ANALYZE ${text}`, values);
        if (mode === 'plan') console.log(`-- ${way} ${named(c)}\n${text}\n${plan}\n`);
        else ms += Number(/actual time=[\d.]+\.\.([\d.]+)/.exec(plan)?.[1] ?? NaN);
      } else if (mode === 'plan') console.log(`-- ${way} ${named(c)}\n${text}\n${(await send(`EXPLAIN QUERY PLAN ${text}`, values)).map((r) => r.detail).join('\n')}\n`);
      else {
        const at = process.hrtime.bigint();
        await send(text, values);
        ms += Number(process.hrtime.bigint() - at) / 1e6;
      }
    }
    if (mode === 'size') console.log(`size,${db},${way},${named(c)},${sent.length},${took},${ms.toFixed(3)}`);
  }
  await close();
} else if (mode === 'time') {
  for (const trip of TRIPS) {
    const { send, close } = await connected(trip);
    const jobs = CASES.filter((c) => c.trip === trip).flatMap((c) => Object.keys(WAYS).map((way) => [c, way]));
    for (const k of jobs.keys()) {
      const [c, way] = jobs[(k + set) % jobs.length];
      const calls = c.parents === 10000 ? 5 : c.parents === 1000 ? 20 : 60;
      console.log(`way,${db},${way},${named(c)},${trip},${set},${await timed(calls, () => WAYS[way](send, c))}`);
    }
    await close();
  }
} else if (mode === 'library' && db === 'postgres') {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ ...SERVER, max: 1 });
  const k = kysely({ pool });
  const cases = ['posts', 'comments', 'composite'].map((op) => ({ op, parents: 100, first: 'light' }));
  const compiled = Object.fromEntries(cases.map((c) => [c.op, jsonQuery(kysely(), c.op, c.first, c.parents).compile()]));
  const sides = { kysely: (c) => jsonQuery(k, c.op, c.first, c.parents).execute(), byHand: async (c) => (await pool.query(compiled[c.op].sql, [...compiled[c.op].parameters])).rows };
  for (const c of cases) for (const name of set % 2 === 0 ? ['kysely', 'byHand'] : ['byHand', 'kysely']) console.log(`library,${name},${c.op},${set},${await timed(100, () => sides[name](c))}`);
  await k.destroy();
} else throw new Error('usage: node benchmark/strategies/strategies.mjs <postgres|mysql|sqlite> <setup|check|time|size|plan|library> [set]');
process.exit();
