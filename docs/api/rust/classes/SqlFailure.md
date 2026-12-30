[API](../README.md) / SqlFailure

# Struct: SqlFailure

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

A mapped SCP failure: SCP `kind`, honored bc Policy Kind, the SQLite code, a message.

## Implements

- `Debug`
- `Clone`
- `Display`
- [`Error`](../README.md#error)
- [`SqlError`](../interfaces/SqlError.md)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `kind` | `String` |  | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="policy"></a> `policy` | `String` |  | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="sqlite_code"></a> `sqlite_code` | `Option<String>` |  | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="message"></a> `message` | `String` |  | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="wrapped"></a> `wrapped` | `Option<std::sync::Arc<dyn std::error::`[`Error`](../README.md#error)`+ Send + Sync + 'static>>` | The live database driver's own error this failure maps (a `tokio_postgres::Error` / `sqlx::Error`), `None` for a failure the runtime raised itself. [`std::error::Error::source`] returns it, and [`SqlFailure::db_code`] reads the database's code from it. | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |

## Methods

### db\_code()

```rust
pub fn db_code(&self) -> Option<String>
```

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

The code the database gave the failure: the SQLSTATE on PostgreSQL (`"40P01"`), the error
number on MySQL (`"1213"`). `None` when the driver's error carries none (a lost connection, a
failure of the runtime itself). The kind of a failure ([`SqlFailure::of_driver`]), whether a
transaction may run again and whether the connection is lost are all read from it.

#### Returns

`Option<String>`

***

### of\_code()

```rust
pub fn of_code(code: Option<&str>, message: impl Into<String>) -> SqlFailure
```

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

The failure of a statement on a connection the application opened ([`UserConnection`](crate::UserConnection)), by the
code the database gave it: the SQLSTATE on PostgreSQL (`"40P01"`), the error number on MySQL (`"1213"`), the name of
the extended result code on SQLite (`"SQLITE_CONSTRAINT_UNIQUE"`). It has the kind that a failure of a connection of
this crate has. `None`: the database gave none.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `code` | `Option<&str>` |
| `message` | `impl Into<String>` |

#### Returns

`SqlFailure`

