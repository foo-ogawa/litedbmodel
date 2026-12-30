[API](../README.md) / SqliteDriver

# Struct: SqliteDriver

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

An in-process `rusqlite` driver implementing the [`Driver`] seam.

This is the runnable conformance seam: it binds `?` placeholders positionally, so a
Postgres-tagged bundle's `$N` text is NOT what runs here — the exec/tx vectors run only the
SQLite-tagged bundles (the §10 promise: same IR + input → same RESULT regardless of dialect
text). PostgreSQL SQL-text conformance is proven on the render axis; live PostgreSQL execution is
the coordinated docker pass.

## Implements

- [`Driver`](../interfaces/Driver.md)

## Methods

### in\_memory()

```rust
pub fn in_memory(schema: &[String]) -> Result<Self, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

Open an in-memory database with foreign keys enforced and the given schema applied.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `schema` | `&[String]` |

#### Returns

`Result<Self,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### open()

```rust
pub fn open(path: &str) -> Result<Self, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

Open an on-disk database FILE with foreign keys enforced (the schema is already present — an
already-seeded file). The in-proc conformance seam over a persisted DB (used by the
native-codegen proof cell, which reads/mutates a seeded file to compare byte-for-byte with the
mode-2 oracle over the SAME file).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `path` | `&str` |

#### Returns

`Result<Self,`[`SqlFailure`](../classes/SqlFailure.md)`>`

