[API](../README.md) / AcquiredConnection

# Struct: AcquiredConnection

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The writer connection of a database, taken by the application for transactions
([`TransactionOptions::connection`](crate::TransactionOptions::connection)) so that connections are taken in the order of
the calls. The request scope keeps it.

## Implements

- `Debug`
- `Clone`

## Methods

### release()

```rust
pub fn release(&self)
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

End the use of the connection: it stays with the request scope.

***

### discard()

```rust
pub fn discard(&self)
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

End the use of the connection after a failure of it, once: it is dropped, and what follows in the scope runs on another
one.

