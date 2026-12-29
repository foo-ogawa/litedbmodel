// litedbmodel v2 SCP — Phase C (#89, go) driver POOL FACTORIES.
//
// The go analogue of the TS `makesql/pool-executor.ts` pgPoolFactory / mysqlPoolFactory (#87):
// [BuildRoutingConfig] OWNS pool construction so the C3 config's CONSTRUCTION knobs — pool sizing
// (MaxPool) + IdleTimeoutMillis + KeepAlive/KeepAliveInitialDelayMillis + ConnectTimeoutMillis — reach
// the real *sql.DB and its driver at construction.
//
// The critical go-specific point (the #87 blocker was passing a pre-built pool that IGNORED sizing):
// go's database/sql sizing is set on the *sql.DB AFTER it is opened — so the factory opens it and THEN
// applies SetMaxOpenConns / SetMaxIdleConns / SetConnMaxIdleTime on the FRESH *sql.DB. The configured
// MaxOpenConns is thus the SOLE bound on live connections; there is no second un-sized *sql.DB path.
// The driver-side knobs travel in the driver's own config: the connect timeout (its connect bound) and
// the TCP keepalive (the dialer it opens sockets with); the connect timeout also bounds every
// [SQLDBPool] checkout. The session values (queryTimeout/searchPath/charset) travel in the connection
// startup, built from the pool's own config.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"math"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	gomysql "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

// applyPoolSizing applies the C3 pool knobs to a freshly-opened *sql.DB (the go equivalent of pg's
// `new Pool({max, idleTimeoutMillis})` — set on the *sql.DB, not passed to the driver). MaxOpenConns =
// MaxPool is the SOLE cap on live connections. A released connection is kept idle (MaxIdleConns =
// MaxPool) and closed once it has been unused for IdleTimeoutMillis (SetConnMaxIdleTime) — the one
// source of the idle bound. No lifetime bound is set: a connection lives until it idles out or breaks.
// MinPool has no database/sql mapping (no idle floor; see [ConnectionConfig.MinPool]).
// @implements CONF-8, CONF-11
func applyPoolSizing(db *sql.DB, config ResolvedConnectionConfig) {
	db.SetMaxOpenConns(config.MaxPool) // ← the SOLE cap source (config.MaxPool only)
	idle := config.MaxPool
	if idle == 0 { // no limit: database/sql would keep none idle
		idle = math.MaxInt
	}
	db.SetMaxIdleConns(idle)
	db.SetConnMaxIdleTime(time.Duration(config.IdleTimeoutMillis) * time.Millisecond)
}

// tcpDialer is the dialer both drivers open their TCP connections with — where KeepAlive lands.
// KeepAlive=true turns TCP keepalive on with the first probe after KeepAliveInitialDelayMillis of
// idleness (net.Dialer.KeepAlive). KeepAlive=false turns it OFF (a negative KeepAlive): the contract's
// false is the TS drivers' false — pg and mysql2 leave the socket without keepalive unless asked — and
// a zero net.Dialer.KeepAlive would instead switch Go's own default (keepalive every 15s) on.
// @implements CONF-8
func tcpDialer(c ResolvedConnectionConfig) *net.Dialer {
	keepAlive := time.Duration(-1)
	if c.KeepAlive {
		keepAlive = time.Duration(c.KeepAliveInitialDelayMillis) * time.Millisecond
	}
	return &net.Dialer{KeepAlive: keepAlive}
}

// pgSSL is the TLS the config sets for a PostgreSQL connection, nil when it sets none.
// @implements CONF-5
func pgSSL(c ResolvedConnectionConfig) *PostgresSSL {
	if c.Postgres == nil {
		return nil
	}
	return c.Postgres.SSL
}

