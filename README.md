# litedbmodel

<!--@embedoc:explanation id="DOC-32"-->
[![npm version](https://img.shields.io/npm/v/litedbmodel.svg)](https://www.npmjs.com/package/litedbmodel)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**[Usage](./docs/usage.md)** · **[API reference](./docs/api/README.md)** · **[Specification](./docs/spec.md)**
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-1"-->
**High-level ORM. Near-native performance.**

Use the high-level API the ordinary way, and the SQL it generates is fast. You do not have to think about:

- **N+1 queries**: a relation is read for all the parents together, not with one statement per parent.
- **Batch loading**: the keys of the parents are deduplicated and bound together.
- **Composite keys**: relations and writes take keys of several columns.
- **The number of SQL parameters**: on PostgreSQL and SQLite a list is bound as one parameter (for a list of tuples on PostgreSQL,
  one per column), so the SQL does not change with the length of the list, and a log groups the statements of one operation as one.
  On MySQL each value is a parameter ([details](./docs/usage.md#lists-and-sql-parameters)).
- **Reusing prepared statements**: TypeScript on PostgreSQL (from the second run) and SQLite (not on MySQL), Go, PHP, and Rust on
  PostgreSQL and SQLite.
- **Building relations**: the rows come back as the objects of your classes, with their relations.

An ORM for PostgreSQL, MySQL and SQLite that keeps the SQL it runs visible and safe to operate.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-2,DOC-3,DOC-4,DOC-5,DOC-6,DOC-7" list="true"-->
- Conditions are `[Column, value]` tuples and `sql` templates, and `query()` / `execute()` run your own SQL.
- Writes run inside a transaction, and SQL runs only inside a request scope.
- Relations load in batches: a relation is read for all the parent rows together, not with one query per parent row.
- Hard limits stop a query that loads more rows than expected.
- Reads can go to a replica, with reads after a commit kept on the writer.
- Runtimes in Go, Rust, Python and PHP run the code generated from declarations.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-33"-->
Runtimes: [Go](./go/README.md) · [Rust](./rust/README.md) · [Python](./python/README.md) · [PHP](./php/README.md)
<!--@embedoc:end-->

## Philosophy

<!--@embedoc:explanation id="DOC-15,DOC-16,DOC-17,DOC-18,DOC-19" heading="###"-->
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
- With `recommended`, the plugin also reports a connection passed to `transaction()` of another database, one `BEGIN` was sent on, and a `transaction()` after `BEGIN` was sent with `execute()`; it does not follow a connection across functions, and does not read a statement that is put together at run time.

### DX redefined for AI-assisted development

litedbmodel is not optimized for traditional ORM convenience.
It is optimized for AI-assisted development where predictable SQL, reviewable behavior, transaction safety, and operational stability matter more than hiding SQL behind abstractions.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-20,DOC-21" heading="##"-->
## Why AI-friendly?

AI agents generate and modify database code at scale. When that code reaches production, you need guarantees — not hope.

- **SQL is predictable** — generated queries are simple and reviewable; no hidden query plan changes from abstraction layers
- **No automatic eager loading** — a relation is loaded when you await it, in one batch for all the parents of the result
- **Transaction boundaries are explicit** — no implicit writes; every model write requires a declared transaction
- **Hard limits prevent accidental over-fetching** — configurable guards catch runaway queries before they hit production
- **Reader/writer separation enforces safe defaults** — reads go to replicas, model writes require a transaction, which runs on the writer
- **Every DB access is reviewable and auditable** — the SQL of `query()` / `execute()` runs as you wrote it, and every query and write, model operations included, passes through the `execute` middleware

## Production Safety Features

| Feature | What it does |
|---------|-------------|
| **Transaction-required writes** | `create`, `update`, `delete` throw outside a transaction — no accidental writes |
| **Hard query limits** | `findHardLimit` / `hasManyHardLimit` cap result sets and throw `LimitExceededError` |
| **N+1 prevention** | Automatic batch loading for lazy relations — no manual eager-loading needed |
| **Reader/writer separation** | Reads route to replicas; once a request has used the writer, its later reads stay on the writer until the request ends |
| **SQL visibility** | Generated SQL is intentionally simple; complex queries use real SQL via `query()` / `execute()` |
<!--@embedoc:end-->

## Key Features

<!--@embedoc:explanation id="DOC-22,DOC-23,DOC-24,DOC-25" heading="###"-->
### SQL Control & Modeling

- Predictable generated SQL (readable, hand-written style)
- Raw SQL escape hatch: `Model.query()` / `DBModel.execute()`
- Query-based models for complex reads (aggregations, JOINs, CTEs)

### Performance by Default

- Transparent N+1 prevention (automatic batch loading for lazy relations)
- SQL-level per-parent limit for relations
- Subqueries: IN/EXISTS with correlated conditions
- Generated code is measured against code written by hand. The aim is an abstraction that costs nothing at run time: `NFR-003` in [the requirements](./ssot/requirements/nonfunctional-requirement.yaml), judged on Layer 1, the generated code alone (`CR-014`). [The benchmark](./docs/BENCHMARK.md) compares whole operations with SQL written by hand and sent by the driver.

### Operational Readiness

- Reader/Writer separation; reads stay on the writer for the rest of a request that has used it (replication-lag-aware)
- Transactions with retry options (e.g., deadlock retry)
- Safety guards: `findHardLimit` / `hasManyHardLimit`

### Developer Experience

- Symbol-based columns + tuple conditions for refactoring safety
- Declarative `SKIP` pattern for optional fields/conditions
- Middleware for cross-cutting concerns (logging, auth, tenant isolation)
- Multi-database support (portable tuple API; raw SQL is dialect-dependent)
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-26,DOC-27,DOC-28" heading="##"-->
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
<!--@embedoc:end-->

## Install

<!--@embedoc:explanation id="DOC-112"-->
Node.js 22 or later is required.
<!--@embedoc:end-->

```bash
npm install litedbmodel@alpha pg   # MySQL: mysql2 · SQLite: better-sqlite3
```

<!--@embedoc:explanation id="DOC-98"-->
To generate code from your models, see also [below](#generate-code-from-your-models).
<!--@embedoc:end-->

## Quick start

<!--@embedoc:code_snippet file="test/examples/api-quickstart.test.ts" block_start="^// #region quickstart " block_end="^// #endregion$"-->
```ts
import { DBModel, Middleware, model, column } from 'litedbmodel';

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const User = UserModel.asModel();

DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });

async function main(): Promise<string[]> {
  return Middleware.run(async () => {
    // Writes run inside a transaction
    await DBModel.transaction(async () => {
      await User.create([[User.name, 'John']]);
      await User.create([[User.name, 'Alice']]);
    });
    const users = await User.find([[User.name, 'Alice']]);
    return users.map((u) => `${u.id}:${u.name}`);
  });
}
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-34"-->
In the code generated from your models, a column declared without `?` (`name!: string`) has a type without null, and
a NULL read for it fails the call; a `?` column and `string | null` include null. Calling `DBModel` directly does not
check this.
<!--@embedoc:end-->

## Generate code from your models

<!--@embedoc:explanation id="DOC-108"-->
`DBModel` is all you need to query. To run your queries as generated code, in TypeScript or in Go, Rust, Python and PHP,
write them as `@behavior` static methods, and generate.

Generating code needs the compiler API of TypeScript 5 or 6: `npm install --save-dev typescript@6`. A project on TypeScript 7
keeps it and adds `@typescript/typescript6`. The files below also need ES modules (`"type": "module"` in `package.json`) and
`experimentalDecorators` in `tsconfig.json`.

A class with one method that reads a user and their posts:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-generate.test.ts" block_start="^// #region generate-model " block_end="^// #endregion$"-->
```ts
// src/user-repo.ts
import { behavior } from 'behavior-contracts';
import { column, DBModel, hasMany, model } from 'litedbmodel';

@model('posts')
class PostModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.bigint() author_id?: bigint;
  @column.text() title?: string;
}
export const Post = PostModel.asModel();

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @hasMany(() => [User.id, Post.author_id]) declare posts: Promise<PostModel[]>;
}
export const User = UserModel.asModel();

export class UserRepo {
  @behavior static async withPosts(id: bigint) {
    const user = await User.findOne([[User.id, id]]);
    await user?.posts;
    return user;
  }
}
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-109"-->
A script generates from it, here for TypeScript and for Go:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-generate.test.ts" block_start="^// #region generate-script " block_end="^// #endregion$"-->
```ts
// generate.ts, run with: npx tsx generate.ts
import { generateBehaviors } from 'litedbmodel';

const repo = { source: 'src/user-repo.ts', behavior: 'UserRepo', dialect: 'sqlite' } as const;
await generateBehaviors({ ...repo, lang: 'typescript', out: 'src/user-repo.generated.ts' });
await generateBehaviors({ ...repo, lang: 'go', out: 'gen/userrepo/userrepo.go' });
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-110"-->
Import the generated file once. The method of `UserRepo` then runs the generated code, and the call stays the same:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-generate.test.ts" block_start="^// #region generate-call " block_end="^// #endregion$"-->
```ts
// src/titles.ts
import { Middleware } from 'litedbmodel';
import './user-repo.generated.js'; // UserRepo runs the generated code from here on
import { UserRepo } from './user-repo.js';

export function titlesOf(id: bigint): Promise<(string | undefined)[]> {
  return Middleware.run(async () => {
    const user = await UserRepo.withPosts(id);
    return ((await user?.posts) ?? []).map((post) => post.title);
  });
}
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-111"-->
For the other languages, set `lang` to `'rust'`, `'python'` or `'php'`: see [Go](./go/README.md) · [Rust](./rust/README.md) ·
[Python](./python/README.md) · [PHP](./php/README.md). A method that cannot be generated is reported when you generate:
TypeScript names it on the console and runs it as you wrote it (generating fails only when no method can be generated);
for the other languages generating fails and names each place. See [Usage](./docs/usage.md) for more on `@behavior` methods.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-147"-->
### Reading a relation of a returned row

A relation the method did not read can still be read from the returned row, in every language. It is read on its first
use, by one statement for all the rows of the same read. Reading a relation in the method (`await user?.posts`) only
reads it ahead: the type and the way you read it stay the same.

On the class above, whose method reads the posts ahead, in TypeScript (where the property is a `Promise`), Go, Rust,
Python and PHP:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-generate.test.ts" block_start="^\s*// #region generate-relation " block_end="^\s*// #endregion$"-->
```ts
const user = await UserRepo.withPosts(1n);
const titles = ((await user?.posts) ?? []).map((post) => post.title);
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="go/examples/usage_test.go" region="readme-relation" lang="go"-->
```go
user, err := userrepo.WithPosts(ctx, 1)
if err != nil {
	return err
}
if user != nil {
	posts, err := user.Posts(ctx)
	if err != nil {
		return err
	}
	for _, post := range posts {
		titles = append(titles, *post.Title)
	}
}
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/examples.rs" region="readme-relation" lang="rust"-->
```rust
if let Some(user) = user_repo::withPosts(1)? {
    for post in user.posts()? {
        titles.push(post.title.clone());
    }
}
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="python/tests/test_examples.py" region="readme-relation" lang="python"-->
```python
user = user_repo.with_posts(1)
titles = [post.title for post in user.posts] if user else []
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="php/tests/ExamplesTest.php" region="readme-relation" lang="php"-->
```php
$user = $repo::withPosts(1);
$titles = array_map(static fn ($post) => $post->title, $user?->posts() ?? []);
```
<!--@embedoc:end-->

## Query-Based Models

<!--@embedoc:explanation id="DOC-117"-->
A model can read from a query instead of a table: an aggregation, a JOIN or a CTE is then read with `find()`, `findOne()`
and `count()`, with conditions, an order, a `limit` and an `offset`.

- **A query with no argument**: make a view in the database and declare a model of it.
- **A query with arguments**: return `this.withQuery(…)` from a static method. The arguments are bound as parameters;
  write the conditions on them inside the query.
- **A query used in one place**: `Model.query(sql, params)` gives instances of the model.

The type of a column of the result is the one the model declares: `@column.bigint()` for a `COUNT` or a `SUM` of
integers, `@column.decimal()` for an `AVG`.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-values.test.ts" block_start="^\s*// #region DBModel\.find query-model-view-model$" block_end="^\s*// #endregion$"-->
```ts
// A view holds the query of an aggregate with no argument; the column types are those of the model
@model('user_order_counts')
class UserOrderCountModel extends DBModel {
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.bigint() order_count?: bigint;
}
const UserOrderCount = UserOrderCountModel.asModel();
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-values.test.ts" block_start="^\s*// #region DBModel\.find query-model-view$" block_end="^\s*// #endregion$"-->
```ts
// CREATE VIEW user_order_counts AS SELECT user_id, COUNT(*) AS order_count FROM orders GROUP BY user_id
const busy = await UserOrderCount.find([[`${UserOrderCount.order_count} >= ?`, 1n]], { order: UserOrderCount.order_count.desc(), limit: 10 });
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-values.test.ts" block_start="^\s*// #region DBModel\.withQuery query-model-argument-model$" block_end="^\s*// #endregion$"-->
```ts
// A query with an argument is filtered inside the query
@model('status_totals')
class StatusTotalModel extends DBModel {
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.bigint() total?: bigint;
  @column.decimal() average?: string;

  static ofStatus(status: string) {
    return this.withQuery(sql`
      SELECT ${Order.user_id}, SUM(${Order.id}) AS total, AVG(${Order.id}) AS average
      FROM ${Order} WHERE ${Order.status} = ${status}
      GROUP BY ${Order.user_id}`);
  }
}
const StatusTotal = StatusTotalModel.asModel();
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-values.test.ts" block_start="^\s*// #region DBModel\.withQuery query-model-argument$" block_end="^\s*// #endregion$"-->
```ts
const paid = await StatusTotal.ofStatus('paid').find([[`${StatusTotal.total} > ?`, 0n]]);
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-values.test.ts" block_start="^\s*// #region DBModel\.query query-model-once$" block_end="^\s*// #endregion$"-->
```ts
const rows = await User.query('SELECT u.* FROM users u JOIN orders o ON o.user_id = u.id WHERE o.status = ?', ['paid']);
```
<!--@embedoc:end-->

## Column Decorators

<!--@embedoc:explanation id="DOC-145"-->
`@column.bigintArray()` declares a `BIGINT[]` column (JSON text on MySQL and SQLite). Its value is `(bigint | null)[]`:
values past the safe integers of a `number` are read and written as they are. `@column.intArray()` gives `number[]`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-29" heading="###"-->
### Declare DATE and DATETIME columns separately

Databases distinguish date-only from datetime columns, and so do the decorators. Both read back as a
string, but a different one — pick the family that matches the column: `@column.datetime()` for a
`TIMESTAMPTZ` column reads `2024-06-15 10:30:00+00`, `@column.date()` for a `DATE` column reads `2024-06-15`.
Do not declare a `DATE` column with `@column.datetime()`: that family writes a `Date` as an instant, not as a
calendar date.

On write (PostgreSQL), `@column.datetime()` sends a `Date` as ISO 8601 UTC (`2024-06-15T10:30:00.000Z`) and
`@column.date()` sends the text of a day (`2024-06-15`) and takes no `Date`: which day one is in depends on the time zone, which
`formatLocalDate(at)` and `formatUTCDate(at)` name.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-dates.test.ts" block_start="^// #region model date-columns$" block_end="^// #endregion$"-->
```ts
// Declare a date-only column with date(), which takes the text of a day, and a point in time with datetime(); both read back as strings
@model('example_events')
class EventModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.datetime() created_at?: string;
  @column.date() held_on?: string;
}
const Event = EventModel.asModel();

async function save(createdAt: Date, heldOn: Date) {
  await DBModel.transaction(() => Event.create([[Event.id, 1n], [Event.created_at, createdAt], [Event.held_on, formatLocalDate(heldOn)]]));
  const [event] = await Event.find([[Event.id, 1n]]);
  return event!;
}
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-30" heading="###"-->
### Parsing a datetime

Parse a datetime when you need a `Date`: `new Date(user.created_at)`. PostgreSQL returns
`2024-06-15 10:30:00+00` — a space, not a `T`; `new Date()` accepts that form as-is. Do not "repair"
it into `2024-06-15T10:30:00+00`, which is an `Invalid Date` (a `T` form needs `+00:00`).

A string from a column with **no** timezone (`timestamp`, MySQL `datetime`) has no offset to parse, so
`new Date()` reads it as LOCAL time. Declare the column `timestamptz` when the value is an instant —
that is a schema decision no client-side conversion can substitute for.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-35"-->
Connections, TypeScript settings and conditions are in [Usage](./docs/usage.md); every class, function,
option and error, with examples, in the [API reference](./docs/api/README.md). Model columns can be generated
from SQL DDL with [litedbmodel-gen](https://www.npmjs.com/package/litedbmodel-gen).

[Security](./SECURITY.md) · [Changelog](./CHANGELOG.md) · [Releasing](./RELEASING.md)
<!--@embedoc:end-->

## License

<!--@embedoc:explanation id="DOC-36"-->
MIT
<!--@embedoc:end-->
