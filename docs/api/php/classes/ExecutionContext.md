[API](../README.md) / ExecutionContext

# Class: ExecutionContext

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The execution context threaded through the leaf transport and the central execute/run
seam in place of a raw `\PDO`. It carries the
connection provider (the primary driver + an optional pinned tx connection), the middleware chain,
and derives a tx-scoped ctx via {@see withConnection()}.

ctx propagation (§3) is via an **explicit argument** — PHP has no AsyncLocalStorage / contextvars,
so the ctx is threaded down every call rather than stored ambiently. A transaction pins its owned
connection into a derived ctx and passes THAT ctx to the body.

NOT `final`: `connectionFor` is the sanctioned extension point — B/C/D subclass it to add
reader/writer split (§3-2/3) + named-DB routing (§3-4) without touching the seam, and the #79
atomicity mutation proof subclasses it to mis-route a tx write (proving the ownership assertion has
teeth). Phase A's own resolution is the single-DB / tx-owned case below.

## Constructors

### constructor

```php
public function __construct(PdoDriver $driver, MiddlewareChain $middleware, ?Connection $pinned = null, bool $readOnly = false)
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The context statements run on: the driver, the middleware chain, and the pinned transaction or read-only marker.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `driver` | `PdoDriver` |  |
| `middleware` | [`MiddlewareChain`](../classes/MiddlewareChain.md) |  |
| `pinned?` | `?Connection` | the pinned tx connection (present ⇒ tx-scoped ctx; every statement **Default** `null` |
| `readOnly?` | `bool` | the READ-ONLY marker (Phase B / #85 write=tx guard — mirror v1 `withWriter` / **Default** `false` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="middleware"></a> `middleware` (readonly) | [`MiddlewareChain`](../classes/MiddlewareChain.md) |  | [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php) |
| <a id="given"></a> `given` | [`AcquiredConnection`](../classes/AcquiredConnection.md)`\|PDO\|null` | The connection the application gave the transaction of this ctx ({@see TransactionOptions::$connection}). | [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php) |
| <a id="outside"></a> `outside` | `bool` | Does the ctx run outside the transactions that are open? | [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php) |

## Methods

### driver()

```php
public function driver(): PdoDriver
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The primary driver (the non-tx provider; the tx path never fans out on PHP's single \PDO).

#### Returns

`PdoDriver`

***

### ranByHand()

```php
public function ranByHand(string $sql, bool $failed = false): void
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

`$sql`, written by hand, ran on this ctx, or `$failed`: in a transaction it may have ended it.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `failed?` | `bool` | **Default** `false` |

#### Returns

`void`

***

### pinOwner()

```php
public function pinOwner(): object
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The identity a transaction pinned for this ctx is keyed by ({@see TxAmbient}): the single `\PDO` its
transactions open on. Every ctx over that `\PDO` — each {@see Context::forPdo()} of it, every
derivation — shares that connection and so its transaction; a ctx over another `\PDO` does not.

#### Returns

`object`

***

### connectionName()

```php
public function connectionName(): ?string
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The database the transactions of this ctx open on, `null` for the default one.

#### Returns

`?string`

***

### inTransaction()

```php
public function inTransaction(): bool
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Is this a tx-scoped ctx (a pinned connection is present)?

#### Returns

`bool`

***

### callerTransaction()

```php
public function callerTransaction(): bool
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Did the CALLER begin a transaction on its own `\PDO`?

#### Returns

`bool`

***

### pinnedConnection()

```php
protected function pinnedConnection(): ?Connection
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The pinned tx connection (present ⇒ tx-scoped ctx; every statement of the tx's own database (an unnamed one, or one naming that database)
resolves it), or `null`. The sanctioned accessor for the {@see connectionFor()} extension point
(Phase C: the routing subclass {@see RoutingExecutionContext} reads it so STEP 1 — the tx pin — is
resolved BEFORE reader/writer/named-DB routing, and a statement naming a DIFFERENT database than
the transaction opened on is rejected there rather than routed). Protected: only a ctx subclass resolving
`connectionFor` needs it.

#### Returns

`?Connection`

***

### readOnly()

```php
public function readOnly(): bool
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Is this a READ-ONLY-scoped ctx (Phase B / #85 write=tx guard)? A write here is REJECTED
({@see WriteInReadOnlyContextError}). Derived via {@see withReadOnly()}.

#### Returns

`bool`

***

### withReadOnly()

```php
public function withReadOnly(): ExecutionContext
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Derive a READ-ONLY-scoped ctx (mirror v1 `withWriter` / the TS `withReadOnly` / rust/go/py
`with_read_only`): reads are allowed, but ANY write that passes the write check
({@see checkWrite()}, which the write leaves of generated code do) is rejected with
{@see WriteInReadOnlyContextError}. A tx-scoped ctx INHERITS its pinned connection + driver +
middleware; a transaction() opened inside a read-only scope stays read-only (v1 parity).

#### Returns

`ExecutionContext`

***

### connectionFor()

```php
public function connectionFor(StatementIntent $intent): Connection
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Resolve WHICH connection a statement runs on (§3): the tx-owned (pinned) connection, for every
statement of the tx's own database (a statement naming a DIFFERENT database is rejected); else the primary driver's connection. The reader/writer split and the named-DB registry live on the ROUTED
ctx ({@see RoutingExecutionContext}), so a statement that NAMES a database has nowhere to go here —
inside a transaction or out of it — and is LOUD, exactly as an unregistered name is on the routed
ctx ({@see ConnectionRegistry::pairFor()}). Running it on the primary connection instead would
execute it against a DIFFERENT database than its model declares, silently (#217).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `intent` | `StatementIntent` |

#### Returns

`Connection`

***

### withConnection()

```php
public function withConnection(Connection $conn, bool $tx): ExecutionContext
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Derive a tx-scoped ctx pinning `$conn` (every statement of the tx's own database (an unnamed one, or one naming that database)
resolves it while `$tx` is true). The
derived ctx shares the primary driver + middleware chain. The PHP analogue of the TS
`withConnection(conn, tx)` / go `WithTxConnection` / rust `with_tx_connection` / python
`with_connection`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `Connection` |
| `tx` | `bool` |

#### Returns

`ExecutionContext`

