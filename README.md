# litedbmodel

[![npm version](https://img.shields.io/npm/v/litedbmodel.svg)](https://www.npmjs.com/package/litedbmodel)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**[📖 API Documentation](https://github.com/foo-ogawa/litedbmodel/blob/main/docs/api/README.md)** ·
**[📐 v2 Architecture (SCP / multi-language)](./docs/architecture.md)**

**Production-safe SQL-first Database Access Layer for AI-assisted development.**

litedbmodel keeps SQL predictable, behavior reviewable, and operations safe — priorities that matter most when AI agents and humans co-develop production systems. Supports PostgreSQL, MySQL, and SQLite.


## Philosophy

### SQL is not the enemy — opacity is.
Most ORMs hide SQL behind abstractions that are hard to debug and hard to tune.
litedbmodel keeps SQL visible and controllable: generated queries are intentionally simple, and complex cases use real SQL via `query()` / `execute()`.

### Make performance the default, not a post-mortem
- Lazy relations are supported, but **N+1 is prevented automatically** via batch loading.
- Per-parent limiting is done at the **SQL level** (efficient “top-N per group” patterns).
- Write operations default to **no RETURNING** for throughput; request PKs via `PkeyResult` only when needed.

### Production safety over convenience magic
- Supports **reader/writer routing** for read replicas and replication-lag-aware reads.
- Write operations (`create/createMany, update/updateMany, delete`) require an explicit **transaction boundary**.
- Configurable **hard limits** detect accidental over-fetching early.

### Refactoring-friendly, without sacrificing SQL control
- Column references are **symbol-based** (`Model.column`) so IDE rename/find-references work.
- Conditions are **type-safe tuples** (`[Column, value]`), with a `sql` tagged template for operators (`[sql\`${Col} > ?\`, value]`). An ESLint plugin catches mistakes TS cannot.

> See [Design Philosophy](./docs/BENCHMARK.md#litedbmodels-design-philosophy) for detailed comparison with query-centric ORMs.

### DX redefined for AI-assisted development

litedbmodel is not optimized for traditional ORM convenience.
It is optimized for AI-assisted development where predictable SQL, reviewable behavior, transaction safety, and operational stability matter more than hiding SQL behind abstractions.

---

## Why AI-friendly?

AI agents generate and modify database code at scale. When that code reaches production, you need guarantees — not hope.

- **SQL is predictable** — generated queries are simple and reviewable; no hidden query plan changes from abstraction layers
- **No hidden queries** — what you write is what runs; there are no implicit loads or lazy surprises
- **Transaction boundaries are explicit** — no implicit writes; every mutation requires a declared transaction
- **Hard limits prevent accidental over-fetching** — configurable guards catch runaway queries before they hit production
- **Reader/writer separation enforces safe defaults** — reads go to replicas, writes require transactions on the writer
- **Every DB access is reviewable and auditable** — the SQL you see in code is the SQL that executes

---

## Production Safety Features

| Feature | What it does |
|---------|-------------|
| **Transaction-required writes** | `create`, `update`, `delete` throw outside a transaction — no accidental writes |
| **Hard query limits** | `findHardLimit` / `hasManyHardLimit` cap result sets and throw `LimitExceededError` |
| **N+1 prevention** | Automatic batch loading for lazy relations — no manual eager-loading needed |
| **Reader/writer separation** | Reads route to replicas; sticky-writer after transactions handles replication lag |
| **SQL visibility** | Generated SQL is intentionally simple; complex queries use real SQL via `query()` / `execute()` |

---

## Key Features

### SQL Control & Modeling
- Predictable generated SQL (readable, hand-written style)
- Raw SQL escape hatch: `Model.query()` / `DBModel.execute()`
- Query-based models for complex reads (aggregations, JOINs, CTEs)

### Performance by Default
- Transparent N+1 prevention (automatic batch loading for lazy relations)
- SQL-level per-parent limit for relations
- Subqueries: IN/EXISTS with correlated conditions

### Operational Readiness
- Reader/Writer separation with sticky-writer reads after transactions (replication-lag-aware)
- Transactions with retry options (e.g., deadlock retry)
- Safety guards: `findHardLimit` / `hasManyHardLimit`

### Developer Experience
- Symbol-based columns + tuple conditions for refactoring safety
- Declarative `SKIP` pattern for optional fields/conditions
- Middleware for cross-cutting concerns (logging, auth, tenant isolation)
- Multi-database support (portable tuple API; raw SQL is dialect-dependent)

## When litedbmodel is a good fit

Choose litedbmodel if you:
- Build **large or high-throughput** services where SQL tuning and explain plans matter
- Want ORM ergonomics, but refuse to lose the ability to write/own SQL
- Operate with **read replicas** and care about replication lag and routing rules
- Need safe defaults against “oops, loaded 10M rows” and N+1 regressions
- Prefer a model-centric approach (list/detail + relations) with predictable behavior

## When it may NOT be a good fit

litedbmodel may be a poor fit if you:
- Want a “fully abstracted” ORM that hides SQL entirely
- Prefer a query-builder DSL as the primary interface (rather than SQL/tuple conditions)
- Need database-agnostic portability for complex raw SQL (dialect differences are real)

## Non-goals

Non-goals are deliberate trade-offs to keep SQL predictable and operations safe.
litedbmodel is intentionally **not** trying to be a “do-everything” ORM.

- **100% database-agnostic SQL**: complex queries are expected to use real SQL, and SQL dialect differences are real.
- **Migrations as a built-in feature**: schema migrations are out of scope (use your preferred migration tool).
- **Hiding SQL behind a large abstraction layer**: we prioritize predictable SQL over a fully abstracted API.
- **Automatic eager-loading everywhere**: relations are lazy by default; performance characteristics should stay explicit and controllable.

---

## Installation

```bash
npm install litedbmodel reflect-metadata

# Plus your database driver:
npm install pg            # PostgreSQL
npm install mysql2        # MySQL
npm install better-sqlite3  # SQLite
```

### Connecting to MySQL 8

MySQL 8 authenticates with `caching_sha2_password` by default. Without TLS, `mysql2` 3.26.0 and later
rejects that connection unless you choose how the password is protected. Set one of these in `mysql2`,
which is passed to the `mysql2` driver as it is:

```typescript
DBModel.setConfig({
  driver: 'mysql',
  host: 'db.example.com',
  database: 'mydb',
  user: 'user',
  password: 'pass',
  mysql2: {
    ssl: { ca: readFileSync('ca.pem'), verifyIdentity: true },  // connect over TLS (recommended)
    // serverPublicKey: readFileSync('public_key.pem'),  // without TLS: the server's trusted RSA public key
    // allowPublicKeyRetrieval: true,  // without TLS: request the key from the server, unverified
  },
});
```

- `allowPublicKeyRetrieval` lets anyone on the network path substitute their own key and recover the
  password. Use it only on a network you trust, such as a local test server.
- `serverPublicKey` and `allowPublicKeyRetrieval` take effect with `mysql2` 3.26.0 or later. `mysql2` 3.25.x
  ignores both with a warning and requests the key from the server, so `serverPublicKey` does not pin it.

### TLS in the Go, Python, PHP and Rust runtimes

- PostgreSQL in Go, Python and PHP: the driver reads `PGSSLMODE`. With `require`, a connection the server
  does not encrypt fails.
- PostgreSQL in Rust: TLS is not supported. `sslmode=require` in the URL fails instead of connecting in plain text.
- MySQL in Go, PHP and Rust: the connection config has no TLS setting, and the traffic is not encrypted. In Go,
  `OpenMysql` takes a DSN with `tls=`.
- MySQL in Python: the connection config has no TLS setting, and the default of PyMySQL applies. PyMySQL 2.2.8
  encrypts when the server supports it, without verifying the certificate, and otherwise connects in plain text.

### PostgreSQL prepared statements

A PostgreSQL statement that repeats can run as a prepared statement, which PostgreSQL parses once per
connection.

| | By default | To change it |
|---|---|---|
| `DBModel` | prepares a statement from its second time | `preparedStatements: false` in the config |
| Generated code | does not prepare | `preparedStatements: true` in the config, or on a pool of your own |

```typescript
const execAsync = new PooledAsyncContext(pgConnectionPool(pool, { preparedStatements: true }));
```

Set `preparedStatements: false` when:

- a pooler does not allow prepared statements, such as PgBouncer in transaction mode without
  `max_prepared_statements`.
- you connect through Amazon RDS Proxy. A prepared statement pins the client to one database connection, so the
  proxy shares fewer of them.
- the application keeps running while you change a table. A statement prepared before `ALTER TABLE` fails with
  `cached plan must not change result type` until its connection closes.
- a statement takes lists of very different sizes. PostgreSQL may keep one plan for all of them.

### TypeScript configuration

Models work under **either** decorator protocol, with no other compiler setting required:

```jsonc
// TC39 standard decorators — the TypeScript 5 default, and what esbuild / tsx / vite / Next.js emit.
{ "compilerOptions": { "target": "ES2022" } }

// Legacy decorators — also supported.
{ "compilerOptions": { "target": "ES2022", "experimentalDecorators": true } }
```

`emitDecoratorMetadata` is **not** used and does not need to be enabled. Every column states its own
type through its `@column.*` family, so the same model source produces the same model whether it is
compiled by `tsc`, esbuild, `tsx` or `vite`.

One difference the compiler forces, on relations only: standard decorators reject a decorated
`declare` field (`TS1206`), so write `posts!: Promise<Post[]>` there; legacy decorators keep
`declare posts: Promise<Post[]>`.

### Code Generation (optional)

[**litedbmodel-gen**](https://www.npmjs.com/package/litedbmodel-gen) generates model column definitions from SQL DDL (`schema.sql`). Column definitions inside markers are auto-updated when the schema changes; hand-written code (relations, methods, exports) is preserved.

```bash
npm install -D litedbmodel-gen embedoc
npx embedoc init && npx litedbmodel-gen init
npx embedoc generate --datasource schema   # scaffold model files
npx embedoc build                          # sync column definitions
```

## Quick Start

```typescript
import 'reflect-metadata';
import { DBModel, model, column } from 'litedbmodel';

// 1. Define model
@model('users')
class UserModel extends DBModel {
  @column.number() id?: number;
  @column.text() name?: string;
  @column.text() email?: string;
  @column.boolean() is_active?: boolean;
}
export const User = UserModel.asModel();  // Adds type-safe column references

// 2. Configure database
DBModel.setConfig({
  host: 'localhost',
  database: 'mydb',
  user: 'user',
  password: 'pass',
  // driver: 'mysql',    // for MySQL
  // driver: 'sqlite',   // for SQLite (use database: './data.db')
});

// 3. CRUD operations: every write is inside a transaction
await DBModel.transaction(async () => {
  await User.create([
    [User.name, 'John'],
    [User.email, 'john@example.com'],
  ]);
  await User.update([[User.id, 1]], [[User.name, 'Jane']]);
  await User.delete([[User.is_active, false]]);
});

// Read operations
const users = await User.find([[User.is_active, true]]);
const john = await User.findOne([[User.email, 'john@example.com']]);

// With returning: true → get PkeyResult for re-fetching
const created = await DBModel.transaction(() => User.create([...], { returning: true }));
const [newUser] = await User.findById(created);
```

---

## Model Options

The `@model` decorator accepts optional configuration for default behaviors:

```typescript
@model('entries', {
  order: () => Entry.created_at.desc(),      // DEFAULT_ORDER
  filter: () => [[Entry.is_deleted, false]], // FIND_FILTER (auto-applied)
  select: 'id, title, created_at',           // SELECT_COLUMN
  updateTable: 'entries_writable',           // UPDATE_TABLE_NAME (for views)
})
class EntryModel extends DBModel {
  @column.number() id?: number;
  @column.text() title?: string;
  @column.datetime() created_at?: string;
  @column.boolean() is_deleted?: boolean;
}
export const Entry = EntryModel.asModel();
```

| Option | Type | Description |
|--------|------|-------------|
| `order` | `() => OrderSpec` | Default ORDER BY for `find()` |
| `filter` | `() => Conds` | WHERE conditions applied to every operation on the model's existing rows (see below) |
| `select` | `string` | Default SELECT columns |
| `updateTable` | `string` | Table name for INSERT/UPDATE |
| `group` | `() => Column \| string` | Default GROUP BY |

> **Note:** Options using model columns (`order`, `filter`, `group`) require lazy evaluation `() =>` because the model isn't fully defined when the decorator runs.

**`filter` applies to every operation that addresses existing rows** — `find`, `findOne`, `count`, `findById`, `update`, `delete`, `updateMany`, every relation load that targets the model, and the generated code of a declared read / update / delete / `updateMany` / `deleteMany` endpoint. It is ANDed after the operation's own conditions as one group (`… AND (<filter>)`). An `update` / `delete` still needs conditions of its own: the filter alone never selects the rows to write. It does not apply to `create` / `createMany` / upsert (no existing row is selected), to raw SQL (`query` / `execute`), or to the subquery of an `exists()` / `inSubquery()` condition. A MySQL `updateMany` endpoint declared with `returning` on a model with a `filter` is rejected when the code is generated.

Do not qualify the columns of a `filter` with the table name: `updateMany` and a composite-key `findById` alias the table, so they fail on a condition such as `entries.is_deleted = false`. Write the column alone, as `[Entry.is_deleted, false]` does.

---

## Column Decorators

### Declared Types

**A column states its own type.** The `@column.*` family is the single source of truth: it decides
both the TypeScript type you declare and the value `find()` gives back, on every toolchain and under
either decorator protocol. Nothing is inferred from the TypeScript type annotation.

| DB column type | Decorator | Declared TS type | Value `find()` returns |
|---|---|---|---|
| `TEXT` / `VARCHAR` / `CHAR` / `ENUM` | `@column.text()` | `string` | the driver string, uncast |
| `REAL` / `FLOAT` / `DOUBLE` | `@column.number()` | `number` | JS number (bc `float`) |
| `NUMERIC` / `DECIMAL` | `@column.decimal()` | `string` | the **exact decimal string** — a JS number destroys `NUMERIC(38,10)` |
| `MONEY` | `@column.text()` | `string` | the driver's money text (`$1.50`) |
| `BOOLEAN` | `@column.boolean()` | `boolean` | JS boolean |
| `INTEGER` / `BIGINT` / `SERIAL` … | `@column.bigint()` | `bigint` | a JS **bigint** — behavior-contracts' `int` value model (checked i64) |
| `TIMESTAMP` / `TIMESTAMPTZ` / `DATETIME` | `@column.datetime()` | `string` | the column's **own textual form**, never a TZ-shifted `Date` — with the offset when the column carries one (`timestamptz` → `2024-06-15 10:30:00+00`), without it when it does not (`timestamp` → `2024-06-15 10:30:00`) |
| `DATE` | `@column.date()` | `string` | `'YYYY-MM-DD'` — a calendar date has no timezone |
| `UUID` | `@column.uuid()` | `string` | the UUID string (adds `::uuid` casts on PostgreSQL) |
| `JSON` / `JSONB` | `@column.json<T>()` | `T` | parsed JSON |
| `TEXT[]` | `@column.stringArray()` | `string[]` | `string[]` |
| `INT[]` | `@column.intArray()` | `number[]` | `number[]` |
| `NUMERIC[]` | `@column.numericArray()` | `(number \| null)[]` | `(number \| null)[]` |
| `BOOLEAN[]` | `@column.booleanArray()` | `(boolean \| null)[]` | `(boolean \| null)[]` |
| `TIMESTAMP[]` | `@column.datetimeArray()` | `(string \| null)[]` | element-wise the same TZ-attached string `@column.datetime()` returns |
| `BYTEA` / `BLOB` / a vendor type | `@column.passthrough()` | `unknown` | the driver's value, uncast |
| anything else | `@column.custom(cast, serialize?)` | whatever `cast` returns | whatever `cast` returns |

Declare an array column as an array. The text a PostgreSQL array has when the column is declared as another type is not the
same in every language.

```typescript
@model('users')
class UserModel extends DBModel {
  @column.number({ primaryKey: true, autoIncrement: true }) id?: number;
  @column.text() name?: string;
  @column.text('mail_addr') email?: string;   // property `email`, column `mail_addr`
  @column.boolean() is_active?: boolean;
  @column.datetime() created_at?: string;     // reads back a string, so it is declared a string
  @column.date() birth_date?: string;         // 'YYYY-MM-DD'
  @column.bigint() large_id?: bigint;         // every integer width — bc's `int`
}
```

**An integer column is one type at every width.** behavior-contracts has a single integer type — `int`,
a JS `bigint` on the TS plane, checked i64 — and the drivers are configured to produce exactly that
(`configurePgDeboxTypeParsers`, `mysqlDeboxPoolOptions`, better-sqlite3 `safeIntegers`). A `SMALLINT`
and a `BIGINT` therefore read back the same way, and no value is ever rounded on the way in.

`JSON.stringify` refuses a `bigint` — that is JavaScript, not this library. Convert at the boundary:

```ts
JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
```

Writes accept the natural JS value: `[[User.created_at, new Date()]]` serializes a `Date`, and
`[[User.large_id, 9007199254740993n]]` a `bigint`. Dates read back as strings so a row compares
without a timezone shift.

SQLite is the exception to the decimal row: it stores no fixed-precision type, so the value is already rounded
to a number before litedbmodel sees it, and `find()` returns the text of that number (`500.00` reads `"500"`).

Parse a datetime when you need a `Date`: `new Date(user.created_at)`. PostgreSQL returns
`2024-06-15 10:30:00+00` — a space, not a `T`; `new Date()` accepts that form as-is. Do not "repair"
it into `2024-06-15T10:30:00+00`, which is an `Invalid Date` (a `T` form needs `+00:00`).

A string from a column with **no** timezone (`timestamp`, MySQL `datetime`) has no offset to parse, so
`new Date()` reads it as LOCAL time. Declare the column `timestamptz` when the value is an instant —
that is a schema decision no client-side conversion can substitute for.

### Values in generated code

`find()` returns the values of the table above. The code generated from declared endpoints returns the values
below, in every language.

| Declared type | Returned as | PostgreSQL | MySQL | SQLite |
|---|---|---|---|---|
| `INTEGER`, `BIGINT`, `SERIAL` … | an integer (`bigint` in TypeScript, `int64` in Go, `i64` in Rust) | `9223372036854775807` | the same; a `BIGINT UNSIGNED` above that fails | the same |
| `REAL`, `FLOAT`, `DOUBLE` | a float | `1.1` | `1.1`; see `FLOAT` below | `1.1` |
| `NUMERIC`, `DECIMAL` | a string | `"500.00"` | `"500.00"` | the stored number: `500.00` reads `"500"`, `12.50` reads `"12.5"` |
| `MONEY` | a string | `"$1,234.50"` | – | – |
| `BOOLEAN`, MySQL `TINYINT(1)` declared as a boolean | a boolean | `true` | `true`; every number but 0 is `true` | the same as MySQL |
| `TEXT`, `VARCHAR`, `UUID`, `ENUM` | a string | the text | the text | the text |
| `CHAR(5)` | a string | padded: `"ab   "` | not padded: `"ab"` | the text |
| `DATE` | a string | `"2026-06-01"`, `"infinity"`, `"0044-03-15 BC"` | `"2026-06-01"` | the stored text |
| `TIMESTAMP`, MySQL `DATETIME` | a string without an offset | `"2026-06-01 04:30:00.5"` | the digits the column declares: `DATETIME(6)` → `"2026-06-01 04:30:00.500000"` | the stored text |
| `TIMESTAMPTZ` | a string with the offset of the session's time zone | `"2026-06-01 04:30:00.5+00"`, or `"2026-06-01 13:30:00.5+09"` in a Tokyo session | – | the stored text |
| `TIME` | a string | `"08:05:00.25"` | `"08:05:00"`, `"-01:00:00"`, `"100:05:00"` | the stored text |
| `INTERVAL` | a string | `"1 day 02:00:00"`, `"1 mon"` | – | – |
| `JSON`, `JSONB` | the JSON **text**, not a parsed value | `"{\"a\": 1}"`; a JSON `null` is `"null"` | the same | the stored text; a bare number reads as with `DECIMAL` |
| `TEXT[]`, `INT[]` … | a list of the element's type | `["a", "b,c"]` | – | – |

A SQL `NULL` is `null` (`nil`, `None`). A value of another type than the declared one fails with
`TYPE_MISMATCH`. What differs in spite of the table:

- **MySQL `FLOAT` with more than 6 digits.** MySQL writes a `FLOAT` as text with 6 digits, so TypeScript,
  Python and PHP read `16777216` as `16777200`. Go and Rust read `16777216`. Declare the column `DOUBLE` or `DECIMAL`
  when you need the digits.
- **MySQL `DECIMAL` with 36 digits or more before the point.** A list of values (`in`) does not find such a value, and
  `updateMany` does not update the row it is the key of. No error is raised. Look for it with `=`, or update it, one value at a time.
- **MySQL `BIT`, `YEAR` and `BINARY` columns.** Reading one fails in some languages: a `BIT` in all but PHP, a `YEAR` declared as
  an integer in PHP, a `BINARY` declared as text in TypeScript and Rust. Convert it in SQL of your own, which reads the same in
  every language: `CAST(flags AS UNSIGNED)`, `CAST(year AS UNSIGNED)`, and `CAST(code AS CHAR)` for a `BINARY` that holds text.
- **Two batch writes on PostgreSQL that fail.** An integer of more than 64 bits in a column declared `BIGINT`, in TypeScript and
  Python: declare the `NUMERIC` column as `NUMERIC`. A list of `MONEY` values in Go: write one row at a time.
- **PostgreSQL `CHAR(n)` as a key in `DBModel`.** A value read from the column has trailing blanks up to `n`. `updateMany` does not
  update the row such a value is the key of: trim it first. A relation keyed by the column, on either side, does not load the rows of
  such a value: declare the key `VARCHAR` or `TEXT`. No error is raised. A generated module needs no trim, and loads those rows when
  both keys are `CHAR(n)` of one length.
- **A whole float in a MySQL expression you write yourself.** TypeScript, Go and PHP send `2.0` as `2`, so
  `? / 3` is a decimal division (`0.6667`); Python and Rust send a float (`0.6666666666666666`). Write the constant as a
  float, `? / 3E0`, to get the same result everywhere. A value written to a column is the same in every language.
- **Booleans in a list bound on MySQL.** The list is bound as JSON. TypeScript and Rust write its booleans as `1` / `0`,
  the others as `true` / `false`. Generated code declares the type of the elements, so its result is the same;
  it matters only in SQL of your own that reads the elements without a type.
- **`SUM` and `AVG`.** A database widens the result: `SUM` of a PostgreSQL `BIGINT`, a MySQL `SUM` of integers,
  and `AVG` of integers on both are a `NUMERIC` / `DECIMAL`. Declare the result as a string (`"10"`); declared as
  an integer or a float it fails with `TYPE_MISMATCH`. To get an integer, cast it in the SQL: `SUM(x)::bigint`,
  `CAST(SUM(x) AS SIGNED)`.
- **A `NULL` inside a PostgreSQL array** fails with `TYPE_MISMATCH`: a declared type has no nullable element. An
  array column that is itself `NULL` is `null`.
- **Very large and very small floats on SQLite in TypeScript.** With better-sqlite3 11 (SQLite 3.49), a batch write can change
  the last digit of a number of about 1e118 or more, or of about 1e-83 or less.
- **SQLite dates in Go.** The driver parses the text of a column declared `DATE`, `DATETIME` or `TIMESTAMP`, so
  `2026-06-01T04:30:00Z` reads as `2026-06-01 04:30:00` (UTC, with no trailing zeros in the fraction).

A connection you create yourself and pass to a runtime converts values as you configured it. The functions that
open a connection for you apply the settings the table needs. For your own connection:

| Language | Connection | What to know |
|---|---|---|
| TypeScript | a `pg` pool | Call `configurePgDeboxTypeParsers(pg.types)` (from `litedbmodel/scp`) once before you create it. Without it a `BIGINT` or a date fails with `TYPE_MISMATCH`. |
| TypeScript | a `mysql2/promise` pool | Create it with the options `mysqlDeboxPoolOptions` (from `litedbmodel/scp`). Without them a date is a `Date` and fails with `TYPE_MISMATCH`. |
| Go | a `*sql.DB` of `sql.Open("mysql", …)` | A write with `RETURNING` fails; `OpenMysql` opens a connection that supports it. The rows affected by an `UPDATE` do not include the ones that already had the values, unless the DSN has `clientFoundRows=true`. |
| Go | a `*sql.DB` of `sql.Open("pgx", …)` | A `TIMESTAMPTZ` is returned in UTC, not in the session's time zone. `OpenPostgres` returns the server's text. |
| Python | a `sqlite3` connection | A write runs in the transaction you started with `conn.execute("BEGIN")`, or inside `transaction()`; `with conn:` alone starts none. See [python/README.md](./python/README.md). |
| PHP | a `\PDO` | A write runs in the transaction you started with `beginTransaction()`, or inside `transaction()`. On SQLite, PHP 8.3 and older do not see one started with `exec('BEGIN')`. See [php/README.md](./php/README.md), also for the attributes that matter, mostly on MySQL. |

A `createMany` or `updateMany` generated for PostgreSQL takes one list for each column. Give them the same length: PostgreSQL
puts `NULL` where one is shorter.

### Column Options

Every family takes the same argument: a column name, or an options object.

```typescript
@column.text('db_column_name') prop?: string;         // Custom column name (string shorthand)
@column.text({ columnName: 'db_col' }) prop?: string; // Custom column name (object form)
@column.number({ primaryKey: true }) id?: number;     // Mark as primary key
@column.number({ primaryKey: true, columnName: 'user_id' }) id?: number; // Both options
@column.number({ primaryKey: true, autoIncrement: true }) id?: number;   // Server-assigned key
```

| Option | Type | Description |
|--------|------|-------------|
| `columnName` | `string` | Database column name (defaults to property name) |
| `primaryKey` | `boolean` | Mark as part of primary key (for `getPkey()`) |
| `autoIncrement` | `boolean` | The server assigns the value (`AUTO_INCREMENT` / `SERIAL` / `IDENTITY`) — a write does not supply it |

A model that declares no primary key is treated as having an auto-increment `id`. Declare the key
whenever that is not true: on MySQL, which has no native `RETURNING`, a `returning` write recovers
the rows it wrote from the declared key — for a server-assigned key, from the first id the insert was
given, checked against the number of rows it wrote (never by assuming the ids are consecutive), and for
a UUID, a client-supplied, or a composite key, by the values the write itself bound, compared in the
key column's own type.

### Date vs DateTime: Important Distinction

Databases distinguish date-only from datetime columns, and so do the decorators. Both read back as a
string, but a different one — pick the family that matches the column:

```typescript
// ✅ Correct usage
@column.datetime() updated_at?: string;   // TIMESTAMP column → '2024-06-15 10:30:00+00'
@column.date() settlement_date?: string;  // DATE column      → '2024-06-15'

// ❌ Wrong: a DATE column read through the datetime family carries a time that is not in the column
@column.datetime() settlement_date?: string;
```

**Serialization behavior on write** (PostgreSQL):
- `@column.datetime()` → ISO 8601 UTC: `2024-06-15T10:30:00.000Z`
- `@column.date()` → date string: `2024-06-15`

### Date Utility Functions

`formatLocalDate` and `formatUTCDate` convert a `Date` object to a `YYYY-MM-DD` string. Use these when constructing date values for queries or conditions:

```typescript
import { formatLocalDate, formatUTCDate } from 'litedbmodel';

// Format using local timezone (matches @column.date() behavior)
formatLocalDate(new Date());  // '2024-06-15' (in local timezone)

// Format using UTC
formatUTCDate(new Date());    // '2024-06-15' (in UTC)

// Typical use: query with today's local date
const today = formatLocalDate(new Date());
const meals = await Meal.find([Meal.date, today]);
```

---

## CRUD Operations

### PkeyResult Type

Write operations can optionally return a `PkeyResult` object:

```typescript
interface PkeyResult {
  key: Column[];       // Key column(s) used to identify rows
  values: unknown[][]; // 2D array of key values
}

// Single PK example
{ key: [User.id], values: [[1], [2], [3]] }

// Composite PK example
{ key: [TenantUser.tenant_id, TenantUser.id], values: [[1, 100], [1, 101]] }
```

**Default behavior:** `returning: false` — returns `null` for better performance.  
**With `returning: true`:** Returns `PkeyResult` with affected primary keys.

> **Note:** `PkeyResult.key` always contains primary key column(s), regardless of `keyColumns` used in `updateMany`.

Every write needs an open transaction: the examples below run inside `DBModel.transaction()`.

### create / createMany

```typescript
// Default: returns null (no RETURNING)
await User.create([
  [User.name, 'John'],
  [User.email, 'john@example.com'],
]);

// With returning: true → returns PkeyResult
const result = await User.create([
  [User.name, 'John'],
  [User.email, 'john@example.com'],
], { returning: true });
// result: { key: [User.id], values: [[1]] }

// Multiple records
const result = await User.createMany([
  [[User.name, 'John'], [User.email, 'john@example.com']],
  [[User.name, 'Jane'], [User.email, 'jane@example.com']],
], { returning: true });
// result: { key: [User.id], values: [[1], [2]] }

// Fetch created records if needed
const [user] = await User.findById(result);
```

### update / updateMany

```typescript
// Default: returns null (no RETURNING)
await User.update(
  [[User.status, 'pending']],        // conditions
  [[User.status, 'active']],         // values
);

// With returning: true → returns PkeyResult
const result = await User.update(
  [[User.status, 'pending']],
  [[User.status, 'active']],
  { returning: true }
);
// result: { key: [User.id], values: [[1], [2], [3]] }

// Bulk update with different values per row
const result = await User.updateMany([
  [[User.id, 1], [User.name, 'John'], [User.email, 'john@example.com']],
  [[User.id, 2], [User.name, 'Jane'], [User.email, 'jane@example.com']],
], { keyColumns: [User.id], returning: true });
// result: { key: [User.id], values: [[1], [2]] }

// Fetch updated records if needed
const users = await User.findById(result);
```

**Generated SQL for updateMany:**

| Database | SQL |
|----------|-----|
| PostgreSQL | `UPDATE ... FROM UNNEST($1::int[], $2::text[], ...) AS v(...) WHERE t.id = v.id` |
| MySQL 8.0.19+ | `UPDATE ... JOIN (VALUES ROW(?, ?, ?), ...) AS v(...) ON ... SET ...` |
| SQLite 3.33+ | `WITH v(...) AS (VALUES (...), ...) UPDATE ... FROM v WHERE ...` |

### delete

```typescript
// Default: returns null (no RETURNING)
await User.delete([[User.is_active, false]]);

// With returning: true → returns PkeyResult
const result = await User.delete([[User.is_active, false]], { returning: true });
// result: { key: [User.id], values: [[4], [5]] }
```

### findById

Fetch records by primary key. Accepts `PkeyResult` format for efficient batch loading:

```typescript
// Single record
const [user] = await User.findById({ values: [[1]] });

// Multiple records
const users = await User.findById({ values: [[1], [2], [3]] });

// Composite PK
const [entry] = await TenantUser.findById({
  values: [[1, 100]]  // [tenant_id, id]
});

// Use with update/delete result
const result = await User.update(...);
const users = await User.findById(result);
```

**Generated SQL:**

| Database | Single PK | Composite PK |
|----------|-----------|--------------|
| PostgreSQL | `WHERE id = ANY($1::int[])` | `WHERE (col1, col2) IN (SELECT * FROM UNNEST(...))` |
| MySQL | `WHERE id IN (?, ?, ?)` | `JOIN (VALUES ROW(...), ...) AS v ON ...` |
| SQLite | `WHERE id IN (?, ?, ?)` | `WITH v AS (VALUES ...) ... JOIN v ON ...` |

### Upsert (ON CONFLICT)

```typescript
// Insert or ignore
await User.create(
  [[User.name, 'John'], [User.email, 'john@example.com']],
  { onConflict: User.email, onConflictIgnore: true }
);

// Insert or update
await User.create(
  [[User.name, 'John'], [User.email, 'john@example.com']],
  { onConflict: User.email, onConflictUpdate: [User.name] }
);

// Composite unique key
await UserPref.create(
  [[UserPref.user_id, 1], [UserPref.key, 'theme'], [UserPref.value, 'dark']],
  { onConflict: [UserPref.user_id, UserPref.key], onConflictUpdate: [UserPref.value] }
);
```

### Behavior Notes

#### PkeyResult Semantics

| Aspect | Behavior |
|--------|----------|
| **Order** | Matches database `RETURNING` order (not guaranteed across DBs; `findById(result)` order is also unspecified) |
| **update result** | Contains PKs of **matched rows** (rows matching WHERE condition, regardless of whether values actually changed) |
| **delete result** | Contains PKs of **deleted rows** |
| **Duplicates** | No duplicates (each row appears once; MySQL pre-SELECT uses `DISTINCT`) |
| **Empty result** | `{ key: [...], values: [] }` when no rows affected (not `null`) |

> **Note:** For MySQL (no `RETURNING`), when `returning: true`, the write and the statements that
> recover its rows run in one transaction (the caller's, or one opened for them), so the result lists
> exactly the rows this call wrote:
> - `update`/`delete`: the matching rows are locked (`SELECT … FOR UPDATE`) and their PKs taken before
>   the write; `delete` also checks that it removed exactly those rows. A row another session changes or
>   removes at the same time is not reported as written by this call.
> - `updateMany`: the PKs are read by the same key tuples the update matched.
> - Insert-or-ignore (`onConflictAction: 'ignore'`): a skipped duplicate returns no row.
> - When `returning: false` (default): Single query, returns `null`

#### Batch Limits

`createMany` and `updateMany` do **not** auto-split large batches. Users are responsible for chunking:

```typescript
// Recommended: chunk large batches (DB-dependent limits)
const BATCH_SIZE = 1000;  // Adjust based on your DB and row size
for (let i = 0; i < rows.length; i += BATCH_SIZE) {
  const chunk = rows.slice(i, i + BATCH_SIZE);
  await User.updateMany(chunk, { keyColumns: [User.id] });
}
```

| Database | Practical Limits |
|----------|------------------|
| PostgreSQL | ~32,767 parameters per query |
| MySQL | `max_allowed_packet` (default 64MB), ~65,535 placeholders |
| SQLite | 999 variables (compile-time `SQLITE_MAX_VARIABLE_NUMBER`) |

#### updateMany keyColumns Contract

| Requirement | Description |
|-------------|-------------|
| **Must be unique** | `keyColumns` must uniquely identify rows (primary key or unique constraint) |
| **Must exist in rows** | Every row must include all `keyColumns` |
| **Non-key columns** | Columns not in `keyColumns` become `SET` clause values |

```typescript
// ✅ Valid: keyColumns is primary key
await User.updateMany([
  [[User.id, 1], [User.name, 'John']],
], { keyColumns: [User.id] });

// ✅ Valid: keyColumns is unique constraint
await User.updateMany([
  [[User.email, 'john@example.com'], [User.name, 'John']],
], { keyColumns: [User.email] });  // If email has UNIQUE constraint

// ❌ Invalid: keyColumns missing from row
await User.updateMany([
  [[User.name, 'John']],  // Missing User.id!
], { keyColumns: [User.id] });
```

---

## Type-Safe Conditions

### Column Tuples (recommended for equality/simple conditions)

The simplest and most type-safe form. The value type is validated at compile time:

```typescript
await User.find([
  [User.status, 'active'],           // status = 'active'
  [User.is_active, true],            // is_active = TRUE
]);
await User.find([[User.email, 'john@example.com']]);
```

### `sql` Tagged Template (for operators, LIKE, BETWEEN, IS NULL, etc.)

Use the `sql` tagged template for conditions that need operators. The `sql` tag extracts the Column reference, producing a type-safe fragment.
See [sql Tagged Template Literal](./docs/sql-tagged-template.md) for full reference.

```typescript
import { sql } from 'litedbmodel';

await User.find([
  [sql`${User.age} > ?`, 18],                          // age > 18
  [sql`${User.age} BETWEEN ? AND ?`, [18, 65]],        // age BETWEEN 18 AND 65
  [sql`${User.name} LIKE ?`, '%test%'],                 // name LIKE '%test%'
  [sql`${User.status} IN (?)`, ['active', 'pending']],  // status IN ('active', 'pending')
  sql`${User.deleted_at} IS NULL`,                       // deleted_at IS NULL (no value needed)
]);
```

Values can also be embedded directly in the template. The `sql` tag automatically extracts them as parameterized values:

```typescript
await User.find([
  sql`${User.age} > ${18}`,
  sql`${User.name} LIKE ${'%test%'}`,
  sql`${User.deleted_at} IS NULL`,
]);
```

To search for text that may hold `%`, `_` or `\`, escape it with `makeLikeString`. PostgreSQL and MySQL escape
with `\` by default; SQLite has no default, so name the escape character there:

```typescript
await User.find([[sql`${User.name} LIKE ?`, User.makeLikeString(text)]]);               // PostgreSQL, MySQL
await User.find([[sql`${User.name} LIKE ? ESCAPE '\\'`, User.makeLikeString(text)]]);   // SQLite
```

A `?` in the text is a placeholder unless it is inside a string, a quoted name or a comment. The PostgreSQL
JSONB operators `?`, `?|` and `?&` cannot be told apart from one, so call their functions instead:
`jsonb_exists(col, ?)`, `jsonb_exists_any(col, ?)`, `jsonb_exists_all(col, ?)`.

### OR Conditions and ORDER BY

```typescript
await User.find([
  [User.is_active, true],
  User.or(
    [[User.role, 'admin']],
    [[User.role, 'moderator']],
  ),
], { order: User.created_at.desc() });
```

> **ESLint Plugin:** Use `litedbmodel/eslint-plugin` to catch mistakes that TypeScript cannot:
> - Wrong model columns (e.g., `User.find([[Post.id, 1]])`)
> - Hardcoded column names instead of `${Model.column}`
> - The wrong relation declaration for your decorator protocol (`declare` vs `!`)

---

## Subquery Conditions

IN/NOT IN and EXISTS/NOT EXISTS subqueries with composite key support.
Key pairs use the same format as relation decorators: `[[parentCol, targetCol], ...]`

```typescript
import { parentRef } from 'litedbmodel';

// IN subquery - key pairs: [[parentCol, targetCol]]
await User.find([
  User.inSubquery([[User.id, Order.user_id]], [
    [Order.status, 'paid']
  ])
]);
// → WHERE users.id IN (SELECT orders.user_id FROM orders WHERE orders.status = 'paid')

// Composite key IN subquery
await User.find([
  User.inSubquery([
    [User.id, Order.user_id],
    [User.group_id, Order.group_id],
  ], [[Order.status, 'active']])
]);
// → WHERE (users.id, users.group_id) IN (SELECT orders.user_id, orders.group_id FROM orders WHERE orders.status = 'active')

// NOT IN subquery
await User.find([
  User.notInSubquery([[User.id, BannedUser.user_id]])
]);
// → WHERE users.id NOT IN (SELECT banned_users.user_id FROM banned_users)

// Correlated subquery with parentRef
await User.find([
  User.inSubquery([[User.id, Order.user_id]], [
    [Order.tenant_id, parentRef(User.tenant_id)],
    [Order.status, 'completed']
  ])
]);
// → WHERE users.id IN (SELECT orders.user_id FROM orders WHERE orders.tenant_id = users.tenant_id AND orders.status = 'completed')

// EXISTS subquery (conditions determine target table)
await User.find([
  [User.is_active, true],
  User.exists([
    [Order.user_id, parentRef(User.id)]
  ])
]);
// → WHERE is_active = TRUE AND EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id)

// NOT EXISTS subquery
await User.find([
  User.notExists([
    [Complaint.user_id, parentRef(User.id)]
  ])
]);
// → WHERE NOT EXISTS (SELECT 1 FROM complaints WHERE complaints.user_id = users.id)
```

---

## Declarative SKIP Pattern

Conditional fields without if-statements (the writes run inside `DBModel.transaction()`):

```typescript
import { SKIP } from 'litedbmodel';

// ❌ Imperative
const updates = [];
if (body.name !== undefined) updates.push([User.name, body.name]);
if (body.email !== undefined) updates.push([User.email, body.email]);
await User.update([[User.id, id]], updates);

// ✅ Declarative with SKIP
await User.update([[User.id, id]], [
  [User.name, body.name ?? SKIP],
  [User.email, body.email ?? SKIP],
  [User.updated_at, new Date()],
]);
```

Works for conditions too:

```typescript
await User.find([
  [User.deleted, false],
  query.name ? [sql`${User.name} LIKE ?`, `%${query.name}%`] : SKIP,
  [User.status, query.status ?? SKIP],
]);
```

**SKIP Behavior by Operation**:

| Operation | SKIP Behavior |
|-----------|---------------|
| `find` / `findOne` / `count` | Condition excluded from WHERE |
| `create` | Column excluded from INSERT → DB DEFAULT applied |
| `update` | Column excluded from UPDATE → existing value retained |
| `createMany` | Column excluded → DB DEFAULT applied |
| `updateMany` | Column excluded → existing value retained |

An `undefined` value is treated as `SKIP` in `create`, `createMany`, `update` and `updateMany`: a column given no
value is not written. Pass `null` to write NULL. (In the 1.2 line, `undefined` may write NULL.) In a condition,
`undefined` matches no row; use `SKIP` to leave the condition out.

```typescript
// createMany - SKIPped columns get DEFAULT value
await User.createMany([
  [[User.name, 'John'], [User.email, 'john@test.com']],
  [[User.name, 'Jane'], [User.email, SKIP]],  // email = DEFAULT
]);

// updateMany - SKIPped columns unchanged
await User.updateMany([
  [[User.id, 1], [User.email, 'new@test.com'], [User.status, SKIP]],  // status unchanged
  [[User.id, 2], [User.email, SKIP], [User.status, 'active']],       // email unchanged
], { keyColumns: User.id });
```

**Batch SQL Strategy by Database**:

| Database | createMany | updateMany |
|----------|------------|------------|
| PostgreSQL | Grouped `UNNEST` INSERT per SKIP pattern | `UNNEST` + `CASE WHEN skip_flag` |
| MySQL | Grouped `VALUES ROW` INSERT per SKIP pattern | `JOIN VALUES ROW` + `IF(skip_flag)` |
| SQLite | Grouped `VALUES` INSERT per SKIP pattern | `CASE WHEN key=? THEN col ELSE ?` |

Records with the same SKIP pattern are batched together for efficient INSERT. Each database uses native batch syntax while ensuring SKIPped columns receive DEFAULT values (createMany) or retain existing values (updateMany).

> **Note on `createMany` with SKIP:** `createMany` groups records by their SKIP pattern and issues a separate INSERT per group, because SQL does not allow mixing `DEFAULT` with array-based bulk insert (`UNNEST`). `updateMany` does not have this limitation — it handles SKIP in a single query using boolean flags. For best performance with `createMany`, prefer providing explicit values for all columns instead of using SKIP.

---

## Relation Decorators

Define relations declaratively with type-safe decorators:

```typescript
import { DBModel, model, column, hasMany, belongsTo, hasOne } from 'litedbmodel';

@model('users')
class UserModel extends DBModel {
  @column.number() id?: number;
  @column.text() name?: string;

  // Legacy decorators: declare a relation with 'declare' (not '!'), so TypeScript emits no instance
  // field to shadow the getter. Standard decorators reject a decorated 'declare' field (TS1206) —
  // write `posts!: Promise<Post[]>` there; the library removes the shadowing field itself.
  @hasMany(() => [User.id, Post.author_id])
  declare posts: Promise<Post[]>;

  @hasOne(() => [User.id, UserProfile.user_id])
  declare profile: Promise<UserProfile | null>;
}
export const User = UserModel.asModel();

@model('posts')
class PostModel extends DBModel {
  @column.number() id?: number;
  @column.number() author_id?: number;
  @column.text() title?: string;

  @belongsTo(() => [Post.author_id, User.id])
  declare author: Promise<User | null>;

  @hasMany(() => [Post.id, Comment.post_id])
  declare comments: Promise<Comment[]>;
}
export const Post = PostModel.asModel();

// Usage
const post = await Post.findOne([[Post.id, 1]]);
const author = await post.author;       // Lazy loaded
const comments = await post.comments;   // Lazy loaded
```

> **Important — the relation declaration depends on your decorator protocol:**
>
> - **Legacy decorators**: write `declare posts: Promise<Post[]>`. A field written `posts!: …` emits a
>   class field that shadows the prototype getter, and the relation reads back as `undefined`.
> - **Standard (TC39) decorators**: write `posts!: Promise<Post[]>`. A decorated `declare` field does
>   not compile (`TS1206`), and litedbmodel removes the shadowing field itself.
>
> `litedbmodel/eslint-plugin` enforces whichever applies. It reads `experimentalDecorators` from your
> TypeScript program when type-aware linting is on; otherwise set it explicitly:
> `"litedbmodel/require-declare-for-relations": ["error", { "decorators": "standard" }]`.

### With Options (order, where, limit)

```typescript
@hasMany(() => [User.id, Post.author_id], {
  order: () => Post.created_at.desc(),
  where: () => [[Post.is_deleted, false]],
})
declare activePosts: Promise<Post[]>;

// Per-parent limit - fetch only N records per parent key
@hasMany(() => [User.id, Post.author_id], {
  limit: 5,
  order: () => Post.created_at.desc(),
})
declare recentPosts: Promise<Post[]>;  // Each user gets their 5 most recent posts
```

The `limit` option applies SQL-level limiting **per parent key** during batch loading:
- **PostgreSQL**: Uses `LATERAL JOIN` for efficient per-group limiting
- **MySQL/SQLite**: Uses `ROW_NUMBER() OVER (PARTITION BY ...)` window function

This is more efficient than fetching all records and filtering in application code.

> **Important:** Always use `order` with `limit`. Without ordering, the "which N records" is non-deterministic and may vary between queries.

### Composite Key Relations

```typescript
@model('tenant_posts')
class TenantPostModel extends DBModel {
  @column.number({ primaryKey: true }) tenant_id?: number;
  @column.number({ primaryKey: true }) id?: number;
  @column.number() author_id?: number;

  @belongsTo(() => [
    [TenantPost.tenant_id, TenantUser.tenant_id],
    [TenantPost.author_id, TenantUser.id],
  ])
  declare author: Promise<TenantUser | null>;
}
```

Declare the two columns of a key with the same type. In the generated code a number or boolean key matched against a text column may find no rows, or fail; `emitBehaviorModule` warns of such a relation. Where a fractional number is matched against its text (`1.5` and `'1.5'`), this holds from 0.0001 up to 1e15 and up to 15 significant digits.

### Transparent N+1 Prevention

When `find()` returns multiple records, batch loading is **automatic** — no eager loading specification needed:

```typescript
const users = await User.find([]);  // Auto batch context created

for (const user of users) {
  const posts = await user.posts;   // First access batch loads ALL users' posts
}
// Total: 2 queries instead of N+1!
```

Write natural code (`await user.posts`); litedbmodel handles the optimization.

---

## Query Limits (Safety Guards)

Prevent accidental loading of too many records with configurable hardLimits:

```typescript
// Global configuration
DBModel.setConfig(config, {
  findHardLimit: 1000,       // find() throws if > 1000 records
  hasManyHardLimit: 10000,   // hasMany throws if > 10000 records total (batch)
});

// Or update later
DBModel.setLimitConfig({ findHardLimit: 500, hasManyHardLimit: 5000 });
```

When limits are exceeded, `LimitExceededError` is thrown:

```typescript
import { LimitExceededError } from 'litedbmodel';

try {
  const users = await User.find([]);  // May throw if too many records
} catch (e) {
  if (e instanceof LimitExceededError) {
    console.log(`Limit ${e.limit} exceeded: got ${e.actualCount} records`);
  }
}
```

**Per-relation hardLimit override:**

You can override the global `hasManyHardLimit` for specific relations:

```typescript
@hasMany(() => [User.id, Post.author_id], {
  hardLimit: 500,   // Override global hasManyHardLimit for this relation
})
declare posts: Promise<Post[]>;

@hasMany(() => [User.id, Log.user_id], {
  hardLimit: null,  // Disable limit check for this relation
})
declare logs: Promise<Log[]>;
```

> **Note:** `findHardLimit` and `hasManyHardLimit` are safety guards implemented as `LIMIT N+1` at SQL level. If the result exceeds the limit, it throws immediately — this minimizes data transfer while detecting overflow. For explicit SQL-level limiting (e.g., "N records per parent"), use the `limit` option described in [With Options](#with-options-order-where-limit).

---

## Transactions

```typescript
// Basic
await DBModel.transaction(async () => {
  const user = await User.findOne([[User.id, 1]]);
  await Account.update([[Account.user_id, user.id]], [[Account.balance, 100]]);
});

// With return value
const user = await DBModel.transaction(async () => {
  return await User.create([[User.name, 'Alice']]);
});

// Auto-retry on deadlock
await DBModel.transaction(
  async () => { /* ... */ },
  { retryOnError: true, retryLimit: 3 }
);

// Preview mode (rollback after execution)
await DBModel.transaction(
  async () => { /* ... */ },
  { rollbackOnly: true }
);
```

### Retry on connection errors

- Inside `transaction()` (with the default `retryOnError: true`), a connection error or a deadlock /
  serialization failure retries the whole `func` on a new connection, up to `retryLimit` times. A
  connection error during COMMIT is not retried, because the outcome is unknown; it is thrown. (On an
  acquired `connection`, see below.)
- Outside a transaction, only a statement that is certainly read-only is retried, and only that one
  statement is re-sent. A `SELECT` that calls a function (including `COUNT(*)`), a `SELECT` with
  `FOR UPDATE`, `FOR SHARE` or `INTO`, a text with a comment, and a text of two statements are never re-sent. Writes
  are never re-sent.
- Run a `SELECT` that writes through a view or an operator inside `transaction()`: the text does not show that it writes, so it is
  re-sent. To have a function call that writes retried, run it inside `transaction()` too.
- A retry after a connection error runs only on a connection that passes a check. After a failover or
  a database restart the pool can still hold dead connections, so each connection taken for the retry
  is first sent `SELECT 1`; one that fails it is closed (not returned to the pool) and another is
  taken, up to `retryLimit` connections (for a read re-sent outside a transaction, the default
  `retryLimit`, 3). If none passes, that attempt fails with the check's error, and `transaction()`
  retries again while attempts remain. The first attempt, and a retry after a deadlock or a
  serialization failure, take a connection without the check. The check shows only that the connection
  works, not whether the failed statement ran on the server, so a function-calling `SELECT` is still
  never re-sent on its own, and a connection error during COMMIT is still thrown.
- A PostgreSQL backend ended by the server (`pg_terminate_backend`, a shutdown or a failover; SQLSTATE
  `57P01`) counts as a connection error and is retried the same way.

### The first read after a lost connection

What the first read outside a transaction does when the server has closed the connections of the pool while they were not
in use (a restart, a failover, an idle limit, a `KILL`):

| | PostgreSQL | MySQL |
|---|---|---|
| TypeScript, `DBModel` | reconnects | reconnects |
| TypeScript, generated code | reconnects | reconnects |
| Go | reconnects; fails once if the connection was used within the last second | reconnects |
| Python | fails once | fails once |
| PHP | fails until the next `transaction()` | fails until the next `transaction()` |
| Rust | reconnects; a `blocking` function can fail once within a second of the close | fails once |

- **Fails once**: the read that finds a closed connection fails, and that connection is dropped. A pool that holds several
  of them can fail once for each. `transaction()` retries by itself.
- **PHP**: `transaction()` replaces a connection of `setConfig()`. A `\PDO` of your own is not replaced: open a new one.
- **`idleTimeoutMillis`** (default 10 seconds) closes a connection that nobody has used for that long, so a server's idle
  limit above it is not reached. It has no effect with PHP. TypeScript on MySQL closes idle connections only when you give it.
- When the close does not reach the application (a network or a load balancer that drops connections silently), the first
  read can fail in every language, also after a wait. `DBModel` sends such a read once more ([above](#retry-on-connection-errors)).

### Overlapping transactions on SQLite

SQLite runs on one connection. Transactions that overlap run one after the other, and a statement outside
them waits until the open transaction ends. A wait longer than `timeout` (seconds, default 30) is an error,
so do not wait inside a transaction for work that needs the connection outside it.

### Transactions on an acquired connection

`transaction()` takes a new writer connection each time it is not nested. To take connections in the
same order in every process (for example, across two databases whose transactions are nested in
opposite directions), acquire the connection first and pass it as `connection`:

```typescript
const conn = await DbA.acquireConnection();   // the writer connection transaction() would take
try {
  await DbB.transaction(async () => {
    await DbA.transaction(async () => { /* runs on conn */ }, { connection: conn });
  });
} finally {
  conn.release();   // safe to call twice; release(error) destroys the connection instead of pooling it
}
```

- With `connection`, `transaction()` does not take a connection and does not release it after
  COMMIT or ROLLBACK. The caller that acquired it releases it.
- Retry: a connection error is thrown as is (a new connection cannot be taken), whether it occurs in
  `func` or at COMMIT. A deadlock or serialization failure is retried on the same
  connection: ROLLBACK, then BEGIN again. A connection error at COMMIT is never retried, as before.
- Inside an enclosing transaction of the same class, `connection` must be the enclosing transaction's own
  connection (the transaction joins it); any other connection throws an error.
- The connection `func` sees is guarded as for a connection `transaction()` took: a query after the
  transaction has settled rejects with `TransactionClosedError`.

---

## Middleware

Class-based middleware for cross-cutting concerns.

### Call Flow

All database operations flow through the middleware system:

```mermaid
flowchart TD
    subgraph "High-Level API"
        find["find()"]
        findOne["findOne()"]
        findById["findById()"]
        count["count()"]
        create["create()"]
        createMany["createMany()"]
        update["update()"]
        updateMany["updateMany()"]
        delete["delete()"]
    end
    
    subgraph RelationAPI["Relation API"]
        belongsTo["@belongsTo"]
        hasMany["@hasMany"]
        hasOne["@hasOne"]
    end
    
    subgraph "Middle-Level API"
        query["query()"]
    end
    
    subgraph "Low-Level API"
        execute["execute()"]
    end
    
    subgraph "Database"
        DB[(DB)]
    end
    
    find --> query
    findOne --> query
    findById --> execute
    
    belongsTo --> query
    hasMany --> query
    hasOne --> query
    
    count --> execute
    create --> execute
    createMany --> execute
    update --> execute
    updateMany --> execute
    delete --> execute
    
    query --> execute
    execute --> DB
    
    style RelationAPI fill:#e0e0e0,stroke:#999
```

**Middleware hooks:**
- **Method-level**: `find`, `findOne`, `findById`, `count`, `create`, `createMany`, `update`, `updateMany`, `delete`
- **Instantiation-level**: `query` — returns model instances from raw SQL
- **SQL-level**: `execute` — intercepts ALL SQL queries (SELECT, INSERT, UPDATE, DELETE)

> **Note:** Relation API (`@belongsTo`, `@hasMany`, `@hasOne`) bypasses method-level middleware hooks and calls `query()` directly. To intercept relation queries, use Instantiation-level (`query`) middleware.

### Example

```typescript
// Simple logger (no state needed)
const LoggerMiddleware = DBModel.createMiddleware({
  execute: async function(next, sql, params) {
    console.log('SQL:', sql);
    return next(sql, params);
  }
});

// With per-request state (fully type-safe)
const TenantMiddleware = DBModel.createMiddleware({
  // Initial state for each request (deep-cloned per request)
  state: { tenantId: 0, queryCount: 0 },
  
  // Hook signature: (model, next, ...args) for method-level hooks
  find: async function(model, next, conditions, options) {
    // `this` is typed as { tenantId: number; queryCount: number }
    this.queryCount++;
    const tenantCol = (model as { tenant_id?: Column }).tenant_id;
    if (tenantCol) {
      conditions = [[tenantCol, this.tenantId], ...conditions];
    }
    return next(conditions, options);
  }
});

// Register
DBModel.use(LoggerMiddleware);
DBModel.use(TenantMiddleware);

// Open one request scope at the request entry (e.g. Fastify)
fastify.addHook('onRequest', (req, reply, done) => Middleware.run(done));

// Per-request usage (type-safe)
TenantMiddleware.getCurrentContext().tenantId = req.user.tenantId;
console.log(TenantMiddleware.getCurrentContext().queryCount);
```

**State lifecycle:** A request is the scope opened by `Middleware.run(fn)` at the request entry. Each request gets its own copy of the `state` object (via `AsyncLocalStorage`), shared by everything the request does and isolated from concurrent requests; it is dropped when the request ends. Outside any `Middleware.run` scope (startup code, scripts), each access gets a fresh copy that lives only for that access, so state set there never leaks into later requests.

---

# Advanced Features

## Raw SQL Methods

When `find()` isn't enough, use real SQL directly. No query builder translation needed.

> **Portability note:** Tuple API (`find()`, `create()`, `update()`) and relation loading are DB-portable (config-only switching). Raw SQL via `query()` is your escape hatch for DB-specific optimizations—you control the dialect (placeholders, functions, type casts).

### Model.query() — SQL with Type-Safe Results

Execute any SQL and get typed model instances. The SQL you write is exactly what runs.

```typescript
// Complex JOIN with subquery - returns User[] with full type safety
const activeUsers = await User.query(`
  SELECT u.* 
  FROM users u
  INNER JOIN (
    SELECT user_id, COUNT(*) as order_count
    FROM orders
    WHERE created_at >= $1
    GROUP BY user_id
    HAVING COUNT(*) >= $2
  ) active ON u.id = active.user_id
  WHERE u.status = 'active'
  ORDER BY active.order_count DESC
`, [lastMonth, minOrders]);

// Window functions, CTEs, recursive queries - anything PostgreSQL supports
@model('user_rankings')
class UserRankingModel extends DBModel {
  @column.number() user_id?: number;
  @column.number() score?: number;
  @column.number() rank?: number;
  @column.number() percentile?: number;
}
const UserRanking = UserRankingModel.asModel();

const rankings = await UserRanking.query(`
  WITH ranked AS (
    SELECT 
      user_id,
      score,
      RANK() OVER (PARTITION BY category ORDER BY score DESC) as rank,
      PERCENT_RANK() OVER (PARTITION BY category ORDER BY score) as percentile
    FROM user_scores
    WHERE created_at >= $1
  )
  SELECT * FROM ranked WHERE rank <= 100
`, [startDate]);
// rankings: UserRanking[] - full IDE autocomplete, type checking
```

### DBModel.execute() - Non-Model Operations

Use `execute()` for DDL, maintenance, and operations that don't return model instances.
Accepts either raw SQL strings or `sql` tagged templates. Outside a transaction, a statement that is
certainly read-only (`SELECT`, a `WITH` that does not write, `SHOW`, …) runs on the reader and any other
statement on the writer — including `INSERT … RETURNING` and a `SELECT` with `FOR UPDATE`, `FOR SHARE`
or `INTO`. A `SELECT` that calls a function which writes is still a `SELECT`, so call it inside
`transaction()`:

```typescript
import { sql } from 'litedbmodel';

// Functions that write — inside a transaction (on the writer)
await DBModel.transaction(async () => {
  await DBModel.execute(sql`SELECT process_daily_aggregates(${targetDate})`);
  await DBModel.execute(sql`SELECT pg_notify(${'events'}, ${JSON.stringify(payload)})`);
});

// DDL and maintenance — these cannot run inside a transaction; they run on the writer
await DBModel.execute('REFRESH MATERIALIZED VIEW CONCURRENTLY monthly_sales_summary');
await DBModel.execute('VACUUM ANALYZE orders');
await DBModel.execute('CREATE INDEX CONCURRENTLY idx_orders_date ON orders(created_at)');
```

### When to Use Each Method

| Method | Use Case | Returns |
|--------|----------|---------|
| `Model.find()` | Simple queries with conditions | `Model[]` |
| `Model.query()` | Complex SQL returning model data | `Model[]` |
| `DBModel.execute()` | DDL, maintenance, procedures | `{ rows, rowCount }` |
| Query-Based Models | Reusable complex queries | `Model[]` via `find()` |

---

## Query-Based Models

Define models backed by complex SQL queries instead of simple tables.
Use `find()`, `findOne()`, `count()` on JOINs, aggregations, CTEs, and analytics queries.

### Basic Concept

```typescript
import { DBModel, model, column } from 'litedbmodel';

@model('user_stats')  // Alias for the CTE
class UserStatsModel extends DBModel {
  @column.number() id?: number;
  @column.text() name?: string;
  @column.number() post_count?: number;
  @column.number() comment_count?: number;
  @column.datetime() last_activity?: string;

  // Define the base query
  static QUERY = `
    SELECT 
      u.id,
      u.name,
      COUNT(DISTINCT p.id) AS post_count,
      COUNT(DISTINCT c.id) AS comment_count,
      GREATEST(MAX(p.created_at), MAX(c.created_at)) AS last_activity
    FROM users u
    LEFT JOIN posts p ON u.id = p.user_id
    LEFT JOIN comments c ON u.id = c.user_id
    WHERE u.deleted_at IS NULL
    GROUP BY u.id, u.name
  `;
}
export const UserStats = UserStatsModel.asModel();

// Use find() with additional conditions
const topContributors = await UserStats.find([
  [sql`${UserStats.post_count} >= ?`, 10],
  [sql`${UserStats.last_activity} > ?`, lastWeek],
], { order: UserStats.post_count.desc(), limit: 100 });
```

### Generated SQL (CTE-based)

When `find()` is called, the QUERY becomes a CTE (WITH clause):

```sql
WITH user_stats AS (
  SELECT 
    u.id,
    u.name,
    COUNT(DISTINCT p.id) AS post_count,
    COUNT(DISTINCT c.id) AS comment_count,
    GREATEST(MAX(p.created_at), MAX(c.created_at)) AS last_activity
  FROM users u
  LEFT JOIN posts p ON u.id = p.user_id
  LEFT JOIN comments c ON u.id = c.user_id
  WHERE u.deleted_at IS NULL
  GROUP BY u.id, u.name
)
SELECT * FROM user_stats
WHERE post_count >= $1 AND last_activity > $2
ORDER BY post_count DESC
LIMIT 100
```

### Parameterized Queries with `sql` Tag

For queries that need runtime parameters, use the `sql` tagged template with `withQuery()`. Parameters are co-located with SQL — no manual `$1`/`$2` numbering or DB dialect differences:

```typescript
import { sql } from 'litedbmodel';

@model('sales_report')
class SalesReportModel extends DBModel {
  @column.number() product_id?: number;
  @column.text() product_name?: string;
  @column.number() total_quantity?: number;
  @column.number() total_revenue?: number;
  @column.number() order_count?: number;

  static forPeriod(startDate: string, endDate: string) {
    return this.withQuery(sql`
      SELECT 
        p.id AS product_id,
        p.name AS product_name,
        SUM(oi.quantity) AS total_quantity,
        SUM(oi.quantity * oi.unit_price) AS total_revenue,
        COUNT(DISTINCT o.id) AS order_count
      FROM products p
      INNER JOIN order_items oi ON p.id = oi.product_id
      INNER JOIN orders o ON oi.order_id = o.id
      WHERE o.status = 'completed'
        AND o.created_at >= ${startDate} 
        AND o.created_at < ${endDate}
      GROUP BY p.id, p.name
    `);
  }
}
export const SalesReport = SalesReportModel.asModel();

// Usage
const Q1Report = SalesReport.forPeriod('2024-01-01', '2024-04-01');
const topProducts = await Q1Report.find([
  [sql`${SalesReport.total_revenue} > ?`, 10000],
], { order: SalesReport.total_revenue.desc() });
```

The `sql` tag automatically converts interpolated values to `?` placeholders and extracts them as parameters. The internal dialect conversion (`?` → `$1`/`$2` for PostgreSQL) is handled transparently.

### Type-Safe Column References in QUERY

Use the `sql` tag with Column references and **Model classes** for refactoring safety. Columns and table names are embedded directly in SQL; they are not parameterized:

```typescript
import { sql } from 'litedbmodel';

@model('user_activity')
class UserActivityModel extends DBModel {
  @column.number() user_id?: number;
  @column.text() user_name?: string;
  @column.number() total_posts?: number;

  static QUERY = sql`
    SELECT 
      ${User.id} AS user_id,
      ${User.name} AS user_name,
      COUNT(${Post.id}) AS total_posts
    FROM ${User}
    LEFT JOIN ${Post} ON ${User.id} = ${Post.user_id}
    GROUP BY ${User.id}, ${User.name}
  `;
}
```

Passing a Model class (`${User}`) in the `sql` tag expands to its `TABLE_NAME`. This is consistent with column references (`${User.id}` → column name).

### Use Cases

| Use Case | Example |
|----------|---------|
| **Aggregations** | User stats, sales reports, leaderboards |
| **Analytics** | Cohort analysis, funnel metrics, trend data |
| **Denormalized Views** | Pre-joined data for read-heavy operations |
| **Time-Series** | Period-based summaries with window functions |
| **Recursive Queries** | Organizational hierarchies, category trees |

### Design Considerations

1. **Read-Only**: Query-based models don't support `create()`, `update()`, `delete()`
2. **CTE vs Subquery**: CTE approach produces cleaner, more readable SQL
3. **Parameter Ordering**: QUERY params come first, then `find()` condition params
4. **Caching**: Consider materializing frequently-used query models as actual views

---

## Reader/Writer Separation

For production deployments with read replicas, litedbmodel supports automatic connection routing.

### Configuration

```typescript
DBModel.setConfig(
  { host: 'reader.db.example.com', database: 'mydb', ... },  // reader (default)
  {
    writerConfig: { host: 'writer.db.example.com', database: 'mydb', ... },
    
    // After a request commits, keep its reads on the writer (default: true)
    // Avoids stale reads due to replication lag; other requests are unaffected
    useWriterAfterTransaction: true,
    
    // Duration to keep using writer after transaction (ms, default: 5000)
    writerStickyDuration: 5000,
  }
);
```

### Connections

A config has one pool, and a second one for the writer when it has a `writerConfig`. Models, transactions and
`getDBHandler()` all use them.

- **How many**: each pool opens up to `max` connections (default 10). A class with its own config has its own pools, so the
  most a process opens is `max` × the classes with a config, for the reader and again for the writer.
- **`writerConfig`**: what it leaves out is that of the main config, `user` and `password` included.
- **The pool itself**: `getDBHandler().getPool()` is the reader's pool. The writer's is `getWriterPool()` of the driver:
  `(getDBHandler().getDriver() as PostgresDriver).getWriterPool()`, `null` without a `writerConfig`. Listeners you add and
  options you change, such as a new password, count for every statement of the config. Change both pools when there are two.
- **`setConfig()` and `closeAllPools()`** lead to new pools. Add your listeners and options again.
- **A second connection**: inside `DBModel.transaction()`, `getDBHandler()` takes another connection of the same pool. When
  transactions hold all `max` of them, it fails after `timeout` seconds (default 30) and the transaction is undone. Use the
  models or `DBModel.execute()`, which run on the connection of the transaction.

### Connection Routing Rules

| Context | Connection | Write Allowed |
|---------|------------|---------------|
| Inside `transaction()` | Writer | ✅ Yes |
| Inside `withWriter()` | Writer | ❌ No (SELECT only) |
| After this request's transaction (within sticky duration) | Writer | ❌ No |
| `execute()` of a statement that returns no rows (DDL, maintenance) | Writer | — |
| Normal query | Reader | ❌ No |

**Request scope:** a request is the scope opened by `Middleware.run(fn)` at the request entry (e.g. Fastify: `fastify.addHook('onRequest', (req, reply, done) => Middleware.run(done))`). After a request commits, every read of that request — at any `await` depth — goes to the writer for `writerStickyDuration`; concurrent requests keep reading from the reader. Outside a request scope, a read after a commit goes to the reader.

**Important:** Write operations (`create()`, `update()`, `delete()`) require a transaction. Attempting to write outside a transaction throws an error.

The same holds for generated code. A write it declares runs only inside a transaction open on the context it runs on:
start one with `transaction()`, or on better-sqlite3 with the driver's own `db.transaction()`. A transaction of another
database or another context does not count. The error is `WriteOutsideTransactionError`, and nothing is sent. SQL you run
yourself (`execute()`, `query()`) is not checked.

A middleware of generated code (`createMiddleware` of `litedbmodel/scp`) sees every statement, `BEGIN`, `COMMIT` and `ROLLBACK`
included, and need not call `next`. A transaction whose `COMMIT` is not passed on is not committed: it is rolled back, although
`transaction()` returns the value of its function. The middleware of `DBModel` (`DBModel.use()`) is not shown these three.

Inside one transaction, use either `DBModel` or generated code, not both. They run on connections of their own, also when both
are given the same database, so one transaction cannot hold the writes of both. A generated write inside
`DBModel.transaction()` fails with `WriteOutsideTransactionError`, and so does `User.create()` inside the `transaction()` of
generated code. A mixed read does not fail, but it does not see the rows the transaction has not committed yet, and it may go to
a replica. With a transaction open on both, each commits on its own: undoing one does not undo the other.

### Transaction Options

```typescript
// Override global useWriterAfterTransaction per transaction
await DBModel.transaction(
  async () => {
    await User.create([[User.name, 'John']]);
  },
  { 
    useWriterAfterTransaction: false,  // Don't stick to writer after this transaction
  }
);
```

### Explicit Writer Access (SELECT)

Use `withWriter()` when you need to read from writer to avoid replication lag:

```typescript
// Read from writer explicitly
const user = await DBModel.withWriter(async () => {
  return await User.findOne([[User.id, 1]]);
});

// Write inside withWriter() throws error - use transaction() instead
await DBModel.withWriter(async () => {
  await User.create([[User.name, 'Error']]);  // → WriteInReadOnlyContextError
});
```

---

## Multi-Database Support

For applications connecting to multiple databases, use `createDBBase()` to create isolated base classes.

### Setup

```typescript
import { DBModel, model, column } from 'litedbmodel';

// Foundation database
const BaseDB = DBModel.createDBBase({
  host: 'base-reader.example.com',
  database: 'base_db',
  // ...
}, {
  writerConfig: { host: 'base-writer.example.com', database: 'base_db', ... },
});

// CMS database
const CmsDB = DBModel.createDBBase({
  host: 'cms-reader.example.com',
  database: 'cms_db',
  // ...
}, {
  writerConfig: { host: 'cms-writer.example.com', database: 'cms_db', ... },
});
```

### Model Definition

```typescript
// Models inherit from their respective database base class
@model('users')
class UserModel extends BaseDB {
  @column.number() id?: number;
  @column.text() name?: string;
}
export const User = UserModel.asModel();

@model('articles')
class ArticleModel extends CmsDB {
  @column.number() id?: number;
  @column.text() title?: string;
}
export const Article = ArticleModel.asModel();
```

### Independent Transactions

Each database has its own transaction context. So does a model class on which you call `setConfig()`: write it inside its own
`transaction()`, not `DBModel.transaction()`.

```typescript
// BaseDB transaction
await BaseDB.transaction(async () => {
  await User.create([[User.name, 'John']]);
});

// CmsDB transaction (independent)
await CmsDB.transaction(async () => {
  await Article.create([[Article.title, 'Hello World']]);
});

// Each DB also has independent withWriter()
const article = await CmsDB.withWriter(async () => {
  return await Article.findOne([[Article.id, 1]]);
});
```

### Scope Isolation

| Resource | Scope | Description |
|----------|-------|-------------|
| Connection Handler | Per DBBase | Each base class has its own connection pools ([Connections](#connections)) |
| Transaction Context | Per DBBase | `AsyncLocalStorage` isolated per base class |
| Writer Context | Per DBBase | `withWriter()` isolated per base class |
| Sticky Timer | Per DBBase, per request | Only the request (`Middleware.run` scope) that committed reads from the writer; concurrent requests keep reading from the reader |
| Middlewares | **Global** | Cross-cutting concerns shared across all DBs |
| Model Registry | **Global** | For relation resolution across databases |

---

# APPENDIX

## Comparison

| Approach | Philosophy |
|----------|------------|
| Prisma | Abstraction-first |
| Drizzle / Kysely | SQL-first |
| litedbmodel | SQL-first + production safety |

### Feature Comparison

| Feature | litedbmodel | Kysely | Drizzle | TypeORM | Prisma |
|---------|-------------|--------|---------|---------|--------|
| **Relation Loading** | On-demand | Manual | Eager/upfront | Eager/upfront | Include |
| **Complex Queries** | ✅ Real SQL | Builder DSL | Builder DSL | HQL/Builder | Prisma DSL |
| **Query-Based Models** | ✅ | ❌ | ❌ | Views only | Views only |
| **Model-Centric Relations** | ✅ On-demand | ❌ | ❌ Eager | ❌ Eager | ❌ Include |
| **Transparent N+1 Prevention** | ✅ | ❌ Manual | ⚠️ { with } | Eager only | Include |
| **IDE Refactoring** | ✅ | ❌ | ⚠️ Partial | ❌ | ❌ |
| **SKIP Pattern** | ✅ | ❌ | ❌ | ❌ | ❌ |
| **Extensibility** | Middleware | Plugins | ❌ Manual | Subscribers | Extensions |
| **Performance** | 🏆 Fastest overall ([benchmarks](./docs/BENCHMARK.md)) | Fast | Fast | Medium | Slow |

> See [COMPARISON.md](./docs/COMPARISON.md) for detailed analysis and [BENCHMARK.md](./docs/BENCHMARK.md) for benchmarks.

---

## Database Failures

A failed statement tells what went wrong in the same way on PostgreSQL, MySQL and SQLite. The classification uses
the database's own code (SQLSTATE, error number, SQLite code).

| `kind` | `constraint` | Meaning |
|---|---|---|
| `constraint_violation` | `unique` | a unique constraint or a primary key |
| `constraint_violation` | `not_null` | a `NOT NULL` column without a value |
| `constraint_violation` | `check` | a `CHECK` constraint |
| `foreign_key_violation` | `foreign_key` | a foreign key |
| `constraint_violation` | none | another constraint, such as an exclusion constraint |
| `retryable` | none | a deadlock, a serialization failure, a MySQL lock wait timeout, or a busy SQLite database |
| `driver_error` | none | any other error of the database |
| `write_outside_transaction` | none | a write that was not sent, because no transaction is open where it runs |
| `write_in_read_only_context` | none | a write that was not sent, because it is inside `withWriter()` |

| Language | Function | Result when the database did not report a failure | The driver's own error |
|---|---|---|---|
| TypeScript | `sqlFailureOf(e)` | `undefined` | `cause`; the thrown error is the driver's own |
| Go | `SqlFailureOf(err)` | `nil` | `errors.As(err, &pgErr)` |
| Python | `sql_failure_of(e)` | `None` | `cause` |
| PHP | `SqlFailure::of($e)` | `null` | `wrapped` |
| Rust | `sql_failure_of(&e)` | `None` | `source()` |

A failure may hold values of the row: MySQL names them in the message (`Duplicate entry 'a@b.c' for key …`), PostgreSQL in the
detail (`Key (email)=(a@b.c) already exists.`), which Python and PHP show in the message and the drivers of TypeScript and Go
keep in the error's `detail` / `Detail`. Log `kind` and `constraint` where such values must not appear. In TypeScript the
`DBModel` drivers also write a failure to `console.error` by default, the SQL and the driver's whole error. Pass a logger of your
own to change that: `DBModel.setConfig(config, { logger })`, with the functions `debug`, `info`, `warn` and `error`.

```typescript
import { sqlFailureOf } from 'litedbmodel';

try {
  await DBModel.transaction(() => User.create([[User.email, email]]));
} catch (e) {
  if (sqlFailureOf(e)?.constraint === 'unique') return conflict();
  throw e;
}
```

```go
if f := litedbmodel_runtime.SqlFailureOf(err); f != nil && f.Constraint == litedbmodel_runtime.ConstraintUnique {
	return conflict()
}
```

```python
except repo.BehaviorError as e:
    failure = sql_failure_of(e)
    if failure is not None and failure.constraint == "unique":
        return conflict()
    raise
```

```php
} catch (\BehaviorContractsNative\BehaviorError $e) {
    if (SqlFailure::of($e)?->constraint === SqlFailure::UNIQUE) {
        return conflict();
    }
    throw $e;
}
```

```rust
Err(e) if sql_failure_of(&e).is_some_and(|f| f.constraint == Some(ConstraintKind::Unique)) => conflict(),
```

> **The message of a database failure can hold values of your data.** PostgreSQL writes the key into it
> (`Key (email)=(a@b.c) already exists.`), and MySQL the duplicate entry. Do not return it to a client, and
> treat a log that has it as you treat the data itself. Branch on `kind` and `constraint`, not on the text.

---

## Security

litedbmodel parameterizes values by default via the `sql` tagged template. However, several escape hatches bypass parameterization and embed raw strings directly into SQL:

| API | Risk |
|-----|------|
| `sql.raw()` | Embeds string directly — **never pass user input** |
| `dbRaw()` | Raw SQL expression — trusted code only |
| `dbImmediate()` | Inline value without parameterization — trusted code only |
| `dbDynamic()` | Dynamic SQL fragment — trusted code only |

**Safe pattern:** Use the `sql` tagged template for all dynamic values. Values interpolated via `${}` are automatically parameterized.

```typescript
// Safe — parameterized
sql`SELECT * FROM users WHERE id = ${userId}`

// UNSAFE — raw string injection
sql.raw(userInput) // NEVER do this
```

> **Check the type of external values before passing them.** litedbmodel does not check argument types at run time in TypeScript, Python or PHP; in PHP, the parameters of a generated function have a type of their own. A value of another type than the column can match rows you did not intend. Validate values taken from a request body or a similar source first.

For vulnerability reporting, see [SECURITY.md](./SECURITY.md).

---

## License

MIT
