[API](../README.md) / MiddlewareDescriptor

# Struct: MiddlewareDescriptor

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

A registered middleware: its (optional) SQL-level [`SqlHook`] and its (optional) per-scope STATE
factory. [`use_middleware`] / [`register_middleware`] register ONE of these. Built by [`create_middleware`]
from the ergonomic config, or hand-built. Mirrors the TS `MiddlewareDescriptor`.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="sql"></a> `sql` | `Option<Box<dyn`[`SqlHook`](../interfaces/SqlHook.md)`>>` | The SQL-level `execute` hook (design §4 level 1), if any. | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |

## Methods

### sql\_only()

```rust
pub fn sql_only(hook: Box<dyn SqlHook>) -> Self
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

A descriptor with only a SQL hook (no per-scope state).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `hook` | `Box<dyn`[`SqlHook`](../interfaces/SqlHook.md)`>` |

#### Returns

`Self`

