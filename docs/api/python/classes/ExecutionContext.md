[API](../README.md) / ExecutionContext

# Class: ExecutionContext

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

The execution context threaded through the leaf transport and the central execute/run
seam in place of a raw :class:`Driver`. It carries the
connection provider (the primary driver + an optional pinned tx connection), the middleware chain,
and derives a tx-scoped ctx via :meth:`with_connection`.

ctx propagation (§3, Python-idiomatic) is via a module-level :data:`contextvars.ContextVar`: a
transaction pins its owned connection into a derived ctx and runs the body inside
:func:`run_with_pinned_contexts`, so a concurrent execution scope (a distinct thread) sees its OWN
contextvar value — its own tx connection — never another's. The pin is keyed by the ctx's owner
(:meth:`pin_owner`), so a ctx of another owner (another database) never sees it.

## Phase C routing (#90) — reader/writer + named-DB + writer scope

An OPTIONAL ``routing`` (a ``litedbmodel_runtime.connection_routing.RoutingConfig``) completes
``connection_for``'s resolution steps 2-4 (reader/writer split, named-DB, writer scope). Absent ⇒
the byte-identical Phase A/B single-``driver`` path (``context_for_driver`` builds NO routing). The
active-tx pin STILL comes first (step 1) — a transaction runs entirely on ONE pinned writer
connection, so a statement naming a DIFFERENT database is rejected there rather than routed. Only when
routing IS present does ``connection_for`` consult the registry; the driver-only ctors keep working
unchanged.

## Constructors

### constructor

```python
def __init__(self, driver: Optional[Driver], middleware: MiddlewareChain, pinned: Optional[Connection]=None, read_only: bool=False, routing: Optional[Any]=None, connection: Optional[str]=None) -> None
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `driver` | `Optional[`[`Driver`](../interfaces/Driver.md)`]` |  |
| `middleware` | `MiddlewareChain` |  |
| `pinned?` | `Optional[Connection]` | **Default** `None` |
| `read_only?` | `bool` | **Default** `False` |
| `routing?` | `Optional[Any]` | **Default** `None` |
| `connection?` | `Optional[str]` | **Default** `None` |

#### Returns

`None`

## Accessors

### driver

The primary driver (for the pooled read fan-out, which needs a thread-shared driver — the
tx path never fans out, so this is the non-tx provider). ``None`` for a routing-only ctx built
via ``set_config`` (the routed tx path acquires from the target connection's writer pool).

***

### routing

The Phase C routing config (the registry), or ``None`` on the single-driver
Phase A/B path.

***

### connection\_name

The database the transactions of the ctx open on, ``None`` for the default one.

## Methods

### pin\_owner()

```python
def pin_owner(self) -> object
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

The identity a transaction pinned for this ctx is keyed by (:func:`current_context`). On the
single-driver path it is the driver: every ctx over that driver (each :func:`context_for_driver`
of it, every derivation) shares its connection and so its transaction. On a routed ctx it is the
routing config: a routed transaction opens on the writer of a NAMED connection, so no single
driver names it; every ctx over this config joins it, while a ctx over another config does not.

#### Returns

`object`

***

### in\_transaction()

```python
def in_transaction(self) -> bool
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Is this a tx-scoped ctx (a pinned connection is present)? This is the Python analogue of
the TS async-local "inside a transaction" marker — the write=tx guard reads it (via the
ambient contextvar), and the public :func:`transaction` boundary reads it for NESTED-tx join
detection.

#### Returns

`bool`

***

### ran\_by\_hand()

```python
def ran_by_hand(self, sql: str, failed: bool=False) -> None
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

``sql``, written by hand, ran on this ctx, or ``failed``: in a transaction it may have ended it.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `str` |  |
| `failed?` | `bool` | **Default** `False` |

#### Returns

`None`

***

### caller\_transaction()

