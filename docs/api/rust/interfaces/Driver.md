[API](../README.md) / Driver

# Trait: Driver

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

The synchronous SQL-driver seam (mirrors the TS `SqliteDb`).

## Methods

### pool\_status()

```rust
fn pool_status(&self) -> Option<PoolStatus>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

How many connections the driver has open and how many of them are free; `None` for a driver without a pool.

#### Returns

`Option<`[`PoolStatus`](../classes/PoolStatus.md)`>`

***

### prepare()

```rust
fn prepare(&self, sql: &str) -> Box<dyn PreparedStatement + '_>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |

#### Returns

`Box<dyn`[`PreparedStatement`](../interfaces/PreparedStatement.md)`+ '_>`

***

### pinned\_connection()

```rust
fn pinned_connection(&self) -> Result<Option<Box<dyn TxConnection + Send + '_>>, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

An owned connection a request scope can keep for its statements and move between threads: a
pooled driver (PG/MySQL) hands one out (no `BEGIN`, like [`Driver::acquire_tx`]), `Ok(None)` for a
driver whose only connection is the driver itself (the in-proc sqlite seam), which a scope serves
through [`Driver::prepare`]. Default `Ok(None)`.

#### Returns

`Result<Option<Box<dyn TxConnection + Send + '_>>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### dialect()

```rust
fn dialect(&self) -> &'static str
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

The connection's SQL dialect (`"sqlite"` / `"postgres"` / `"mysql"`) — a CONNECTION property,
not a per-op flag. The native-codegen exec seam reads it (via the ctx's driver) to resolve the
dialect placeholder style (`?`→`$N` for postgres, via [`crate::sql_render::render_placeholders`])
AT RUNTIME, after the final SQL is assembled — so the generated modules bake dialect-NEUTRAL `?`
and the ONE runtime exec point does the renumber (no per-op / generation-time split). Defaults to
`"sqlite"` (the in-proc conformance driver); the live PG/MySQL drivers + wrappers override.

#### Returns

`&'static str`

***

### begin\_tx()

```rust
fn begin_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

Begin a transaction, returning an OWNED [`TxConnection`] handle (§3 per-execution connection
ownership — the rust analogue of v1 `PoolTransaction`). BEGIN is issued when the handle is
built. A single-connection driver (the in-proc `rusqlite` seam) forwards every tx statement +
the final COMMIT/ROLLBACK to its one connection (`forwarding_tx`). A POOLED live driver
(PG/MySQL) checks out ONE pooled connection and pins it in the handle, so concurrent
transactions each own a DISTINCT connection ⇒ isolated (the old driver-global `writer` slot is
gone). Every implementor MUST issue BEGIN in this method so the returned handle is live.

#### Returns

`Result<Box<dyn TxConnection + '_>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### begin\_tx\_isolated()

```rust
fn begin_tx_isolated(&self, before_begin: &[String], after_begin: &[String]) -> Result<Box<dyn TxConnection + '_>, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

Begin a transaction with an isolation-level prelude (Phase B / #82). `before_begin` statements
run on the newly-acquired OWNED connection BEFORE its `BEGIN` (MySQL `SET TRANSACTION
ISOLATION LEVEL …`, which scopes the very next tx); `after_begin` statements run as the FIRST
statements inside the just-opened tx (Postgres `SET TRANSACTION ISOLATION LEVEL …`, valid as
the leading statement). Both empty ⇒ identical to [`Driver::begin_tx`] (the Phase A path).

The default implementation composes it from the primitives already every driver has: the
`before_begin` statements ride the (soon-to-own) connection via a throwaway prepared run — but
since a pooled driver has no way to run a statement on a specific not-yet-owned connection, the
robust default acquires the tx first (plain BEGIN), then runs BOTH slots on the OWNED handle.
For MySQL this is WRONG (its SET must precede BEGIN), so [`crate::livedb::MysqlDriver`]
OVERRIDES this to acquire → SET → BEGIN in the right order. The single-connection
`forwarding_tx` and Postgres use the default (PG's isolation SET is valid post-BEGIN).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `before_begin` | `&[String]` |
| `after_begin` | `&[String]` |

#### Returns

`Result<Box<dyn TxConnection + '_>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### acquire\_tx()

```rust
fn acquire_tx(&self) -> Result<Box<dyn TxConnection + '_>, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

Acquire an OWNED tx connection WITHOUT issuing BEGIN (#93 / owner option A). The Phase D tx
runtime pins THIS connection, then issues the isolation SET + `BEGIN` + `COMMIT`/`ROLLBACK`
THROUGH the central seam (`run(txctx, …)`), so a registered middleware observes the tx-control —
full TS parity (TS issues `runAsync(txCtx, 'BEGIN'/'COMMIT'/…)`). The connection is the SAME one
every body statement of the tx's own database (and the seam-issued tx-control) resolves via
`connection_for` — one naming a DIFFERENT database is rejected there instead — so
per-execution ownership + the concurrent-tx isolation are UNCHANGED — only WHERE the BEGIN/COMMIT
text is issued from moved (into the seam), not which connection runs it.

The default acquires the SAME owned connection [`Driver::begin_tx`] does, but SUPPRESSES the
BEGIN: it wraps a freshly-acquired connection in a handle that runs no BEGIN. A single-connection
driver (sqlite) has nothing to acquire — it returns a bare forwarding handle (no BEGIN). Pooled
live drivers (PG/MySQL) OVERRIDE this to check out one pooled connection with NO BEGIN.

#### Returns

`Result<Box<dyn TxConnection + '_>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

