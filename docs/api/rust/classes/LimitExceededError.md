[API](../README.md) / LimitExceededError

# Struct: LimitExceededError

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

A read that returned more rows than its hard limit (the TS `LimitExceededError`): it fails instead of loading
an unbounded set, or handing back a cut-off one. The read stops at the limit + 1, so the total can be more than
`count`. It is the [`std::error::Error::source`] of the `LIMIT_EXCEEDED` failure of a generated function.

## Implements

- `Debug`
- `Clone`
- `Display`
- [`Error`](../README.md#error)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="limit"></a> `limit` | `i64` | The hard limit. | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="count"></a> `count` | `i64` | The rows the read fetched. | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="context"></a> `context` | `String` | [`LIMIT_CONTEXT_FIND`] or [`LIMIT_CONTEXT_RELATION`]. | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="model"></a> `model` | `Option<String>` | The class of the model that is read, or that declares the relation. | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="relation"></a> `relation` | `Option<String>` | The name of the relation; `None` for a `find`. | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |
| <a id="message"></a> `message` | `String` | The text of the failure. | [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs) |

