// litedbmodel v2 SCP — the **connection routing + config contract** (Phase C / #89, go port).
//
// The Go mirror of the TS contract-defining artifact `src/scp/connection-routing.ts` (#87) and the
// rust port `rust/litedbmodel_runtime/src/connection_routing.rs` (#88). It builds ON the Phase A
// [ExecutionContext] seam (exec_context.go) + the Phase A/B owned-connection tx runtime; it does NOT
// re-implement the seam — it supplies the pieces [ExecutionContext.connectionFor] uses to complete
// its resolution steps 2-4 (step 1, the tx-pin, stays in exec_context.go — only the ctx holds the
// pinned *sql.Tx).
//
// # The connectionFor(intent) resolution order (design §3, v1 DBModel.ts:313 parity)
//
// A statement's connection is resolved in THIS priority (first match wins):
//  1. active tx connection — inside a transaction, the tx-owned connection (a statement naming a
//     DIFFERENT database than the tx opened on is REJECTED there rather than routed; Phase A, resolved
//     in exec_context.go BEFORE this module is consulted).
//  2. writer scope — inside a [WithWriter] of the database, or in a scope that already used the
//     database's writer (read-your-writes, to the end of the scope), a READ goes to the WRITER pool
//     (Phase C — here).
//  3. read=reader / write=writer — otherwise a read goes to the reader pool, a write to the writer
//     pool (reader/writer separation; single-pool config ⇒ reader === writer, Phase C).
//  4. named-DB routing — the target pool is selected by intent.DB (the connection NAME the
//     bundle/model metadata carries — decorator-free; decorator wiring is Phase F) against the
//     [connectionRegistry]; absent ⇒ the DEFAULT connection. Named-DB selection happens FIRST (it
//     picks WHICH connection's reader/writer split steps 2-3 apply to).
//
// # Backward-compat (the hard constraint)
//
// Single DB, reader === writer (one pool), empty config, unnamed connection ⇒ BYTE-IDENTICAL to the
// Phase A/B single-pool behavior. A ctx with NO [RoutingConfig] (the Phase A [ContextForDBCtx] path)
// never touches this module — [ExecutionContext.connectionFor] returns the primary-db connection
// exactly as before. A [connectionRegistry] built from ONE pool routes every intent to that ONE
// pool, and the writer scope only ever diverts to a pool that is the SAME object.
//
// # The go pool model (honest deviation from TS)
//
// TS's AsyncConnectionPool wraps a pg.Pool / mysql2 pool. Go's *sql.DB IS ALREADY a goroutine-safe
// connection pool; the sizing knobs (SetMaxOpenConns / SetMaxIdleConns / SetConnMaxIdleTime)
// are set on the *sql.DB AFTER it is opened — so the [PoolFactory] builds a CONFIGURED *sql.DB and applies
// those at construction (NOT on a pre-built shared *sql.DB — that was the #87 blocker). One acquired
// "connection" is a *sql.Conn (db.Conn(ctx)), which pins ONE physical connection — the pool cap
// (maxPool) is the sole bound on how many *sql.Conn are live at once.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// ── The runtime config (C3) — mirrors v1 DBConfig/DBConfigOptions ──────────────

// ConnectionConfig is the per-connection database config (C3) — the knobs a pool is built with.
// Mirrors the TS ConnectionConfig (connection-routing.ts): connection target + pool sizing +
// per-statement/keepalive/session knobs. Every field has a documented default via
// [resolveConnectionConfig]; the go field names + defaults mirror the TS contract. This is a DATA
// contract — it describes how to BUILD a pool; the actual sql.Open / SetMaxOpenConns construction
// lives in a [PoolFactory].
//
// Go has no optional-field type, so sizing/keepalive/queryTimeout use a pointer for "unset vs. 0"
// (a *int of nil ⇒ apply the default; &0 ⇒ an explicit 0). SearchPath/Charset use "" for unset
// (an empty session knob emits nothing anyway, so "" and unset are indistinguishable — matching the
// TS `undefined` behavior).
// @implements CONF-1, CONF-8, CONF-11, TX-6
type ConnectionConfig struct {
	// Driver dialect for this connection. Default "postgres".
	Driver string
	// Host / Port / Database / User / Password — connection target (server-based dialects; Database is
	// the file path for sqlite). "" / 0 ⇒ omitted (the driver DSN default).
	Host     string
	Port     int
	Database string
	User     string
	Password string
	// QueryTimeout is the per-statement timeout in MILLISECONDS, given to each connection when it is made as a
	// statement_timeout (PG) / max_execution_time (MySQL) so a runaway query is aborted by the SERVER. nil / 0 ⇒
	// no statement timeout (the engine default). Default 0.
	QueryTimeout *int
	// KeepAlive enables TCP keepalive on the pooled connections' sockets (the drivers' dialer). nil /
	// false ⇒ the dialer opens the sockets without keepalive; go-sql-driver/mysql then switches
	// SO_KEEPALIVE on for every TCP connection it opens (at the OS's default probe timing), so a MySQL
	// socket carries keepalive either way. Default false.
	KeepAlive *bool
	// KeepAliveInitialDelayMillis is the ms of idleness before the first keepalive probe (the dialer's
	// net.Dialer.KeepAlive). nil ⇒ 10000 (when KeepAlive). Default 10000.
	KeepAliveInitialDelayMillis *int
	// MinPool is the minimum pooled connections kept warm. database/sql has no idle FLOOR (its idle
	// knob, SetMaxIdleConns, is a ceiling on retained idle connections, and nothing pre-opens or keeps
	// connections below a minimum), so go accepts MinPool for cross-lang parity and does not apply it —
	// as the TS mysql2 factory and the rust deadpool-postgres factory do not. nil / 0 ⇒ 0. Default 0.
	MinPool *int
	// MaxPool is the maximum pooled connections (SetMaxOpenConns — the SOLE cap source — and the ceiling
	// on retained idle connections, SetMaxIdleConns). nil ⇒ 10. Default 10.
	MaxPool *int
	// ConnectTimeoutMillis is the upper bound in MILLISECONDS on getting a connection: opening a new one
	// (pgx ConnectTimeout / go-sql-driver `timeout` for the dial, plus the acquire context for the whole
	// connect) and waiting for a free one when the pool is at MaxPool (the acquire context — database/sql
	// waits on it). 0 ⇒ no limit. nil ⇒ 30000. Default 30000.
	ConnectTimeoutMillis *int
	// IdleTimeoutMillis is the MILLISECONDS an unused pooled connection stays open before it is closed
	// (SetConnMaxIdleTime). nil ⇒ 10000. Default 10000.
	IdleTimeoutMillis *int
	// SearchPath is the PG search_path, given to each pooled connection when it is made (schema routing).
	// "" ⇒ unset.
	SearchPath string
	// Charset is the MySQL connection character set (sent when the connection is made). On PostgreSQL only
	// UTF8 is accepted. "" ⇒ unset.
	Charset string
	// Mysql holds the TLS and public key settings of a MySQL connection. On another driver it makes
	// BuildRoutingConfig fail.
	Mysql *MysqlOptions
	// Postgres holds the TLS settings of a PostgreSQL connection. On another driver, Postgres.SSL makes
	// BuildRoutingConfig fail.
	Postgres *PostgresOptions
}

// ResolvedConnectionConfig is the defaults-applied config the pool builder consumes — no unset holes
// on the knobs (mirrors the TS ResolvedConnectionConfig). SearchPath/Charset keep "" for unset (an
// empty knob sends nothing).
// @implements CONF-8, CONF-11, TX-6
type ResolvedConnectionConfig struct {
	Driver                      string
	Host                        string
	Port                        int
	Database                    string
	User                        string
	Password                    string
	QueryTimeout                int
	KeepAlive                   bool
	KeepAliveInitialDelayMillis int
	MinPool                     int
	MaxPool                     int
	ConnectTimeoutMillis        int
	IdleTimeoutMillis           int
	SearchPath                  string
	Charset                     string
	Mysql                       *MysqlOptions
	Postgres                    *PostgresOptions
}

// resolveConnectionConfig applies the C3 defaults (QueryTimeout=0, KeepAlive=false, MinPool=0,
// MaxPool=10, KeepAliveInitialDelayMillis=10000, ConnectTimeoutMillis=30000, IdleTimeoutMillis=10000,
// Driver="postgres") — mirrors the TS resolveConnectionConfig.
// @implements CONF-1, CONF-8, CONF-11, TX-6
func resolveConnectionConfig(config ConnectionConfig) ResolvedConnectionConfig {
	driver := config.Driver
	if driver == "" {
		driver = "postgres"
	}
	intOr := func(p *int, def int) int {
		if p == nil {
			return def
		}
		return *p
	}
	boolOr := func(p *bool, def bool) bool {
		if p == nil {
			return def
		}
		return *p
	}
	return ResolvedConnectionConfig{
		Driver:                      driver,
		Host:                        config.Host,
		Port:                        config.Port,
		Database:                    config.Database,
		User:                        config.User,
		Password:                    config.Password,
		QueryTimeout:                intOr(config.QueryTimeout, 0),
		KeepAlive:                   boolOr(config.KeepAlive, false),
		KeepAliveInitialDelayMillis: intOr(config.KeepAliveInitialDelayMillis, 10000),
		MinPool:                     intOr(config.MinPool, 0),
		MaxPool:                     intOr(config.MaxPool, 10),
		ConnectTimeoutMillis:        intOr(config.ConnectTimeoutMillis, connectWaitMillis),
		IdleTimeoutMillis:           intOr(config.IdleTimeoutMillis, 10000),
		SearchPath:                  config.SearchPath,
		Charset:                     config.Charset,
		Mysql:                       config.Mysql,
		Postgres:                    config.Postgres,
	}
}

// ── The owned-connection pool seam (C1 substrate) ──────────────────────────────

// poolConn is ONE acquired, owned connection — a [stmtConn] (seamExecute/seamRun through the SAME
// queryRows / execWrite the seam uses) plus the release hook the pool needs. Outside a tx the routing
// path acquires one per statement (acquire → run → release), mirroring the TS per-statement owned
// wrapper. It wraps a *sql.Conn (a pinned physical connection); the session values (statement timeout,
// search_path, character set) were given when the connection was made.
// @implements REQ-2
type poolConn interface {
	stmtConn
}

// Pool hands out an OWNED connection per Acquire and takes it back on Release — the go analogue of
// the TS AsyncConnectionPool. This is the substrate for per-statement / per-tx connection ownership:
// the routing path Acquires one owned connection, runs a statement on it, then Releases it. Concurrent
// statements Acquire DISTINCT connections (bounded by the *sql.DB MaxOpenConns cap) ⇒ isolation.
// @implements REQ-2, CONF-8
type connPool interface {
	// Acquire checks out one owned connection for the caller's exclusive use.
	Acquire() (poolConn, error)
	// Release returns a connection to the pool. destroy ⇒ drop it (a poisoned/aborted connection).
	Release(conn poolConn, destroy bool) error
}

// sqlConnPooled adapts a pinned *sql.Conn to [poolConn]: seamExecute/seamRun route through the SAME
// queryRows / execWrite as the primary db path (byte-identical), scoped to this ONE physical
// connection.
// @implements REQ-2
type sqlConnPooled struct {
	conn  *sql.Conn
	notPG bool
}

// db is the pinned connection as the [SQLDB] queryRows / execWrite run on: the SAME [connSQLDB] the
// transaction's owned connection is, with no statement cache, on a background context — so the keys of
// a write's rows are read beside it on this one connection ([mysqlReturning]) here as they are there.
// @implements CRUD-4-1
func (c *sqlConnPooled) db() connSQLDB {
	return connSQLDB{conn: c.conn, ctx: context.Background(), notPG: c.notPG}
}

// @implements REQ-2
func (c *sqlConnPooled) Execute(query string, args []any) ([]wire.WireValue, error) {
	return queryRows(c.db(), query, args)
}

// @implements REQ-2
func (c *sqlConnPooled) Run(query string, args []any) (RunInfo, error) {
	changes, lastInsert, err := execWrite(c.db(), query, args)
	if err != nil {
		return RunInfo{}, err
	}
	return RunInfo{Changes: changes, LastInsertRowid: lastInsert}, nil
}

// SQLDBPool is a [connPool] over a *sql.DB (go's built-in pool). Acquire pins a fresh *sql.Conn
// (db.Conn), Release closes it back to the pool. The *sql.DB's SetMaxOpenConns is the SOLE cap on how
// many *sql.Conn are live at once. This is the concrete pool a [PoolFactory] returns after applying
// the sizing knobs on the *sql.DB at construction.
// @implements CONF-8, API-1
type SQLDBPool struct {
	db *sql.DB
	// connectTimeout bounds every connection checkout (the C3 ConnectTimeoutMillis).
	connectTimeout time.Duration
}

// NewSQLDBPool wraps a (constructed, sized) *sql.DB as a [connPool] whose checkouts are bounded by
// connectTimeoutMillis (the C3 [ResolvedConnectionConfig.ConnectTimeoutMillis]; 0 ⇒ no limit).
// @implements CONF-8
func NewSQLDBPool(db *sql.DB, connectTimeoutMillis int) *SQLDBPool {
	return &SQLDBPool{db: db, connectTimeout: time.Duration(connectTimeoutMillis) * time.Millisecond}
}

// connectContext is the context every checkout runs under: database/sql waits on it for a free
// connection once SetMaxOpenConns is reached, and hands it to the driver's connector when it opens a
// new one — so ONE deadline bounds both halves of "getting a connection". A connect timeout of 0 is
// the contract's "no limit": the context then carries no deadline.
// @implements CONF-8
func (p *SQLDBPool) connectContext() (context.Context, context.CancelFunc) {
	if p.connectTimeout == 0 {
		return context.WithCancel(context.Background())
	}
	return context.WithTimeout(context.Background(), p.connectTimeout)
}

// Acquire pins one physical connection (db.Conn) for exclusive use — bounded by the *sql.DB's
// SetMaxOpenConns cap (Acquire BLOCKS once the cap is reached until a Release frees one, exactly the
// "maxPool is the sole cap" contract) and by the connect timeout (a wait or a connect that outlasts it
// fails with context.DeadlineExceeded).
// @implements CONF-8
func (p *SQLDBPool) Acquire() (poolConn, error) {
	ctx, cancel := p.connectContext()
	defer cancel()
	conn, err := p.db.Conn(ctx)
	if err != nil {
		return nil, mapSqliteError(err)
	}
	return &sqlConnPooled{conn: conn, notPG: notPostgres(p.db)}, nil
}

// ping opens (or reuses) one connection under the connect timeout — the construction-time liveness
// check a [PoolFactory] runs before handing the pool out.
// @implements CONF-8
func (p *SQLDBPool) ping() error {
	ctx, cancel := p.connectContext()
	defer cancel()
	return p.db.PingContext(ctx)
}

// Release returns the pinned *sql.Conn to the *sql.DB pool, or — destroy — DISCARDS the physical
// connection so the next Acquire never gets it ([releaseSQLConn]). A connection released as destroyed
// may still be inside a transaction or carry an aborted session; closing it rolls that back
// server-side.
// @implements TX-4, TX-5
func (p *SQLDBPool) Release(conn poolConn, destroy bool) error {
	sc, ok := conn.(*sqlConnPooled)
	if !ok {
		return nil
	}
	return releaseSQLConn(sc.conn, destroy)
}

// ── Reader/writer pool pair (C1) ───────────────────────────────────────────────

// readerWriterPools is a reader/writer pool PAIR for ONE named connection (C1). Reader serves
// read-intent statements; Writer serves write-intent statements, [WithWriter] reads, and
// the reads after the scope used the writer. When a connection has no separate replica, Reader == Writer is the SAME pool
// (the single-pool backward-compat case). Mirrors the TS readerWriterPools.
// @implements RW-1
type readerWriterPools struct {
	Reader connPool
	Writer connPool
}

// singlePoolPair builds a [readerWriterPools] where Reader == Writer (single-pool, backward-compat).
// @implements RW-1
func singlePoolPair(pool connPool) readerWriterPools {
	return readerWriterPools{Reader: pool, Writer: pool}
}

// readerWriterPair builds a [readerWriterPools] from a distinct reader + writer pool (separation).
// @implements RW-1
func readerWriterPair(reader, writer connPool) readerWriterPools {
	return readerWriterPools{Reader: reader, Writer: writer}
}

// ── The connection registry (C2) — name → reader/writer pools ──────────────────

// defaultConnection is the reserved name of the DEFAULT (unnamed) connection. An intent.DB of ""
// uses this. Mirrors the TS DEFAULT_CONNECTION.
// @implements GEN-6
const defaultConnection = "default"

