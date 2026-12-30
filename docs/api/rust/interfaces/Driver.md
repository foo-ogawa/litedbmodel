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
pooled driver (PostgreSQL) hands one out (no `BEGIN`, like [`Driver::acquire_tx`]), `Ok(None)` for a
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

The connection's SQL dialect (`"sqlite"` / `"postgres"`) — a CONNECTION property,
not a per-op flag. The native-codegen exec seam reads it (via the ctx's driver) to resolve the
dialect placeholder style (`?`→`$N` for postgres, via [`crate::sql_render::render_placeholders`])
AT RUNTIME, after the final SQL is assembled — so the generated modules bake dialect-NEUTRAL `?`
and the ONE runtime exec point does the renumber (no per-op / generation-time split). Defaults to
`"sqlite"` (the in-proc conformance driver); the live PostgreSQL drivers + wrappers override.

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
(PostgreSQL) checks out ONE pooled connection and pins it in the handle, so concurrent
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

Begin a transaction and run the isolation statements on its connection. PostgreSQL sets the isolation level immediately after BEGIN.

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
live drivers (PostgreSQL) OVERRIDE this to check out one pooled connection with NO BEGIN.

#### Returns

`Result<Box<dyn TxConnection + '_>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

