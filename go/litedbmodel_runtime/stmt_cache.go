// Prepared statements. database/sql prepares a statement on every db.Query / db.Exec and discards it, one more
// round trip each time (a re-parse on SQLite); these tables keep the *sql.Stmt instead. The SQL and the rows are the
// same either way.
//
//   - The statements that run on a *sql.DB share one table per *sql.DB ([dbStmtCache]). A *sql.DB-level *sql.Stmt is
//     goroutine-safe, and database/sql re-prepares it on each pooled connection.
//   - The statements of a transaction run on one *sql.Conn, which the *sql.DB's handles cannot be bound to. PostgreSQL's
//     and MySQL's connections keep them themselves (pgx; [scpMysqlConn]); for a driver that does not (SQLite) the
//     transaction has its own table ([txStmtCache]).

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"maps"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/jackc/pgx/v5/stdlib"
)

// cacheableStmt reports whether a rendered statement may be prepared+cached. A statement carrying
// RETURNING is EXCLUDED: the live MySQL path emulates RETURNING at the DRIVER-CONNECTION layer
// (scpMysqlConn.QueryContext strips RETURNING, runs the write, re-selects — see livedb.go), and a
// prepared *sql.Stmt executes via the driver's STATEMENT path (StmtQueryContext), which BYPASSES that
// conn-level interception. Caching a RETURNING statement would thus send raw `… RETURNING …` to MySQL
// (Error). RETURNING writes also run at most once per tx (negligible cache benefit). Excluding them
// keeps the cache dialect-agnostic AND byte-identical (pg/sqlite RETURNING still runs the exact SQL,
// just un-prepared). The hot path — read SELECTs + non-RETURNING writes — is still cached.
func cacheableStmt(query string) bool {
	// A cheap case-insensitive substring scan for the RETURNING keyword (bounded by a leading space to
	// avoid matching an identifier that merely ends in "returning"). The rendered SQL always spaces it.
	if containsFold(query, " returning ") || hasSuffixFold(query, " returning") {
		return false
	}
	// Transaction-control verbs (BEGIN/COMMIT/ROLLBACK/SET/SAVEPOINT/RELEASE) are the runtime's OWN tx
	// envelope, issued through the seam so middleware observes them (Phase D). They run at most ONCE per
	// tx (no reuse benefit) and some drivers treat a PREPAREd tx-control statement specially, so they
	// are executed directly (un-prepared) — byte-identical to the pre-cache path. Detected by the
	// leading verb of the trimmed statement.
	verb := leadingVerb(query)
	switch verb {
	case "begin", "commit", "rollback", "set", "savepoint", "release", "start":
		return false
	}
	return true
}

// leadingVerb returns the lowercased first whitespace-delimited token of a SQL statement (its verb).
func leadingVerb(query string) string {
	s := strings.TrimSpace(query)
	if i := strings.IndexAny(s, " \t\r\n"); i >= 0 {
		s = s[:i]
	}
	return strings.ToLower(s)
}

// containsFold is a case-insensitive strings.Contains (ASCII — the SQL keyword is ASCII).
func containsFold(s, sub string) bool {
	return strings.Contains(strings.ToLower(s), sub)
}

// hasSuffixFold is a case-insensitive strings.HasSuffix (ASCII).
func hasSuffixFold(s, suffix string) bool {
	if len(s) < len(suffix) {
		return false
	}
	return strings.EqualFold(s[len(s)-len(suffix):], suffix)
}

// dbStmtCache is the statement table of ONE *sql.DB. A reader takes no lock: preparing swaps in a copy of the map
// with the new entry. The app's SQL set is bounded (a fixed set of rendered statements per model/op), so entries are
// never evicted.
type dbStmtCache struct {
	db     *sql.DB
	mu     sync.Mutex // taken to prepare and to close, not to look up
	closed bool
	stmts  atomic.Pointer[map[stmtKey]*cachedStmt]
}

// stmtKey is a statement's text and the dialect its placeholders are still to be rendered for ("" when they are).
type stmtKey struct{ sql, dialect string }

// cachedStmt is one statement ready to run. stmt is nil for one that runs un-prepared ([cacheableStmt]); text is the
// SQL as the driver takes it.
type cachedStmt struct {
	stmt *sql.Stmt
	text string
}

var (
	dbCachesMu sync.Mutex
	dbCaches   = map[*sql.DB]*dbStmtCache{}
)

// cacheForDB returns the shared table of db, creating it on first use.
func cacheForDB(db *sql.DB) *dbStmtCache {
	dbCachesMu.Lock()
	defer dbCachesMu.Unlock()
	c := dbCaches[db]
	if c == nil {
		c = &dbStmtCache{db: db}
		c.stmts.Store(&map[stmtKey]*cachedStmt{})
		dbCaches[db] = c
	}
	return c
}

