[API](../README.md) / Dyn

# Struct: Dyn

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

An opaque, type-erased argument the method hooks pass around: the operation's model and args. A hook
may inspect (downcast) or pass them through.

## Methods

### new()

```rust
pub fn new<T: std::any::Any + Send>(v: T) -> Self
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Wrap a value as an opaque method-hook argument.

#### Type Parameters

| Type Parameter |
| ------ |
| `T` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `v` | `T` |

#### Returns

`Self`

***

### unit()

```rust
pub fn unit() -> Self
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The unit `Dyn` (a `model`-less method call).

#### Returns

`Self`

***

### downcast\_ref()

```rust
pub fn downcast_ref<T: std::any::Any>(&self) -> Option<&T>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Downcast to a concrete type.

#### Type Parameters

| Type Parameter |
| ------ |
| `T` |

#### Returns

`Option<&T>`