// namedDBUnroutable rejects a statement that NAMES a database on a context that holds NO connection
// registry (the single-primary-db [ContextForDBCtx] path). The companion of [connectionRegistry.PairFor]'s
// unknown-name failure, and for the same reason: an unresolvable name must be LOUD, because the
// alternative is running the statement against whatever single db the context happens to hold — a
// DIFFERENT database than the statement's model declares (#217). "" (the default connection) is the
// single-db case itself and passes. Mirrors the TS assertRoutableNamedDb.
// @implements GEN-6
func namedDBUnroutable(db string, contextDescription string) error {
	if effectiveConnection(db) == defaultConnection {
		return nil
	}
	return &SqlFailure{
		Kind:   KindDriverError,
		Policy: "fail",
		Msg: fmt.Sprintf("scp connection routing: a statement names connection '%s', but it is executing "+
			"on %s — there is no connection registry to resolve the name against. Build the context from a "+
			"RoutingConfig (SetConfig/ConnectionRegistry), or drop the connection tag on the model.",
			db, contextDescription),
	}
}

// effectiveConnection reduces a connection name to its identity: "" ⇒ [defaultConnection].
// @implements GEN-6
func effectiveConnection(db string) string {
	if db == "" {
		return defaultConnection
	}
	return db
}

// namedDBDisagreesWithTx rejects a statement whose named database is NOT the one the active transaction
// opened on. A transaction is ONE connection on ONE database: a statement naming a DIFFERENT database
// cannot be executed atomically with it, by any amount of routing. So there are exactly two possible
// behaviors and no third — run it on the transaction's database (silently the WRONG one) or refuse — and
// the first is the silent default the tx pin used to produce: the pin is resolved BEFORE routing (it must
// be — per-execution ownership depends on it), so intent.DB was dropped unread and even an UNREGISTERED
// name never surfaced (#217).
//
// txDB is the transaction's own connection name ([ExecutionContext.connection]). An UNNAMED statement
// agrees with any transaction — the ordinary in-body statement, which every named-DB tx gate pins — and
// one naming the SAME database agrees too. Mirrors the TS assertTxDbAgrees.
// @implements GEN-6
func namedDBDisagreesWithTx(db string, txDB string) error {
	if db == "" {
		return nil
	}
	want, open := effectiveConnection(db), effectiveConnection(txDB)
	if want == open {
		return nil
	}
	return &SqlFailure{
		Kind:   KindDriverError,
		Policy: "fail",
		Msg: fmt.Sprintf("scp connection routing: a statement names connection '%s', but it is executing "+
			"inside a transaction opened on '%s' — a transaction is ONE connection on ONE database, so the "+
			"two cannot both be honored. Open the transaction on '%s', or issue the statement outside it.",
			want, open, want),
	}
}

// connectionRegistry is the multi-DB connection registry (C2): a map from a connection NAME →
// its [readerWriterPools]. [ExecutionContext.connectionFor] selects the pair by intent.DB (the
// connection name the bundle/model metadata carries — decorator-free; decorator wiring is Phase F),
// falling back to [defaultConnection] when unnamed. Selecting a name that was never registered is a
// LOUD error (a real wiring bug — never a silent default fallback, which would run a query on the
// wrong DB). Mirrors the TS connectionRegistry.
//
// A single-DB deployment registers exactly one connection under [defaultConnection] with
// Reader == Writer ⇒ every intent routes to that one pool ⇒ byte-identical to Phase A/B.
// @implements GEN-6, RW-1
type connectionRegistry struct {
	connections map[string]readerWriterPools
}

// newConnectionRegistry builds a registry from a name→pools map (copied). Loud on an empty map is
// deferred to [connectionRegistryBuilder.Build]; a directly-built registry may be single-entry.
// @implements GEN-6, RW-1
func newConnectionRegistry(connections map[string]readerWriterPools) *connectionRegistry {
	cp := make(map[string]readerWriterPools, len(connections))
	for k, v := range connections {
		cp[k] = v
	}
	return &connectionRegistry{connections: cp}
}

// PairFor returns the reader/writer pair for name (or [defaultConnection] when ""). Loud on a
// missing name (never a silent default fallback). Mirrors the TS connectionRegistry.pairFor.
// @implements GEN-6, RW-1
func (r *connectionRegistry) PairFor(name string) (readerWriterPools, error) {
	key := effectiveConnection(name)
	pair, ok := r.connections[key]
	if !ok {
		known := make([]string, 0, len(r.connections))
		for k := range r.connections {
			known = append(known, "'"+k+"'")
		}
		knownStr := "<none>"
		if len(known) > 0 {
			knownStr = strings.Join(known, ", ")
		}
		return readerWriterPools{}, &SqlFailure{
			Kind:   KindDriverError,
			Policy: "fail",
			Msg: fmt.Sprintf("scp connection routing: no connection registered under name '%s' "+
				"(known: %s). Register it via SetConfig/ConnectionRegistry, or drop the connection tag "+
				"on the bundle/model.", key, knownStr),
		}
	}
	return pair, nil
}

// connectionRegistryBuilder is an incremental [connectionRegistry] builder (name → pools). Mirrors
// the TS connectionRegistryBuilder.
// @implements GEN-6, RW-1
type connectionRegistryBuilder struct {
	connections map[string]readerWriterPools
}

// newConnectionRegistryBuilder starts an empty builder.
// @implements GEN-6, RW-1
func newConnectionRegistryBuilder() *connectionRegistryBuilder {
	return &connectionRegistryBuilder{connections: map[string]readerWriterPools{}}
}

// Add registers name → its reader/writer pools (chainable). Re-adding a name overwrites it.
// @implements GEN-6, RW-1
func (b *connectionRegistryBuilder) Add(name string, pools readerWriterPools) *connectionRegistryBuilder {
	b.connections[name] = pools
	return b
}

// Build finalizes into an immutable [connectionRegistry]. Loud if empty (must carry at least the
// default connection). Mirrors the TS connectionRegistryBuilder.build.
// @implements GEN-6, RW-1
func (b *connectionRegistryBuilder) Build() (*connectionRegistry, error) {
	if len(b.connections) == 0 {
		return nil, &SqlFailure{Kind: KindDriverError, Policy: "fail",
			Msg: "scp connection routing: ConnectionRegistry must have at least the default connection"}
	}
	return newConnectionRegistry(b.connections), nil
}

