[API](../README.md) / SqlHookFn

# Struct: SqlHookFn\<F\>

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Adapt a plain closure `Fn(sql, params, next) -> SeamResult` into a [`SqlHook`] (the ergonomic
registration form — the rust analogue of the TS `execute: (next, sql, params) => …` config field).

## Implements

- [`SqlHook`](../interfaces/SqlHook.md)

## Type Parameters

| Type Parameter |
| ------ |
| `F` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="0"></a> `0` | `F` |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |

