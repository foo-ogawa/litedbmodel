[API](../README.md) / DBModel

# Struct: DBModel

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

The class the application calls (the TypeScript `DBModel`).

The generated functions, [`DBModel::transaction`] and [`DBModel::with_writer`] run on the configuration
of [`DBModel::set_config`]. SQL runs inside a request scope ([`crate::middleware::Middleware::run`], or a
web server's `LiteDBModelLayer`); a transaction or a `with_writer` called outside one is a scope of its
own.

## Methods

### set\_config()

```rust
pub fn set_config(config: DBConfig, options: DBConfigOptions) -> Result<(), SqlFailure>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Configure the database once, at startup. Applies to the whole process; a second call replaces the
first: the default database's pools, its writer database and the logger are replaced, nothing of them
stays; the databases [`DBModel::create_db_base`] registered stay (calls already running keep the pools
they started on). The dialect comes from `driver`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`DBConfig`](../classes/DBConfig.md) |
| `options` | [`DBConfigOptions`](../classes/DBConfigOptions.md) |

#### Returns

`Result<(),`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### create\_db\_base()

```rust
pub fn create_db_base(config: DBConfig, options: DBConfigOptions) -> Result<DBBase, SqlFailure>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

A second database, registered under `options.connection`: the name a model's `connection` and the
statements of its generated functions carry. [`DBModel::set_config`] comes first (it configures the
default database and the process); the returned [`DBBase`] runs transactions on the named database.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`DBConfig`](../classes/DBConfig.md) |
| `options` | [`DBConfigOptions`](../classes/DBConfigOptions.md) |

#### Returns

`Result<`[`DBBase`](../classes/DBBase.md)`,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### transaction()

```rust
pub fn transaction<R>(f: impl Fn() -> Result<R, BehaviorError>, options: TransactionOptions) -> Result<R, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Run `f` in a transaction: COMMIT when it returns `Ok`, ROLLBACK when it returns `Err`. The
generated functions called inside run on the transaction's connection. `f` runs again after a
deadlock, a serialization failure or a lost connection, as `options` allow.

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `f` | `impl Fn() -> Result<R,`[`BehaviorError`](../classes/BehaviorError.md)`>` |
| `options` | [`TransactionOptions`](../classes/TransactionOptions.md) |

#### Returns

`Result<R,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### transaction\_on()

```rust
pub fn transaction_on<R>(db: Option<&str>, f: impl Fn() -> Result<R, BehaviorError>, options: TransactionOptions) -> Result<R, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::transaction`] on the connection named `db` (`None` ⇒ the default connection). Inside
a transaction of that database it joins the transaction. When `f` fails, its failure of the last attempt is
returned as it is.

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `db` | `Option<&str>` |
| `f` | `impl Fn() -> Result<R,`[`BehaviorError`](../classes/BehaviorError.md)`>` |
| `options` | [`TransactionOptions`](../classes/TransactionOptions.md) |

#### Returns

`Result<R,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### acquire\_connection()

```rust
pub fn acquire_connection() -> Result<crate::AcquiredConnection, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Take the writer connection of the default database for the request scope, so that connections are taken in the order of
the calls. Give it to a transaction as [`TransactionOptions::connection`], and end its use with
[`AcquiredConnection::release`](crate::AcquiredConnection::release).

#### Returns

`Result<crate::`[`AcquiredConnection`](../classes/AcquiredConnection.md)`,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### pool\_status()

```rust
pub fn pool_status() -> Result<Option<crate::PoolStatus>, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

How many connections the pool of the reads of the default database has open, and how many of them are free. Its writes
share the pool unless a writer is configured. `None` for a driver without a pool.

#### Returns

`Result<Option<crate::`[`PoolStatus`](../classes/PoolStatus.md)`>,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### execute()

```rust
pub fn execute(sql: &str, params: &[Value]) -> Result<RawResult, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Run a statement written by hand on the default database, and return its rows and its row count. Its values are written
`?`, or `$1` on PostgreSQL. In a transaction it is part of it; outside one it runs as well, a write too. A statement
that may write goes to the writer.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |
| `params` | `&[`[`Value`](../README.md#value)`]` |

#### Returns

`Result<`[`RawResult`](../classes/RawResult.md)`,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### query()

```rust
pub fn query(sql: &str, params: &[Value]) -> Result<Vec<Row>, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

The rows of [`DBModel::execute`], run inside the [`MethodKind::Query`](crate::MethodKind::Query) hooks.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |
| `params` | `&[`[`Value`](../README.md#value)`]` |

#### Returns

`Result<Vec<`[`Row`](../classes/Row.md)`>,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### in\_transaction()

```rust
pub fn in_transaction() -> bool
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Is this code in a [`DBModel::transaction`] of the default database? A transaction the application began on its driver
does not count, nor does one of another database. It never fails: outside a request, and before
[`DBModel::set_config`], it is `false`.

#### Returns

`bool`

***

### with\_writer()

```rust
pub fn with_writer<R>(f: impl FnOnce() -> R) -> Result<R, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Run `f` with the reads of the default database going to its writer (read-your-writes, no replica
lag); the reads of the other databases keep their own routing. Writes inside are rejected.

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `f` | `impl FnOnce() -> R` |

#### Returns

`Result<R,`[`BehaviorError`](../classes/BehaviorError.md)`>`