// ── withWriter scope (C1) — go: explicit ctx marker ────────────────────────────
//
// The TS WithWriter uses an AsyncLocalStorage marker so ANY read of the database issued inside the async
// scope routes to its writer AND any write is rejected (read-only). Go threads the ExecutionContext
// explicitly (no task-local — §3 table), so [ExecutionContext.WithWriter] derives a ctx whose reads of the
// database route to its writer and whose writes are rejected ([writeInReadOnly] via the Phase B read-only
// marker). This is the go-idiomatic analogue of the TS withWriter scope: the scope is the derived ctx, not
// an ambient async marker.

// ── The routing config a PooledContext carries (C1+C2+C3) ──────────────────────

// RoutingConfig is the routing configuration a routed [ExecutionContext] carries to complete its
// connectionFor resolution (steps 2-4): the multi-DB [connectionRegistry]. Absent ⇒ the ctx falls back
// to its single primary-db connection (the byte-identical Phase A/B path). Mirrors the TS RoutingConfig.
// @implements RW-1, GEN-6
type RoutingConfig struct {
	registry *connectionRegistry
	// dialects is the dialect of each database of the [DBModel] configuration, by its name (the default one
	// under "default"). nil: every statement renders for the dialect the binding names ([BindLeafTransport]).
	dialects map[string]string
}

// resolvePool resolves WHICH pool serves a statement given its intent + the routing config — the
// completion of connectionFor's steps 2-4 (step 1, the tx-pin, is handled by the ctx BEFORE calling
// this, since only the ctx holds the pin). The order (mirrors the TS resolvePool):
//
//  1. named-DB (intent.DB) selects the [readerWriterPools] pair (loud on unknown name).
//  2. within that pair: a WRITE ⇒ the writer pool.
//  3. a READ the caller sends to the writer (toWriter: a writer scope of that database, or a scope that
//     already used its writer) ⇒ the writer pool (read-your-writes).
//  4. otherwise a READ ⇒ the reader pool.
//
// Single-pool (Reader == Writer) ⇒ every branch returns the same pool (backward-compat).
// @implements RW-1, RW-2, RW-3
func resolvePool(intent statementIntent, toWriter bool, routing RoutingConfig) (connPool, error) {
	pair, err := routing.registry.PairFor(intent.DB)
	if err != nil {
		return nil, err
	}
	if intent.Write || toWriter {
		return pair.Writer, nil // writes, and reads that must see them
	}
	return pair.Reader, nil // plain read → reader
}

// ── setConfig / closeAllPools (C3 public surface) ──────────────────────────────

// PoolCloser closes a pool's underlying connections (a *sql.DB Close). Mirrors the TS PoolCloser.
// @implements CONF-1-1
type PoolCloser func() error

// BuiltPool is a [PoolFactory]'s output: the [connPool] seam adapter + a [PoolCloser].
// @implements CONF-8
type BuiltPool struct {
	Pool  connPool
	Close PoolCloser
}

// PoolFactory BUILDS a pool from a [ResolvedConnectionConfig] + a role, returning the [connPool] seam
// adapter plus a [PoolCloser]. This is where the CONSTRUCTION knobs — pool sizing (MaxPool) +
// IdleTimeoutMillis + KeepAlive/KeepAliveInitialDelayMillis + ConnectTimeoutMillis — reach the real
// *sql.DB (opened, then SetMaxOpenConns/SetMaxIdleConns/SetConnMaxIdleTime) and its
// driver, because in go those are set on the *sql.DB AFTER it is opened — NOT on a pre-built shared
// *sql.DB (the #87 blocker).
//
// [BuildRoutingConfig] OWNS the call to this factory with the RESOLVED config, so the configured
// sizing/keepAlive is the SOLE source of the pool's cap. role lets a factory build a distinct replica
// pool for the reader vs. the writer while sharing the sizing config; a factory that returns the SAME
// pool for both roles collapses to single-pool (Reader == Writer). Mirrors the TS PoolFactory shape
// (config, role) → { pool, close }.
// @implements CONF-1, CONF-8
type PoolFactory func(config ResolvedConnectionConfig, role string) (BuiltPool, error)

// ConnectionSetup is one connection's inputs to [BuildRoutingConfig]: its Name (default when ""), its
// [ConnectionConfig], and a [PoolFactory] that BuildRoutingConfig CALLS with the resolved config to
// construct the pool(s) — so sizing/keepAlive are applied at construction and the config is the sole
// cap source. SeparateWriter=true asks the factory for a DISTINCT writer pool (replica split);
// otherwise the factory's reader pool is reused as the writer (single-pool, Reader == Writer).
// Mirrors the TS ConnectionSetup.
// @implements RW-1, CONF-8
type ConnectionSetup struct {
	Name           string
	Config         ConnectionConfig
	PoolFactory    PoolFactory
	SeparateWriter bool
}

// BuiltRouting is the C3 SetConfig result: the [RoutingConfig] a routed [ExecutionContext] runs on,
// plus a Close() that shuts every constructed pool ([CloseAllPools]). Mirrors the TS
// buildRoutingConfig return.
// @implements RW-1, CONF-1-1
type BuiltRouting struct {
	Routing RoutingConfig
	Close   PoolCloser
}

