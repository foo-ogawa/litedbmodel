[API](../README.md) / MysqlDriver

# Struct: MysqlDriver

Defined in: [src/livedb.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/livedb.rs)

A live MySQL driver: a `deadpool` pool of `sqlx` connections ([`MyManager`]) on a shared tokio
runtime. `?` is native; a write that returns the keys of its rows runs [`returned`]. A write-tx
OWNS one pooled connection via [`Driver::begin_tx`] (§3 — no driver-global writer slot).

sqlx already caches prepared statements per connection (see the module note above) — no additional
statement cache is layered here.

## Implements

- [`Driver`](../interfaces/Driver.md)
- `ExecDdl`

## Methods

### connect()

```rust
pub fn connect(url: &str) -> Result<Self, SqlFailure>
```

Defined in: [src/livedb.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/livedb.rs)

Connect via a URL, e.g. "mysql://testuser:testpass@127.0.0.1:3307/scp_rust". The connection is plain
unless the URL's `ssl-mode` asks for TLS (`required`, `verify_identity`).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `url` | `&str` |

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
the SOLE source of the pool cap. Connection params flow from the config, each set on the
connect options as it is — never through a URL, where `/ # ? % @ :` in a value would mean
something else.

## Honest per-driver deviations (documented, not silently dropped)
  - **`min_pool`**: applied — unlike the TS mysql2 factory, which has none: `min_pool`
    connections are opened at construction and the idle sweep keeps that many open. Noted because
    the parity target (the TS reference) documents mysql2's lack.
  - **`keep_alive` / `keep_alive_initial_delay_millis`**: `sqlx`'s `MySqlConnectOptions` has no
    TCP keepalive-probe knob. `keep_alive` is therefore a NO-OP for the MySQL factory
    (documented; not leaked as a bogus option). The SIZING CAP that matters (`max_pool`) is
    honored.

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
sole-cap live proof.

#### Returns

`usize`

