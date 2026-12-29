[API](../README.md) / MethodHook

# Trait: MethodHook\<R\>

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

One method-level hook of result type `R`: `(model, next, args) -> R`. `model` is the operation's model
(a generated method's: its name, a `String`); `args` are the operation's arguments (a generated
method's: one [`MethodCall`]); `next(args)` runs the rest of the chain + the operation. A hook that does
not call `next` ends a generated method's operation with no row (a count with 0, a write with 0), and
what it returns is not read there.

## Extends

- `Send`
- `Sync`

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Methods

### wrap()

```rust
fn wrap(&self, model: &Dyn, next: &MethodNext<'_, R>, args: &[Dyn]) -> Result<R, SqlFailure>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `model` | `&`[`Dyn`](../classes/Dyn.md) |
| `next` | `&`[`MethodNext`](../README.md#methodnext)`<'_, R>` |
| `args` | `&[`[`Dyn`](../classes/Dyn.md)`]` |

#### Returns

`Result<R,`[`SqlFailure`](../classes/SqlFailure.md)`>`