// BuildRoutingConfig is the C3 SetConfig: build the [RoutingConfig] a routed [ExecutionContext] runs
// on, plus a Close() that shuts every constructed pool. Build it from one or more [ConnectionSetup]s
// (the one named "default", or the first unnamed, is the default connection). Mirrors the TS
// buildRoutingConfig.
//
// For each setup: resolve the config, CALL its [PoolFactory] to construct the pool(s) — so
// MaxPool/IdleTimeoutMillis/KeepAlive/KeepAliveInitialDelayMillis/ConnectTimeoutMillis are applied at
// construction (the config is the SOLE source of the cap). The connection values (statement timeout,
// search_path, charset) travel in the connection startup, built from each pool's own config.
// @implements RW-1, GEN-6, CONF-8
func BuildRoutingConfig(setups []ConnectionSetup) (BuiltRouting, error) {
	if len(setups) == 0 {
		return BuiltRouting{}, &SqlFailure{Kind: KindDriverError, Policy: "fail",
			Msg: "scp setConfig: at least one connection setup is required"}
	}
	// A TLS setting must not be dropped without notice: every setup is looked at before a pool is built.
	for _, s := range setups {
		if c := resolveConnectionConfig(s.Config); c.Mysql != nil && c.Driver != "mysql" {
			return BuiltRouting{}, configFailure("Mysql settings (TLS, public key) apply to MySQL only (driver " + c.Driver + ")")
		}
		if c := resolveConnectionConfig(s.Config); c.Postgres != nil && c.Postgres.SSL != nil && c.Driver != "postgres" {
			return BuiltRouting{}, configFailure("Postgres settings (TLS) apply to PostgreSQL only (driver " + c.Driver + ")")
		}
	}
	builder := newConnectionRegistryBuilder()
	var closers []PoolCloser
	for _, s := range setups {
		resolved := resolveConnectionConfig(s.Config)
		// CONSTRUCT the reader pool from the resolved config (sizing/keepAlive land at construction).
		readerBuilt, err := s.PoolFactory(resolved, "reader")
		if err != nil {
			closeAll(closers)
			return BuiltRouting{}, err
		}
		closers = append(closers, readerBuilt.Close)
		reader := readerBuilt.Pool
		var pair readerWriterPools
		if s.SeparateWriter {
			writerBuilt, werr := s.PoolFactory(resolved, "writer")
			if werr != nil {
				closeAll(closers)
				return BuiltRouting{}, werr
			}
			closers = append(closers, writerBuilt.Close)
			pair = readerWriterPair(reader, writerBuilt.Pool)
		} else {
			pair = singlePoolPair(reader) // reader == writer (one constructed pool)
		}
		name := s.Name
		if name == "" {
			name = defaultConnection
		}
		builder.Add(name, pair)
	}
	registry, err := builder.Build()
	if err != nil {
		closeAll(closers)
		return BuiltRouting{}, err
	}
	routing := RoutingConfig{registry: registry}
	captured := closers
	return BuiltRouting{Routing: routing, Close: func() error { return closeRouting(captured) }}, nil
}

// closeAll best-effort closes every closer (used on a mid-build failure), tolerating failures.
// @implements CONF-1-1
func closeAll(closers []PoolCloser) {
	for _, c := range closers {
		if c != nil {
			_ = c()
		}
	}
}