// pgDSN builds a pgx-stdlib DSN from a resolved config (postgres://user:pass@host:port/db). Without PGSSLMODE it
// says sslmode=disable; with it, it names no sslmode, and pgx reads PGSSLMODE and the other libpq variables. With
// [PostgresSSL] it names sslmode=disable and no sslrootcert, so that pgx reads neither variable and builds no TLS
// of its own: [pgConnConfig] sets that of the config.
// Each value is escaped, so a character a URL gives a meaning to (`/ # ? % @ :`) stays part of it.
// @implements CONF-1, CONF-5, CONF-5-1
func pgDSN(c ResolvedConnectionConfig) string {
	u := url.URL{
		Scheme: "postgres",
		User:   url.UserPassword(c.User, c.Password),
		Host:   net.JoinHostPort(c.Host, strconv.Itoa(c.Port)),
		Path:   "/" + c.Database,
	}
	switch {
	case pgSSL(c) != nil:
		u.RawQuery = "sslmode=disable&sslrootcert="
	case os.Getenv("PGSSLMODE") == "":
		u.RawQuery = "sslmode=disable"
	}
	return u.String()
}

// pgConnConfig is the pgx config [PgPoolFactory] opens its *sql.DB with: the DSN's connection params,
// ConnectTimeout = ConnectTimeoutMillis (the whole connect — dial + startup — at millisecond precision;
// pgx reads 0 as no limit), the [tcpDialer] and the TLS of [PostgresSSL], with no plain-text fallback.
// @implements CONF-5, CONF-8
func pgConnConfig(c ResolvedConnectionConfig) (*pgx.ConnConfig, error) {
	if c.Charset != "" && !strings.EqualFold(c.Charset, "UTF8") {
		return nil, configFailure("Charset " + c.Charset + " is not supported by PostgreSQL connections, which use UTF8")
	}
	connConfig, err := pgx.ParseConfig(pgDSN(c))
	if err != nil {
		return nil, err
	}
	connConfig.ConnectTimeout = time.Duration(c.ConnectTimeoutMillis) * time.Millisecond
	connConfig.DialFunc = tcpDialer(c).DialContext
	if ssl := pgSSL(c); ssl != nil {
		tlsConfig, err := (*MysqlSSL)(ssl).tlsConfig()
		if err != nil {
			return nil, err
		}
		tlsConfig.ServerName = connConfig.Host
		connConfig.TLSConfig = tlsConfig
		connConfig.Fallbacks = nil
	}
	if c.QueryTimeout > 0 {
		// Sent in the connection startup: no statement per checkout.
		connConfig.RuntimeParams["statement_timeout"] = strconv.Itoa(c.QueryTimeout)
	}
	if c.SearchPath != "" {
		connConfig.RuntimeParams["search_path"] = c.SearchPath
	}
	if c.Charset != "" {
		// pgx sends the text in UTF-8 and does not tell the server so.
		connConfig.RuntimeParams["client_encoding"] = "UTF8"
	}
	return connConfig, nil
}

// mysqlConfig is the go-sql-driver config [MysqlPoolFactory] opens its *sql.DB with: the connection
// params, Timeout = ConnectTimeoutMillis (the dial; the driver reads 0 as no limit) and the [tcpDialer].
// @implements CONF-1, CONF-8
func mysqlConfig(c ResolvedConnectionConfig) *gomysql.Config {
	cfg := gomysql.NewConfig()
	cfg.User = c.User
	cfg.Passwd = c.Password
	cfg.Net = "tcp"
	cfg.Addr = net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
	cfg.DBName = c.Database
	if c.Charset != "" {
		// The character set the user names goes with the connection (SET NAMES at connect).
		_ = cfg.Apply(gomysql.Charset(c.Charset, ""))
	}
	applyMysqlConnectionValues(cfg, c.QueryTimeout, false)
	cfg.Timeout = time.Duration(c.ConnectTimeoutMillis) * time.Millisecond
	cfg.DialFunc = tcpDialer(c).DialContext
	return cfg
}

// pgMayBeClosed reports whether a pooled connection is pinged before it is used, which costs a round trip: when something
// waits to be read, for the server says nothing on a connection nobody uses unless it closes it, and, for a server that
// went away without a word, when it was unused for a second.
// @implements CONF-11, TX-8
func pgMayBeClosed(_ context.Context, conn stdlib.ShouldPingParams) bool {
	return conn.IdleDuration > time.Second || hasUnread(conn.Conn.PgConn().Conn())
}