```python
def caller_transaction(self) -> bool
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Did the CALLER begin a transaction on its own connection?

#### Returns

`bool`

***

### read\_only()

```python
def read_only(self) -> bool
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Is this a READ-ONLY-scoped ctx (Phase B / #84 write=tx guard)? A write here is REJECTED
(:class:`WriteInReadOnlyContextError`). Derived via :meth:`with_read_only`.

#### Returns

`bool`

***

### with\_read\_only()

```python
def with_read_only(self) -> 'ExecutionContext'
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Derive a READ-ONLY-scoped ctx (mirror v1 ``withWriter`` / the TS ``withReadOnly`` / rust/go
``with_read_only``): reads are allowed, but ANY write that passes the write check
(:func:`check_write`, which the write leaves of generated code do) is rejected with
:class:`WriteInReadOnlyContextError`. A tx-scoped ctx INHERITS its pinned connection + driver +
middleware; a Transaction() opened inside a read-only scope stays read-only (v1 parity).

#### Returns

`'ExecutionContext'`

***

### connection\_for()

```python
def connection_for(self, intent: StatementIntent=READ_INTENT) -> Connection
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Resolve WHICH connection a statement runs on (§3). Resolution order (first match wins):

1. the tx-owned (pinned) connection — inside a tx it serves every statement of the tx's own database,
   because a transaction is ONE
   connection. A statement naming a DIFFERENT database than the transaction opened on therefore
   cannot be honored and is LOUD (:func:`~litedbmodel_runtime.connection_routing.assert_tx_db_agrees`);
   an unnamed one, and one naming the SAME database, run on the pin.
2-4. when Phase C routing is present: named-DB → reader/writer split → withWriter
   (:func:`litedbmodel_runtime.connection_routing.resolve_pool`), running the statement on ONE
   pooled connection per statement (the read fan-out).
otherwise (no routing): the primary driver — the byte-identical Phase A/B single-DB path.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `intent?` | `StatementIntent` | **Default** `READ_INTENT` |

#### Returns

`Connection`

***

### with\_connection()

```python
def with_connection(self, conn: Connection, tx: bool) -> 'ExecutionContext'
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Derive a tx-scoped ctx pinning ``conn`` (every statement of the tx's own database (an unnamed one, or one naming that database) resolves it while ``tx`` is True).
The derived ctx shares the primary driver + middleware chain + routing, and INHERITS the
read-only marker (a tx opened inside a read-only scope stays read-only — v1 parity). This is the
Python analogue of the TS ``withConnection(conn, tx)`` / go ``WithTxConnection`` / rust
``with_tx_connection``.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `Connection` |
| `tx` | `bool` |

#### Returns

`'ExecutionContext'`

***

### outside\_transactions()

```python
def outside_transactions(self, connection: Optional[str]) -> 'ExecutionContext'
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Derive a ctx of the database ``connection`` that runs outside the transactions that are open.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `connection` | `Optional[str]` |

#### Returns

`'ExecutionContext'`

***

### with\_connection\_name()

```python
def with_connection_name(self, connection: Optional[str]) -> 'ExecutionContext'
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Derive a ctx whose transactions route to the NAMED connection ``connection`` (Phase C-2): the
routed tx path acquires the tx-owned connection from THIS named connection's writer pool. ``None``
⇒ the default connection. A no-op shape change on the single-driver path (routing is ``None``).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `connection` | `Optional[str]` |

#### Returns

`'ExecutionContext'`

***

### begin\_tx()

```python
def begin_tx(self, check_attempts: int=0) -> 'TxConnection'
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

Acquire + OWN the tx connection for THIS ctx (§3). On the single-driver Phase A/B path this
delegates to ``driver.begin_tx``. When Phase C routing is present the tx acquires ONE connection
from the target NAMED connection's WRITER pool (:attr:`_connection` → the writer pool of that
registry pair), so a named-DB transaction runs entirely on ONE pinned writer connection: every
UNNAMED in-body statement resolves the pin, one that names THIS connection does too, and one naming
a DIFFERENT database is rejected (a transaction cannot span two databases).

tx-control (the isolation SET / BEGIN / COMMIT / ROLLBACK) is issued THROUGH the seam on the
pinned connection by :func:`with_transaction_decided` (Phase D / #95, middleware-visible), NOT
here — this method only acquires + owns the connection.

``check_attempts`` > 0 (a retry after a connection error): the pool may still hold dead connections
after a failover or a restart, so each acquired connection is first sent a harmless ``SELECT 1``
(directly on the connection, not through the middleware); one that fails it is destroyed and another
acquired, at most ``check_attempts`` in all, and the last probe's error is raised when every one
failed. The probe only shows the connection is usable, not whether the failed statement ran on the
server. ``0`` ⇒ no probe (a first attempt). Twin of the TS ``acquireCheckedConnection``.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `check_attempts?` | `int` | **Default** `0` |

#### Returns

`'TxConnection'`

