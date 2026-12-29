[API](../README.md) / LogReceiver

# Trait: LogReceiver

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

Receives the library's log messages; pass one as [`DBConfigOptions::logger`] (the TypeScript `LogReceiver`).
The statements the runtime runs are logged at `debug` (`SQL: <statement>` with its parameters, then
`Query completed in <n>ms, rows: <n>`), a failed one at `error`.

## Extends

- `Send`
- `Sync`

## Methods

### debug()

```rust
fn debug(&self, message: &str, args: &[&dyn std::fmt::Debug])
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `&str` |
| `args` | `&[&dyn std::fmt::Debug]` |

***

### info()

```rust
fn info(&self, message: &str, args: &[&dyn std::fmt::Debug])
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `&str` |
| `args` | `&[&dyn std::fmt::Debug]` |

***

### warn()

```rust
fn warn(&self, message: &str, args: &[&dyn std::fmt::Debug])
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `&str` |
| `args` | `&[&dyn std::fmt::Debug]` |

***

### error()

```rust
fn error(&self, message: &str, args: &[&dyn std::fmt::Debug])
```

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `&str` |
| `args` | `&[&dyn std::fmt::Debug]` |

