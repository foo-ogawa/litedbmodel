[API](../README.md) / register\_middleware

# Function: register\_middleware()

```rust
pub fn register_middleware(mw: MiddlewareDescriptor) -> u64
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Native registration (design §4 "native 側でも登録可"): append a raw [`MiddlewareDescriptor`] to
the current-scope chain. The rust `register_middleware(mw)` API. Returns the handle-less token so a
caller can later read state if needed. Mirrors the TS `register`.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `mw` | [`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md) |

## Returns

`u64`