// closeRouting closes every DISTINCT pool closer (deduped by identity is not needed — a single-pool
// pair pushes ONE closer; a replica split pushes two distinct ones), tolerating individual failures
// and returning the FIRST error (if any). Mirrors the TS closeRouting.
// @implements CONF-1-1
func closeRouting(closers []PoolCloser) error {
	var first error
	for _, c := range closers {
		if c == nil {
			continue
		}
		if err := c(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// ── The request scope's connection table ───────────────────────────────────────

// connectWaitMillis bounds the wait for a connection where no setting does.
// @implements CONF-8
const connectWaitMillis = 30000

// acquireWaiter is implemented by a [connPool] that bounds its checkout wait (the connect timeout). The
// scope's per-connection lock waits for the same bound.
// @implements CONF-8, REQ-2
type acquireWaiter interface {
	acquireWait() time.Duration
}

// @implements CONF-8, REQ-2
func (p *SQLDBPool) acquireWait() time.Duration { return p.connectTimeout }

// poolAcquireWait is the checkout wait bound of pool; 0 ⇒ no limit.
// @implements CONF-8, REQ-2
func poolAcquireWait(pool connPool) time.Duration {
	if w, ok := pool.(acquireWaiter); ok {
		return w.acquireWait()
	}
	return 0
}

// connScope is the connection table of one connection scope ([ExecutionContext.WithRequestScope]; the ctx it
// returns and every ctx derived from it share it): one owned connection per pool, taken by the first
// statement that needs it and returned by [ExecutionContext.Close]. Statements on one connection run one at
// a time; a transaction holds the connection from BEGIN to COMMIT/ROLLBACK, and a statement of the scope outside it
// (of a ctx that is not the transaction's) meanwhile waits, as a second transaction does. The caller's own db (a
// primary db) is a pool too and is held the same way, unless it has one connection: then it has an entry only
// while a transaction holds that connection, and outside one its statements run on the db as given, so the
// caller can take the connection (its own *sql.Tx) in the scope.
// @implements REQ-2
type connScope struct {
	mu     sync.Mutex
	closed bool
	// conns has one entry per pool the scope uses, and dbs one per caller's db: few, and mostly the one kept in place.
	conns     []*scopedConn
	dbs       []callersDB
	firstConn [1]*scopedConn
	firstDB   [1]callersDB
	// writers records the databases (by effective name) that have used a writer pool: their later reads
	// run on the writer too.
	writers map[string]bool
	// exec is the last ExecutionContext [dbModelExec] built in this scope.
	exec atomic.Pointer[scopeExec]
}

// callersDB is a caller's db the scope has used, and whether it has one connection ([connScope.lends]).
// @implements REQ-2
type callersDB struct {
	key  any
	lent bool
}

// @implements REQ-2
func newConnScope() *connScope {
	s := &connScope{}
	s.conns, s.dbs = s.firstConn[:0], s.firstDB[:0]
	return s
}

// entry is the entry of key, or nil; the caller holds mu.
// @implements REQ-2
func (s *connScope) entry(key any) *scopedConn {
	for _, e := range s.conns {
		if e.key == key {
			return e
		}
	}
	return nil
}

// scopedConn is one table entry. lock (capacity 1) runs the statements on conn one at a time; gate
// (capacity 1) is held by the transaction that owns the connection from BEGIN to COMMIT/ROLLBACK, so what else of the
// scope wants the connection waits for its end. What waits is served in turn: a statement holds the gate while it waits
// for lock. gone (guarded by connScope.mu) marks an entry removed from the table.
// @implements REQ-2
type scopedConn struct {
	key     any
	conn    stmtConn
	release func(destroy bool) error
	wait    time.Duration
	lock    chan struct{}
	gate    chan struct{}
	gone    bool
	// poisoned (guarded by connScope.mu): the connection is in an unknown state and must be destroyed.
	poisoned bool
	// lent: the connection of a caller's db of one connection, in the table only while its transaction runs.
	lent bool
	// begun (guarded by connScope.mu): the application began a transaction on it with a statement of its own.
	begun bool
}

// take fills ch (a lock of the entry), waiting at most e.wait (0 ⇒ no limit) and until goCtx ends.
// @implements REQ-2, CONF-8
func (e *scopedConn) take(goCtx context.Context, ch chan struct{}) error {
	select {
	case ch <- struct{}{}:
		return nil
	default:
	}
	var timeout <-chan time.Time
	if e.wait > 0 {
		t := time.NewTimer(e.wait)
		defer t.Stop()
		timeout = t.C
	}
	select {
	case ch <- struct{}{}:
		return nil
	case <-timeout:
		return mapSqliteError(context.DeadlineExceeded)
	case <-goCtx.Done():
		return mapSqliteError(goCtx.Err())
	}
}

// takeTurn takes, for a statement or a transaction (tx) that waits, its lock: it goes through the gate, so that the
// transaction that holds the connection has ended.
// @implements REQ-2, CONF-8
func (e *scopedConn) takeTurn(goCtx context.Context, tx bool) error {
	if err := e.take(goCtx, e.gate); err != nil {
		return &SqlFailure{Kind: KindDriverError, Policy: "fail", wrapped: err,
			Msg: "scp exec-context: the wait for the transaction of this request to end was given up (" + err.Error() +
				"). SQL inside a transaction takes the ctx its function is given; with another ctx it waits for the end."}
	}
	if tx {
		return nil
	}
	defer func() { <-e.gate }()
	return e.take(goCtx, e.lock)
}

// @implements REQ-2
func (e *scopedConn) unlock() { <-e.lock }

// acquire returns the entry for src, opening its connection on first use, with its statement lock taken
// (tx=false; while a transaction holds the entry, after its end) or, for a transaction (tx=true), with its gate taken. ok=false ⇒ the scope is closed, or a
// statement of a caller's db of one connection finds no transaction holding it, and the caller falls back to a
// connection per statement.
// @implements REQ-2
func (s *connScope) acquire(src connSource, tx bool) (e *scopedConn, ok bool, err error) {
	key := src.key()
	for {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return nil, false, nil
		}
		e = s.entry(key)
		if e == nil {
			lent := src.pool == nil && s.lends(key, src.ctx.db)
			if lent && !tx {
				s.mu.Unlock()
				return nil, false, nil
			}
			conn, release, openErr := src.open()
			if openErr != nil {
				s.mu.Unlock()
				return nil, true, openErr
			}
			e = &scopedConn{key: key, conn: conn, release: release, wait: src.wait(), lock: make(chan struct{}, 1), gate: make(chan struct{}, 1), lent: lent}
			s.conns = append(s.conns, e)
		}
		ch := e.lock
		if tx {
			ch = e.gate
		}
		if len(e.gate) == 0 { // no transaction holds it, and nothing waits
			select {
			case ch <- struct{}{}: // free, and in the table: nothing to wait for
				s.mu.Unlock()
				return e, true, nil
			default:
			}
		}
		s.mu.Unlock()
		if err := e.takeTurn(src.ctx.goContext(), tx); err != nil {
			return nil, true, err
		}
		s.mu.Lock()
		gone := e.gone
		s.mu.Unlock()
		if !gone {
			return e, true, nil
		}
		<-ch
	}
}

// lends reports whether the caller's db under key has one connection, read from its limit the first time the
// scope uses it; the caller holds mu.
// @implements REQ-2
func (s *connScope) lends(key any, db SQLDB) bool {
	for _, known := range s.dbs {
		if known.key == key {
			return known.lent
		}
	}
	sqlDB, ok := db.(*sql.DB)
	lent := ok && sqlDB.Stats().MaxOpenConnections == 1
	s.dbs = append(s.dbs, callersDB{key: key, lent: lent})
	return lent
}

// remove takes the entry out of the table and returns its connection (destroy ⇒ destroys it); the caller
// holds its statement lock. An entry the scope's Close already took leaves the release to Close, which sees
// poisoned.
// @implements REQ-2
func (s *connScope) remove(e *scopedConn, destroy bool) {
	s.mu.Lock()
	already := e.gone
	if i := slices.Index(s.conns, e); i >= 0 {
		s.conns = slices.Delete(s.conns, i, i+1)
	}
	e.gone = true
	e.poisoned = e.poisoned || destroy
	s.mu.Unlock()
	if !already {
		_ = e.release(destroy)
	}
}

// discard drops the connection of the entry whose statement lock the caller holds (destroying it), so the
// next statement opens a new one; it also releases the lock.
// @implements REQ-2, TX-4
func (s *connScope) discard(e *scopedConn) {
	s.remove(e, true)
	e.unlock()
}

// drop takes the entry out of the table once its running statement has ended, and returns its connection (destroy ⇒ destroys
// it). It does not wait for a transaction that holds it: the later statements of that one fail.
// @implements REQ-2, TX-4
func (s *connScope) drop(e *scopedConn, destroy bool) {
	locked := e.take(context.Background(), e.lock) == nil
	s.remove(e, destroy || !locked)
	if locked {
		e.unlock()
	}
}

// endTx ends the transaction that owns e's gate: a poisoned connection is destroyed and replaced, and the
// connection of a caller's db of one connection goes back to it.
// @implements REQ-2, TX-4
func (s *connScope) endTx(e *scopedConn, poisoned bool) {
	if poisoned || e.lent {
		s.drop(e, poisoned)
	}
	<-e.gate
}

// finish ends a statement on the entry whose statement lock the caller holds: a connection error
// replaces the connection.
// @implements REQ-2
func (s *connScope) finish(e *scopedConn, execErr error) {
	if IsConnectionError(execErr) {
		s.discard(e)
		return
	}
	e.unlock()
}

// discardUnless drops the connection of a statement that panicked: ended is false when it is deferred past one.
// @implements REQ-2
func (s *connScope) discardUnless(ended *bool, e *scopedConn) {
	if !*ended {
		s.discard(e)
	}
}

// markWriter records that database db used a writer pool.
// @implements REQ-3
func (s *connScope) markWriter(db string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.writers == nil {
		s.writers = map[string]bool{}
	}
	s.writers[effectiveConnection(db)] = true
	s.mu.Unlock()
}

// usedWriter reports whether database db has used a writer pool in this scope.
// @implements REQ-3
func (s *connScope) usedWriter(db string) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.writers[effectiveConnection(db)]
}

// begun records that the application began a transaction, or ended it, on the connection under key.
// @implements TX-10-3
func (s *connScope) begun(key any, open bool) {
	s.mu.Lock()
	if e := s.entry(key); e != nil {
		e.begun = open
	}
	s.mu.Unlock()
}

// close returns every connection to its pool (a connection still held by a statement past its wait bound
// is destroyed) and ends the scope: later statements take a connection per statement. Idempotent.
// @implements REQ-2
func (s *connScope) close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	entries := s.conns
	for _, e := range entries {
		e.gone = true
	}
	s.conns = nil
	s.mu.Unlock()
	var first error
	for _, e := range entries {
		// Wait for the transaction that owns the connection and for the statement in flight, then return it.
		gateOK := e.take(context.Background(), e.gate) == nil
		lockOK := e.take(context.Background(), e.lock) == nil
		s.mu.Lock()
		destroy, begun := e.poisoned || !gateOK || !lockOK, e.begun
		s.mu.Unlock()
		// A transaction the application began and left open must not be the next request's. SQLite fails the ROLLBACK of one
		// that has ended by itself.
		if !destroy && (begun || begunByHand(sqlConnOf(e.conn))) {
			_, err := e.conn.Run("ROLLBACK", nil)
			destroy = err != nil && !strings.Contains(err.Error(), "no transaction is active")
		}
		if err := e.release(destroy); err != nil && first == nil {
			first = err
		}
		if lockOK {
			e.unlock()
		}
		if gateOK {
			<-e.gate
		}
	}
	return first
}