// PgPoolFactory is a [PoolFactory] for Postgres (pgx stdlib): opens a *sql.DB from a
// [ResolvedConnectionConfig] ([pgConnConfig]) and applies the pool SIZING (MaxOpenConns = MaxPool) +
// idle timeout AT CONSTRUCTION — the config is the sole source of the cap. Returns the
// owned-connection [connPool] adapter (checkouts bounded by ConnectTimeoutMillis) + a closer (db.Close).
// role is accepted for the reader/writer replica split (the caller may vary host per role via the
// config it passes); this factory ignores it (same params for both — a real replica split would carry
// a different host in each setup). Mirrors the TS pgPoolFactory.
// @implements CONF-1, CONF-8
func PgPoolFactory() PoolFactory {
	return func(config ResolvedConnectionConfig, _ string) (BuiltPool, error) {
		connConfig, err := pgConnConfig(config)
		if err != nil {
			if _, isFailure := err.(*SqlFailure); isFailure {
				return BuiltPool{}, err
			}
			return BuiltPool{}, mapSqliteError(err)
		}
		db := stdlib.OpenDB(*connConfig, stdlib.OptionShouldPing(pgMayBeClosed))
		applyPoolSizing(db, config)
		pool := NewSQLDBPool(db, config.ConnectTimeoutMillis)
		if err := pool.ping(); err != nil {
			_ = db.Close()
			return BuiltPool{}, mapSqliteError(err)
		}
		return BuiltPool{Pool: pool, Close: db.Close}, nil
	}
}

// MysqlPoolFactory is a [PoolFactory] for MySQL (the RETURNING-emulating "mysql-scp" connector): opens
// a *sql.DB from a [ResolvedConnectionConfig] ([mysqlConfig]) and applies the pool SIZING
// (MaxOpenConns = MaxPool) + idle timeout AT CONSTRUCTION (the config is the sole source of the cap).
// Returns the owned-connection [connPool] adapter (checkouts bounded by ConnectTimeoutMillis — the checkout
// context reaches the handshake through the connector) + a closer. Mirrors the TS mysqlPoolFactory
// (mysql2 has no min idle floor; neither has database/sql — see [ConnectionConfig.MinPool]).
// @implements CONF-1, CONF-8, CONF-2
func MysqlPoolFactory() PoolFactory {
	return func(config ResolvedConnectionConfig, _ string) (BuiltPool, error) {
		driverConfig := mysqlConfig(config)
		if err := applyMysqlOptions(driverConfig, config.Mysql); err != nil {
			return BuiltPool{}, mapSqliteError(err)
		}
		connector, err := newScpMysqlConnector(driverConfig)
		if err != nil {
			return BuiltPool{}, mapSqliteError(err)
		}
		db := sql.OpenDB(connector)
		applyPoolSizing(db, config)
		pool := NewSQLDBPool(db, config.ConnectTimeoutMillis)
		if err := pool.ping(); err != nil {
			_ = db.Close()
			return BuiltPool{}, mapSqliteError(err)
		}
		return BuiltPool{Pool: pool, Close: db.Close}, nil
	}
}

// applyMysqlConnectionValues gives a MySQL connection what it carries from the moment it is made: an UPDATE
// reports the rows it matched (FOUND_ROWS, the TypeScript driver's default), and the query timeout, when there
// is one, goes with the one SET the driver sends when it connects. Both the pool factory ([mysqlConfig]) and
// the DSN opener ([scpMysqlDriver.OpenConnector]) build their connection through this one function; a value
// the DSN itself names is the user's and is kept.
// @implements CONF-8, CONF-10
func applyMysqlConnectionValues(cfg *gomysql.Config, queryTimeoutMillis int, keepClientFoundRows bool) {
	if !keepClientFoundRows {
		cfg.ClientFoundRows = true
	}
	if _, ok := cfg.Params["max_execution_time"]; !ok && queryTimeoutMillis > 0 {
		if cfg.Params == nil {
			cfg.Params = map[string]string{}
		}
		cfg.Params["max_execution_time"] = strconv.Itoa(queryTimeoutMillis)
	}
}