// CloseDBStmtCache drops the statement table of db and closes every *sql.Stmt in it. Call it when a *sql.DB is
// being Close()d, so the table does not outlive it. A context bound before the call stays usable: its next statement
// starts a new table. A no-op for a db that has none. Safe to call more than once.
func CloseDBStmtCache(db *sql.DB) {
	dbCachesMu.Lock()
	c := dbCaches[db]
	delete(dbCaches, db)
	dbCachesMu.Unlock()
	if c == nil {
		return
	}
	c.mu.Lock()
	c.closed = true
	stmts := *c.stmts.Swap(&map[stmtKey]*cachedStmt{})
	c.mu.Unlock()
	for _, s := range stmts {
		s.close()
	}
}

// entry returns the statement of query, preparing it on first use. The placeholders are rendered here, once per
// statement. Callers that race to prepare the same statement both prepare it, and one of the two is kept.
func (c *dbStmtCache) entry(ctx context.Context, query, dialect string) (*cachedStmt, error) {
	key := stmtKey{sql: query, dialect: dialect}
	if s := (*c.stmts.Load())[key]; s != nil {
		return s, nil
	}
	s := &cachedStmt{text: renderPlaceholders(query, dialect)}
	if cacheableStmt(s.text) {
		stmt, err := c.db.PrepareContext(ctx, s.text)
		if err != nil {
			return nil, mapSqliteError(err)
		}
		s.stmt = stmt
	}
	if kept := c.keep(key, s); kept != s {
		s.close()
		if kept == nil {
			return cacheForDB(c.db).entry(ctx, query, dialect)
		}
		return kept, nil
	}
	return s, nil
}

// keep puts s in the table and returns the statement that is there: another caller's when it was first, nil when
// the table is closed.
func (c *dbStmtCache) keep(key stmtKey, s *cachedStmt) *cachedStmt {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	stmts := *c.stmts.Load()
	if first := stmts[key]; first != nil {
		return first
	}
	next := maps.Clone(stmts)
	next[key] = s
	c.stmts.Store(&next)
	return s
}

func (s *cachedStmt) close() {
	if s.stmt != nil {
		_ = s.stmt.Close()
	}
}

// query and exec run a statement of the table; they are the *sql.DB's half of [dbConnection].
func (c *dbStmtCache) query(ctx context.Context, query, dialect string, args []any) (result, error) {
	s, err := c.entry(ctx, query, dialect)
	if err != nil {
		return result{}, err
	}
	if s.stmt != nil {
		return rowsOf(s.stmt.QueryContext(ctx, args...))
	}
	return rowsOf(c.db.QueryContext(ctx, s.text, args...))
}

func (c *dbStmtCache) exec(ctx context.Context, query, dialect string, args []any) (RunInfo, error) {
	s, err := c.entry(ctx, query, dialect)
	if err != nil {
		return RunInfo{}, err
	}
	if s.stmt != nil {
		return writeSummary(s.stmt.ExecContext(ctx, args...))
	}
	return writeSummary(c.db.ExecContext(ctx, s.text, args...))
}

// txStmtCache is a transaction's statement table, with PREPARE-ON-REPEAT: it lives as long as the transaction, so a
// statement that runs once in it would pay for a prepare it never reuses. The settle guard lets one statement at a
// time onto the connection, so the table needs no lock.
type txStmtCache struct {
	conn  *sql.Conn
	stmts map[string]*sql.Stmt // nil value: the statement has run once
}

// newTxStmtCache is the table of a transaction on conn, a connection of db; nil when the driver keeps its statements
// itself.
func newTxStmtCache(db TxDB, conn *sql.Conn) *txStmtCache {
	if d, ok := db.(interface{ Driver() driver.Driver }); ok {
		switch d.Driver().(type) {
		case *stdlib.Driver, scpMysqlDriver:
			return nil
		}
	}
	return &txStmtCache{conn: conn, stmts: map[string]*sql.Stmt{}}
}

// stmtFor is the prepared statement query runs on; nil runs it directly — on its first sight, or because it is not
// one to prepare.
func (c *txStmtCache) stmtFor(ctx context.Context, query string) *sql.Stmt {
	if c == nil {
		return nil
	}
	st, seen := c.stmts[query]
	if st != nil || !cacheableStmt(query) {
		return st
	}
	if seen {
		st, _ = c.conn.PrepareContext(ctx, query) // a statement that cannot be prepared runs directly
	}
	c.stmts[query] = st
	return st
}

// closeAll closes the statements, before their connection goes back to the pool.
func (c *txStmtCache) closeAll() {
	if c == nil {
		return
	}
	for _, st := range c.stmts {
		if st != nil {
			_ = st.Close()
		}
	}
}
