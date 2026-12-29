[API](../README.md) / ExecutionContext

# Struct: ExecutionContext\<'a, 't\>

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The execution context threaded (explicitly, by argument — the approved rust-idiomatic decision,
not a task-local) through generated read / write / transaction /
the relation walker in place of a raw `&dyn Driver`. It carries the connection provider (the
primary driver + an optional pinned tx connection), the middleware chain, and derives a tx-scoped
ctx via [`ExecutionContext::with_tx_connection`].

Lifetimes: `'a` borrows the primary driver + the middleware chain; `'t` borrows the pinned tx
connection (only present in a tx-scoped ctx). The base ctx has `'t == 'a` and no pin.

## Type Parameters

| Type Parameter |
| ------ |
| `'a` |
| `'t` |

## Methods

### new()

```rust
pub fn new(driver: &'a dyn Driver, middleware: &'a MiddlewareChain) -> Self
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Wrap a raw [`Driver`] with a caller-supplied [`MiddlewareChain`] (Phase A: pass an empty one;
Phase D: a registered chain). The primary = the driver, no pinned tx connection, a single DB.
Prefer [`for_driver`] when there is no middleware.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `driver` | `&'a dyn`[`Driver`](../interfaces/Driver.md) |
| `middleware` | `&'a MiddlewareChain` |

#### Returns

`Self`

***

### middleware()

```rust
pub fn middleware(&self) -> &MiddlewareChain
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The middleware chain this ctx carries (§4).

#### Returns

`&MiddlewareChain`

***

### driver()

```rust
pub fn driver(&self) -> &'a dyn Driver
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The primary driver (for the pooled read fan-out, which needs a `Sync` driver reference the
executor threads share — the tx path never fans out, so this is the non-tx provider).

#### Returns

`&'a dyn`[`Driver`](../interfaces/Driver.md)

***

### tx\_driver()

```rust
pub fn tx_driver(&self) -> Result<&'a dyn Driver, SqlFailure>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The WRITER driver a transaction runs against (Phase C / #88 named-DB tx routing — mirror the TS
`connectionPoolFor({write:true, db})`). A transaction is a write ⇒ the writer pool of the ctx's
OWN named connection ([`ExecutionContext::with_connection_name`]), or the default when it names
none. WITHOUT a routing config (base ctx) ⇒ the single primary driver (byte-identical Phase A/B).
Loud on an unregistered connection name.

The name comes off the CTX and nowhere else — the same single channel go's `acquireTxConnection`
and python's `begin_tx` read. It used to be a parameter, which the covered plane's boundary
([`crate::leaves::with_ambient_transaction`]) had no way to supply: `with_transaction_decided`
passed `None` and every covered transaction opened on the DEFAULT connection's writer (#217, the
rust half of go's #215).

#### Returns

`Result<&'a dyn`[`Driver`](../interfaces/Driver.md)`,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### with\_connection\_name()

```rust
pub fn with_connection_name(&self, name: Option<&str>) -> ExecutionContext<'a, 't>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Derive a ctx whose TRANSACTIONS open on the NAMED connection `name` (Phase C-2 multi-DB):
[`ExecutionContext::tx_driver`] then checks the tx's owned connection out of THAT connection's
WRITER pool, and the pin makes every statement in the body that belongs to that database run on it
(one naming a DIFFERENT database is rejected — a transaction cannot span two). `None` clears the
name (the default connection). The derived ctx shares everything else — driver, middleware, routing, pin,
writer/read-only markers.

This is the channel a transaction's target rides on, because a transaction has no statement to
carry it: a STATEMENT names its DB in its own [`StatementIntent`], and the covered plane's
boundary [`crate::leaves::with_ambient_transaction`] takes only a body. The go analogue is
`WithConnectionName`, the python one `with_connection_name`.

Inside a transaction it is a ctx of the transaction already open on that database, or, when there is none, one
outside any, whose transaction is its own.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `Option<&str>` |

#### Returns

`ExecutionContext<'a, 't>`

***

### in\_transaction()

```rust
pub fn in_transaction(&self) -> bool
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Is this a tx-scoped ctx (a pinned connection is present)? This is the explicit-ctx analogue of
the TS async-local "inside a transaction" marker — the write=tx guard reads it, and the public
[`transaction`] boundary reads it for NESTED-tx join detection.

#### Returns

`bool`

***

### read\_only()

```rust
pub fn read_only(&self) -> bool
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Is this a READ-ONLY-scoped ctx (Phase B / #82 write=tx guard)? A write here is REJECTED
([`crate::tx_options::write_in_read_only`]) — the explicit-ctx analogue of the TS `withReadOnly`
/ v1 `with_writer` read-only marker. Derived via [`ExecutionContext::with_read_only`].

#### Returns

`bool`

***

### with\_read\_only()

```rust
pub fn with_read_only(&self) -> ExecutionContext<'a, 't>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Derive a READ-ONLY-scoped ctx (mirror v1 `with_writer` / the TS `withReadOnly`): reads are
allowed, but ANY write that passes the write=tx check (which the write leaves of generated code do) throws
[`crate::tx_options::write_in_read_only`]. Used for a writer-pinned read scope that must never
accidentally mutate.

#### Returns

`ExecutionContext<'a, 't>`

***

### with\_writer()

```rust
pub fn with_writer(&self) -> ExecutionContext<'a, 't>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Derive a WRITER-scoped ctx for the default database (Phase C / #88 — mirror v1 `withWriter` / the TS
`withWriter`): every READ of that database this ctx issues routes to its WRITER pool (read-your-writes
without replication lag); the reads of the other databases keep their own routing. Because it ALSO
enters a read-only scope, ANY write that passes the write=tx check is
REJECTED ([`crate::tx_options::write_in_read_only`]). Nested `with_writer` is idempotent. Inside a
transaction the tx-owned connection already wins in `connection_for`, so a `with_writer` there is a
no-op on routing (matches v1). Threaded EXPLICITLY (the approved rust-idiomatic decision — no
task-local; the TS enters an async-local writer scope).

#### Returns

`ExecutionContext<'a, 't>`

***

### in\_writer\_scope()

```rust
pub fn in_writer_scope(&self) -> bool
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Is this ctx in a [`with_writer`] scope of the default database (its reads route to the writer,
writes rejected)?

#### Returns

`bool`

***

### routing()

```rust
pub fn routing(&self) -> Option<&'a RoutingConfig>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The routing config this ctx carries (Phase C / #88), if any. Absent ⇒ the base single-driver
path.

#### Returns

`Option<&'a`[`RoutingConfig`](../classes/RoutingConfig.md)`>`

***

### with\_tx\_connection()

```rust
pub fn with_tx_connection<'x>(&self, slot: &'x std::cell::RefCell<Option<Box<dyn TxConnection + 'a>>>) -> ExecutionContext<'a, 'x> where 't: 'x
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Derive a tx-scoped ctx pinning `slot` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while this ctx is used). The
derived ctx shares the primary driver + middleware chain + routing; `connection_for` returns the
pinned tx connection instead of the driver. `'x` is the borrow of the slot (shorter than `'a`,
the driver borrow the tx handle inside the slot holds).

#### Type Parameters

| Type Parameter |
| ------ |
| `'x` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `slot` | `&'x std::cell::RefCell<Option<Box<dyn TxConnection + 'a>>>` |

#### Returns

`ExecutionContext<'a, 'x>`

