[API](../README.md) / remove\_method\_hook

# Function: remove\_method\_hook()

```rust
pub fn remove_method_hook(token: u64) -> bool
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Take off the method hook [`register_method_hook`] gave `token` for, in this scope (or, outside one, in the process).
`false` when it is not registered here.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `token` | `u64` |

## Returns

`bool`

