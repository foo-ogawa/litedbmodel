[API](../README.md) / register\_method\_hook

# Function: register\_method\_hook()

```rust
pub fn register_method_hook<R, H>(kind: MethodKind, hook: H) -> u64 where R: 'static, H: MethodHook<R> + 'static
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Register a method hook of `kind` on the CURRENT scope (the process-global registry outside one). It
fires for [`run_method`] calls of the matching `kind` whose result type is `R` — a generated method's is
`usize`. Returns a token.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |
| `H` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `kind` | [`MethodKind`](../README.md#methodkind) |
| `hook` | `H` |

## Returns

`u64`

