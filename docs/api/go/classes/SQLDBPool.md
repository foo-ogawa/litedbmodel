[API](../README.md) / SQLDBPool

# Struct: SQLDBPool

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

SQLDBPool is a [connPool] over a *sql.DB (go's built-in pool). Acquire pins a fresh *sql.Conn
(db.Conn), Release closes it back to the pool. The *sql.DB's SetMaxOpenConns is the SOLE cap on how
many *sql.Conn are live at once. This is the concrete pool a [PoolFactory] returns after applying
the sizing knobs on the *sql.DB at construction.

## Methods

### Acquire()

```go
func (p *SQLDBPool) Acquire() (poolConn, error)
```

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

Acquire pins one physical connection (db.Conn) for exclusive use — bounded by the *sql.DB's
SetMaxOpenConns cap (Acquire BLOCKS once the cap is reached until a Release frees one, exactly the
"maxPool is the sole cap" contract) and by the connect timeout (a wait or a connect that outlasts it
fails with context.DeadlineExceeded).

#### Returns

`(poolConn, error)`

***

### Release()

```go
func (p *SQLDBPool) Release(conn poolConn, destroy bool) error
```

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

Release returns the pinned *sql.Conn to the *sql.DB pool, or — destroy — DISCARDS the physical
connection so the next Acquire never gets it ([releaseSQLConn]). A connection released as destroyed
may still be inside a transaction or carry an aborted session; closing it rolls that back
server-side.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `conn` | `poolConn` |
| `destroy` | `bool` |

#### Returns

`error`

