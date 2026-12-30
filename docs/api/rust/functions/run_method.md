[API](../README.md) / run\_method

# Function: run\_method()

```rust
pub fn run_method<R: 'static>(kind: MethodKind, model: Dyn, core: impl Fn(&[Dyn]) -> Result<R, crate::errors::SqlFailure>, args: &[Dyn]) -> Result<R, crate::errors::SqlFailure>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Run an ORM operation of KIND `kind` through the current scope's method hooks of result type `R`, then
execute `core`. The hooks fold first-registered-outermost, each getting `(model, next, args)`. No hook
⇒ `core(args)` verbatim.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `kind` | [`MethodKind`](../README.md#methodkind) |
| `model` | [`Dyn`](../classes/Dyn.md) |
| `core` | `impl Fn(&[`[`Dyn`](../classes/Dyn.md)`]) -> Result<R, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>` |
| `args` | `&[`[`Dyn`](../classes/Dyn.md)`]` |

## Returns

`Result<R, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

