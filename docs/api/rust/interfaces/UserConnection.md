[API](../README.md) / UserConnection

# Trait: UserConnection

Defined in: [src/user_connection.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/user_connection.rs)

A connection the application opened, for [`with_connection`]: how a statement runs on it. A failure is a
[`SqlFailure::of_code`] of the code the database gave it, by which a transaction runs again after a deadlock and a
duplicate key is told from another failure.

## Methods

### dialect()

```rust
fn dialect(&self) -> ConfigDialect
```

Defined in: [src/user_connection.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/user_connection.rs)

The database it is a connection to.

#### Returns

[`ConfigDialect`](../README.md#configdialect)

***

### query()

```rust
fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, SqlFailure>
```

Defined in: [src/user_connection.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/user_connection.rs)

The rows of a statement. Its params are written `$1`, `$2`, … on PostgreSQL and `?` on MySQL and SQLite; a list is a
[`Value::Arr`] on PostgreSQL, and its JSON text on the others. An integer is a [`Value::Int`], a `float` or a
`double` a [`Value::Float`], a boolean a [`Value::Bool`], bytes the base64 text of them, and any other value the text the
database writes for it (a date, a time, a `decimal`, a JSON document).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |
| `params` | `&[`[`Value`](../README.md#value)`]` |

#### Returns

`Result<Vec<`[`Row`](../classes/Row.md)`>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### execute()

```rust
fn execute(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>
```

Defined in: [src/user_connection.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/user_connection.rs)

Run a statement of no rows, `BEGIN` and `COMMIT` included: the rows it wrote, and on MySQL and SQLite the insert id.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |
| `params` | `&[`[`Value`](../README.md#value)`]` |

#### Returns

`Result<`[`RunInfo`](../classes/RunInfo.md)`,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### in\_transaction()

```rust
fn in_transaction(&self) -> bool
```

Defined in: [src/user_connection.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/user_connection.rs)

Has the application a transaction open on it? A write is then part of that transaction, and
[`DBModel::transaction`](crate::DBModel::transaction) fails: its `COMMIT` would end it.

#### Returns

`bool`

