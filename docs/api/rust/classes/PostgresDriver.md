[API](../README.md) / PostgresDriver

# Struct: PostgresDriver

Defined in: [src/livedb.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/livedb.rs)

A live Postgres driver: a `deadpool-postgres` pool over `tokio-postgres`, on a shared tokio
runtime. Reads check out a pooled connection per call (parallel-safe); a write-tx OWNS one pooled
connection for the BEGIN…COMMIT span via [`Driver::begin_tx`] (per-execution ownership §3 — no
driver-global writer slot).

## Implements

- [`Driver`](../interfaces/Driver.md)
- `ExecDdl`

## Methods

### connect()

```rust
pub fn connect(conn: &str) -> Result<Self, SqlFailure>
```

Defined in: [src/livedb.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/livedb.rs)

Connect with a libpq-style conn string, e.g.
"host=localhost port=5433 user=testuser password=testpass dbname=testdb".

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `&str` |

#### Returns

`Result<Self,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### connect\_with\_config()

```rust
pub fn connect_with_config(config: &ResolvedConnectionConfig) -> Result<Self, SqlFailure>
```

Defined in: [src/livedb.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/livedb.rs)

Connect from a resolved Phase C [`ResolvedConnectionConfig`] — the [`PoolFactory`] path (#88):
the pool SIZING (`max_pool` → `deadpool` pool size) is applied AT CONSTRUCTION so the config is
the SOLE source of the pool cap (a pre-built pool can no longer accept `maxPool`). Connection
params (host/port/database/user/password) flow from the config.

## Honest per-driver deviations (documented, not silently dropped)
  - **`min_pool`**: `deadpool-postgres` has no idle-floor / minimum-warm-connections knob (unlike
    `pg.Pool`'s `min`). It is a NO-OP here — the SIZING CAP that matters (`max_pool` →
    `PoolConfig::new(max)`) is honored. (The TS mysql2 factory documents the same for its own
    `minPool`.)
  - **`keep_alive` / `keep_alive_initial_delay_millis`**: `tokio-postgres`'s `Config` exposes TCP
    keepalive via `keepalives(bool)` + `keepalives_idle(Duration)`. These ARE applied here at
    construction (below), so keepAlive is a real construction knob, not dropped.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | `&`[`ResolvedConnectionConfig`](../classes/ResolvedConnectionConfig.md) |

#### Returns

`Result<Self,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### total\_connections()

```rust
pub fn total_connections(&self) -> usize
```

Defined in: [src/livedb.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/livedb.rs)

The live pool's current total connection count (deadpool `status().size`) — for the maxPool
sole-cap live proof (mid-flight `total_connections() <= max_pool`).

#### Returns

`usize`