// scopedStatementConnection runs a statement on the scope's connection of src; once the scope is closed it
// runs on a connection per statement.
// @implements REQ-2
type scopedStatementConnection struct{ src connSource }

// @implements REQ-2
func (c scopedStatementConnection) Execute(sql string, args []any) ([]wire.WireValue, error) {
	scope := c.src.ctx.scope
	e, ok, err := scope.acquire(c.src, false)
	if !ok {
		return c.src.perStatement().Execute(sql, args)
	}
	if err != nil {
		return nil, err
	}
	ended := false
	defer scope.discardUnless(&ended, e)
	rows, execErr := e.conn.Execute(sql, args)
	ended = true
	scope.finish(e, execErr)
	return rows, execErr
}

// @implements REQ-2
func (c scopedStatementConnection) Run(sql string, args []any) (RunInfo, error) {
	scope := c.src.ctx.scope
	e, ok, err := scope.acquire(c.src, false)
	if !ok {
		return c.src.perStatement().Run(sql, args)
	}
	if err != nil {
		return RunInfo{}, err
	}
	ended := false
	defer scope.discardUnless(&ended, e)
	info, runErr := e.conn.Run(sql, args)
	ended = true
	scope.finish(e, runErr)
	return info, runErr
}

// requestScopes maps a net/http request's context to the connection scope begun for it, so every
// ExecutionContext built over the same request context shares one scope.
// @implements REQ-1, REQ-2
var requestScopes sync.Map

// requestScopeFor returns the connection scope a Go context belongs to: the scope [Middleware.Run] put on it
// (batch and worker code), or else the scope of an incoming net/http request (goCtx carries
// http.ServerContextKey), which ends when goCtx ends (the response was written, or the client went away): a
// transaction or a statement in flight is carried through before the connections return, and later
// statements take a connection per statement. Any other context has no scope.
// @implements REQ-1
func requestScopeFor(goCtx context.Context) *connScope {
	if s, ok := goCtx.Value(runScopeKey{}).(*connScope); ok {
		return s
	}
	if goCtx.Value(http.ServerContextKey) == nil {
		return nil
	}
	if !reflect.TypeOf(goCtx).Comparable() {
		return nil
	}
	if v, ok := requestScopes.Load(goCtx); ok {
		return v.(*connScope)
	}
	s := newConnScope()
	if v, loaded := requestScopes.LoadOrStore(goCtx, s); loaded {
		return v.(*connScope)
	}
	context.AfterFunc(goCtx, func() {
		requestScopes.Delete(goCtx)
		if err := s.close(); err != nil {
			logReleaseFailure(err)
		}
	})
	return s
}
