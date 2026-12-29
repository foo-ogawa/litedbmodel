[API](../README.md) / PgPoolFactory

# Function: PgPoolFactory()

```go
func PgPoolFactory() PoolFactory
```

Defined in: [pool_factory.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/pool_factory.go)

PgPoolFactory is a [PoolFactory] for Postgres (pgx stdlib): opens a *sql.DB from a
[ResolvedConnectionConfig] ([pgConnConfig]) and applies the pool SIZING (MaxOpenConns = MaxPool) +
idle timeout AT CONSTRUCTION — the config is the sole source of the cap. Returns the
owned-connection [connPool] adapter (checkouts bounded by ConnectTimeoutMillis) + a closer (db.Close).
role is accepted for the reader/writer replica split (the caller may vary host per role via the
config it passes); this factory ignores it (same params for both — a real replica split would carry
a different host in each setup). Mirrors the TS pgPoolFactory.

## Returns

[`PoolFactory`](../README.md#poolfactory)

