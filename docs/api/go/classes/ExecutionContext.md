[API](../README.md) / ExecutionContext

# Struct: ExecutionContext

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

ExecutionContext is threaded (via context.Context, the Go-idiomatic decision — §3 table) through
the leaf transport and the central seamExecute/seamRun seam in place of a
raw `db SQLDB`. It carries the connection provider (the primary db + an optional pinned tx
connection), the middleware chain, and derives a tx-scoped ctx via [ExecutionContext.withTxConnection].

It also carries a context.Context (Go-idiomatic ctx propagation): the SAME Context flows into the
derived tx-scoped ctx so a future cancellation / deadline (Phase C) threads through the seam
without a signature change.

## Methods

### Context()

```go
func (c *ExecutionContext) Context() context.Context
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

Context returns the Go context.Context this ExecutionContext rides.

#### Returns

`context.Context`

***

### InTransaction()

```go
func (c *ExecutionContext) InTransaction() bool
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

InTransaction reports whether this is a tx-scoped ctx (a pinned connection is present). This is
the explicit-ctx analogue of the TS async-local "inside a transaction" marker — the write=tx guard
reads it, and the public [Transaction] boundary reads it for NESTED-tx join detection.

#### Returns

`bool`

***

### ReadOnly()

```go
func (c *ExecutionContext) ReadOnly() bool
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

ReadOnly reports whether this is a READ-ONLY-scoped ctx (Phase B / #83 write=tx guard). A write
here is REJECTED ([writeInReadOnly]) — the explicit-ctx analogue of the TS `withReadOnly` / v1
`withWriter` read-only marker. Derived via [ExecutionContext.WithReadOnly].

#### Returns

`bool`

***

### WithConnectionName()

```go
func (c *ExecutionContext) WithConnectionName(name string) *ExecutionContext
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

WithConnectionName derives a ctx whose TRANSACTIONS open on the NAMED connection `name` (Phase C-2
multi-DB): [ExecutionContext.acquireTxConnection] then checks the tx's owned connection out of THAT
registry pair's WRITER pool, so the whole BEGIN…COMMIT — and every statement in the body
of the tx's own database, which resolves the pin — runs on it. A statement naming a DIFFERENT database is rejected ([namedDBDisagreesWithTx]): a transaction cannot span two. "" ⇒ the default
connection; a no-op shape change on the single-db path (routing nil). Reads/writes OUTSIDE a transaction still name their DB per statement
([statementIntent.DB]) — this answers the one question a statement intent cannot reach, because a
transaction is opened by the boundary, not by a statement. Shares the primary db + middleware + Go
context + pinned tx connection + routing + writer/read-only markers. Go analogue of python
`with_connection_name`; the `connection` argument of rust `transaction_on` / the TS
`withTransactionAsync` / php `routedTransaction` names the same thing.

Inside a transaction it is the ctx of the transaction already open on that database, or, when there is none, one
outside any, whose Transaction opens its own.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `string` |

#### Returns

`*ExecutionContext`

***

### WithReadOnly()

```go
func (c *ExecutionContext) WithReadOnly() *ExecutionContext
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

WithReadOnly derives a READ-ONLY-scoped ctx (mirror v1 `withWriter` / the TS `withReadOnly` / rust
`with_read_only`): reads are allowed, but ANY write that passes the write check ([checkWrite], which the
write leaves of generated code do) is rejected with [writeInReadOnly]. Used for a
writer-pinned read scope that must never accidentally mutate. Shares the primary db + middleware +
Go context + pinned tx connection.

#### Returns

`*ExecutionContext`

***

### WithWriter()

```go
func (c *ExecutionContext) WithWriter() *ExecutionContext
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

WithWriter derives a WRITER-scoped ctx for the default database (Phase C / #89 — the go analogue of the
TS `withWriter`): every READ of that database this ctx issues routes to its WRITER pool (read-your-writes
without replication lag); the reads of the other databases keep their own routing. Because it ALSO sets
the read-only marker, ANY write that passes the write check ([checkWrite]) is rejected
with [writeInReadOnly] (v1 parity — withWriter reads never mutate). Inside a transaction the tx-owned
connection already wins in connectionFor, so WithWriter there is a no-op on routing (matches v1 :2941).
Shares the primary db + middleware + Go context + pinned tx connection + routing.

#### Returns

`*ExecutionContext`

