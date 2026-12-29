# litedbmodel

> [!WARNING]
> **Declare a key that can be past 9007199254740991 (2^53 - 1) with `@column.bigint()`, on every
> database.** With `@column.number()`, `DBModel` can read such a value as a value near it, as a
> JavaScript number does not hold it: `update()`, `delete()` or a relation by the key of a row that was
> read then takes **another row**, without an error. Generated 64-bit IDs are such keys. With
> `@column.bigint()` the value is a `bigint`.
>
> **MySQL, generated code: rows of value 0 that the call does not name are deleted.** When a list
> condition of generated code is given a value of 31 or more decimals (a string, or a number such as
> `1e-31`), the value is rounded to 30 decimals and the rows of the rounded value, those of value 0
> among them, are found, updated and deleted. Give such a value in a condition of its own with `=`, one
> value at a time.
>
> **MySQL, generated code: a list on a text column declared as a number finds other rows.** When a
> `VARCHAR`, `CHAR`, `TEXT` or `VARBINARY` column is declared `@column.decimal()`, `@column.bigint()`,
> `@column.number()` or `@column.boolean()` (Go and Rust: `@column.decimal()`), a list of text values
> given to generated code also finds, updates and deletes the rows of the same number: `'001'` finds
> `'1'` and `'1.0'` too. Declare a text column `@column.text()`, or give one value at a time with `=`. For a
> `VARBINARY` column, give one value at a time: `DBModel` does not read it as `@column.text()`.
>
> **MySQL: declare a `DECIMAL` column with `@column.decimal()` and a `BIGINT` column with
> `@column.bigint()`.**
> - Declared `@column.text()` or `@column.number()` on a column without an index, `updateMany` and
>   `findById` with keys past 2^53 also write and read the rows of nearby keys, which the call does not
>   name.
> - Declared otherwise, a list of values given as strings of 16 or more significant digits can also
>   read, update and delete the rows of nearby values (`@column.number()`: when strings are passed past
>   its type).
>
> **MySQL, generated code: some rows are missed.** A list of generated code does not find the rows of a
> `DECIMAL` value with 36 or more integer digits, or of a `DOUBLE` value of 1e35 and more or under
> 1e-30: they are left out of reads, deletes and relations, and a `NOT IN` of a list with one of the
> large values matches no row, and one with a value under 1e-30 can keep the rows of that value and leave
> out those of value 0. Give such a value with `=` or `<>`, one value at a time.
>
> **MySQL, `DBModel`: dates and times written with offsets.** With a text such as `2026-01-02T09:00:00+09:00`, three
> conditions can read, update or delete rows that they do not name: one with the value on the left, `? IN (a, b)` or
> `? NOT IN (a, b)`, a list for a date and time column that is not declared `@column.datetime()`
> (`@column.text()`, `@column.date()`, `@column.passthrough()`), and a list of two or more tuples in SQL text,
> `(at, id) IN ((?, ?), (?, ?))` or `NOT IN`. For the first, compare each column on its own (for `IN`, `=` joined by
> `or()`; for `NOT IN`, `<>`, one condition for each). For the second, declare the column `@column.datetime()`. For the
> last, write `((at = ? AND id = ?) OR (at = ? AND id = ?))`, and `NOT (…)` around it for `NOT IN`. For the first,
> a `Date` also names the right rows, where the process runs in the time zone of the connection.
>
> See [Declare a `DECIMAL` column with `@column.decimal()`](#declare-a-decimal-column-with-columndecimal-mysql).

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

// 3. CRUD operations
await User.create([
  [User.name, 'John'],
  [User.email, 'john@example.com'],
]);
await User.update([[User.id, 1]], [[User.name, 'Jane']]);
await User.delete([[User.is_active, false]]);

// Read operations
const users = await User.find([[User.is_active, true]]);
const john = await User.findOne([[User.email, 'john@example.com']]);

// With returning: true → get PkeyResult for re-fetching
const created = await User.create([...], { returning: true });
const [newUser] = await User.findById(created);
```

Where the primary key can be past 9007199254740991 (2^53 - 1), as a generated 64-bit ID is, declare it `@column.bigint() id?: bigint`.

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

When code is generated from declared endpoints (`emitBehaviorModule`), these are rejected with the place of the declaration, because the generated code would not do what `DBModel` does:

- a value in a `filter`, or in the `where` or `order` of a relation, that is not written in the declaration itself: write `[Entry.status, 'live']`, not `[Entry.status, STATUS.live]`. Give a condition whose value is known only at the call to the endpoints of the model, as a `where` with a `param`; in place of the `where` of a relation, read the related model by an endpoint of its own.
- a read of a model that has an `order`, when the endpoint gives no `order` of its own.
- a model with a `QUERY`, unless a read gives the same query as its `view`; and a relation to one.
- an endpoint whose method (`find`, `create`, …) a registered middleware hooks. A middleware that is registered after the code is generated is not seen.

Generate from code whose names are not minified.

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
| `BIT(n)` (PostgreSQL) | `@column.bigint()`, `@column.boolean()` for `BIT(1)`, or `@column.text()` | `bigint`, `boolean`, `string` | the number of the bits, or their digits (`'00000101'`) as text. To write one, declare it `@column.text()` and give the digits. A `VARBIT` and an array of bits are read as text only |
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

#### Values the generated code does not store as they are

> **PostgreSQL `BYTEA` in PHP and Go: bytes are lost.** They are sent as a text. In PHP, a value is cut at the first `0x00`. In both, a value with a backslash (`0x5c`) can become other bytes. In a condition, such a value can match other rows. Pass the hexadecimal text instead, in writes, batch writes and conditions: `'\\x' . bin2hex($bytes)` in PHP, `\x` and `hex.EncodeToString(b)` in Go. In Rust, a write to a `BYTEA` column fails. TypeScript (`Uint8Array`) and Python (`bytes`) store the bytes as they are.

- PHP and MySQL `BIT`: an integer of a single-row write is stored as the character codes of its digits (`5` as `53`). Pass the bytes: `chr(5)` for a `BIT(8)`, `pack('n', 5)` for a `BIT(16)`.
- MySQL `BIT` in every language: with `@column.number()`, a batch insert stores the character codes, and a batch update fails. `@column.bigint()` and `@column.boolean()` write the number, but a read fails (below). Use an integer column (`TINYINT`, `BIGINT`) in place of `BIT`, or read it through a `view`.
- PHP, a relation whose key is a floating-point column: two keys that differ only past the 14th digit are taken for one. Use a column of integers or text as the key.
- TypeScript and SQLite: a batch write or a list of numbers from 1e118, or below 1e-83, can change in the last digit. The SQLite of better-sqlite3 11.5.0 to 12.8.0 reads them so out of JSON. `DBModel` is not affected.
- TypeScript and SQLite: a batch write stores `NULL` for `Infinity` and `-Infinity`. `DBModel` stores them.
- Go, Rust and PHP, with SQLite: bytes are stored as a `TEXT` value. `= ?` with the same bytes finds the rows written so, but not a row that holds them as a `BLOB`, written by another tool or language: no row, and no error. Write and search a column of bytes from one language, in one way.
- MySQL: in a text column (`VARCHAR`, `CHAR`, `TEXT`) declared `@column.bigint()` or `@column.boolean()`, a batch update of the generated code stores `5` as `5.000000000000000000000000000000` and `true` as `1.000000000000000000000000000000`. Declare the column `@column.text()`, and pass a text. `DBModel` is not affected.
- `DBModel`, a relation whose key is a 4-byte floating-point column (PostgreSQL `REAL`, MySQL `FLOAT`): it can be silently empty for a key such as `0.1`, which 4 bytes do not hold exactly. Use `DOUBLE PRECISION` / `DOUBLE`, or a key of integers or text.

#### Columns the generated code does not read

The read fails with an error for these columns. `DBModel` reads them all, but the `BIT` of MySQL.

| Column | Declared as | Fails in |
|---|---|---|
| `REAL` / `FLOAT` / `DOUBLE`, for a value that is not a 64-bit integer | `@column.number()` | every language and database |
| `BOOLEAN` of MySQL and SQLite | `@column.boolean()` | every language |
| `BIT` of MySQL and PostgreSQL | `@column.bigint()` | every language, but PHP with MySQL |
| `BIT` of MySQL and PostgreSQL | `@column.boolean()` | TypeScript, Python and PHP |
| `NUMERIC` / `DECIMAL` | `@column.decimal()` | Python with MySQL and PostgreSQL, for a value without a fraction. Rust with PostgreSQL |

- A boolean of MySQL or SQLite, in TypeScript, Python and PHP: declare it `@column.bigint()`, which reads `0` and `1`.
- The others, in every language: read the endpoint from a `view` that casts the column. Declare a number cast to text `@column.text()`, and a `BIT` cast to an integer `@column.bigint()`. A `BIT(64)` whose highest bit is 1 is then a negative number. In SQLite, a `REAL` cast to text can lose digits past the 15th.

```ts
view: { query: 'SELECT id, CAST(score AS CHAR) AS score, CAST(flags + 0 AS SIGNED) AS flags FROM users' }   // MySQL
view: { query: 'SELECT id, CAST(score AS TEXT) AS score, CAST(flags AS BIGINT) AS flags FROM users' }        // PostgreSQL
```

#### Batch writes of `@column.decimal()` with PostgreSQL

The generated `createMany`, `updateMany` and upsert of a `NUMERIC` column fail with an error. Write one row at a time, with the generated `create` and `update`. In Rust, a condition with a list of decimals fails too.

#### MySQL `BIT` columns with `DBModel`

Declare a MySQL `BIT` column with `@column.custom()`. With `@column.bigint()` and `@column.boolean()`, a read fails; with `@column.number()`, it gives `null`.

```ts
const bits = (v: unknown) =>
  v == null ? v : BigInt(`0x${Buffer.from(v as Uint8Array).toString('hex')}`);

@column.custom(bits) flags?: bigint;
```

It is written with a `bigint`.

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

SQLite is the exception to the decimal row: it stores no fixed-precision type, so its driver hands
back a JS number whatever the column says, and the value is already rounded before litedbmodel sees it.

#### Declare a `DECIMAL` column with `@column.decimal()` (MySQL)

A list of two or more values is compared as given and, for a column declared `@column.decimal()` or
`@column.bigint()` that MySQL holds as a number, as numbers too. A column MySQL holds as text finds the
rows of its texts whatever it is declared as. A `DECIMAL` column declared otherwise also finds the rows
of nearby values when all three of these hold:

- the column is declared as text (`@column.text()`, or any family that is not `@column.decimal()`),
- a value is a string of 16 or more significant digits,
- the values are a list of two or more.

For example, with `amount DECIMAL(20,6)` declared as `@column.text() amount?: string`,
`[[Order.amount, ['12345678901.234561', '1.5']]]` also finds, updates and deletes the row of
`12345678901.234562`.

To find such columns, list the `DECIMAL` and `BIGINT` columns of the schema and compare each with the
declaration of its model:

```sql
SELECT table_name, column_name, column_type FROM information_schema.columns
WHERE table_schema = DATABASE() AND data_type IN ('decimal', 'bigint')
ORDER BY table_name, ordinal_position;
```

Change the declaration to `@column.decimal()` (this works from this version on). On MySQL the values
stay `string`, both read and written, and no
other code changes. Declare a `BIGINT` column with `@column.bigint()` likewise: under
`@column.number()`, a list that mixes strings with numbers or `NULL` finds nearby rows; under
`@column.text()` on a column without an index, `updateMany` and `findById` by keys past 2^53 write or
read the rows of nearby keys.

Parse a datetime when you need a `Date`: `new Date(user.created_at)`. PostgreSQL returns
`2024-06-15 10:30:00+00` — a space, not a `T`; `new Date()` accepts that form as-is. Do not "repair"
it into `2024-06-15T10:30:00+00`, which is an `Invalid Date` (a `T` form needs `+00:00`).

A string from a column with **no** timezone (`timestamp`, MySQL `datetime`) has no offset to parse, so
`new Date()` reads it as LOCAL time. Declare the column `timestamptz` when the value is an instant —
that is a schema decision no client-side conversion can substitute for.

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

It takes the options of `find()` as its second argument. The `order` and the `group` a model declares are for `find()` and are not added. On SQLite, which has no row locks, `forUpdate` and `forShare` fail: protect a read before a write by how the transaction that writes begins.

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
| **One value per key** | Each key column of a row takes one value, not a list. PostgreSQL and MySQL refuse a list before the statement is sent; SQLite finds no row for it |
| **Non-key columns** | Columns not in `keyColumns` become `SET` clause values |

Check the type of a value that comes from outside the application before you pass it. In the conditions of `find`, `update` and `delete`, a list means `IN` and selects every row it names.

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

// ❌ Invalid: a list in place of one value
await User.updateMany([
  [[User.id, [1, 2]], [User.name, 'John']],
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

Conditional fields without if-statements:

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
  statement is re-sent. A `SELECT` that calls a function (including `COUNT(*)`), and a `SELECT` with
  `FOR UPDATE`, `FOR SHARE` or `INTO`, is never re-sent. Writes are never re-sent.
- To have a function call that writes retried, run it inside `transaction()`.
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

Each database has its own transaction context:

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
| Connection Handler | Per DBBase | Each base class has its own connection pool |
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

For vulnerability reporting, see [SECURITY.md](./SECURITY.md).

---

## License

MIT
