[API](../README.md) / DBBase

# Struct: DBBase

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

A database [`DBModel::create_db_base`] registered (the class the TypeScript `createDBBase` returns): its
transactions and writer reads. Its generated functions name it by the same `connection`.

## Implements

- `Debug`
- `Clone`

## Methods

### acquire\_connection()

```rust
pub fn acquire_connection(&self) -> Result<crate::AcquiredConnection, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::acquire_connection`] for this database.

#### Returns

`Result<crate::`[`AcquiredConnection`](../classes/AcquiredConnection.md)`,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### pool\_status()

```rust
pub fn pool_status(&self) -> Result<Option<crate::PoolStatus>, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::pool_status`] of this database.

#### Returns

`Result<Option<crate::`[`PoolStatus`](../classes/PoolStatus.md)`>,`[`BehaviorError`](../classes/BehaviorError.md)`>`

***

### connection()

```rust
pub fn connection(&self) -> &str
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

The name the database is registered under.

#### Returns

`&str`

***

### transaction()

```rust
pub fn transaction<R>(&self, f: impl Fn() -> Result<R, BehaviorError>, options: TransactionOptions) -> Result<R, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::transaction`] on this database.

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

### execute()

```rust
pub fn execute(&self, sql: &str, params: &[Value]) -> Result<RawResult, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::execute`] on this database.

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
pub fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::query`] on this database.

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
pub fn in_transaction(&self) -> bool
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::in_transaction`] of this database.

#### Returns

`bool`

***

### with\_writer()

```rust
pub fn with_writer<R>(&self, f: impl FnOnce() -> R) -> Result<R, BehaviorError>
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

[`DBModel::with_writer`] for this database's reads.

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

