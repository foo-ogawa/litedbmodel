// litedbmodel v2 — prepared-statement reuse.
//
// database/sql prepares, runs and closes a statement with parameters on every call. A driver that keeps the prepared
// statement on the connection avoids that, as do the connections of this runtime ([keptStmts]); for the others, of a
// *sql.DB the application opened, a scope's connection prepares a statement when it repeats ([txStmtCache]). The SQL and
// the rows are the same either way.

package litedbmodel_runtime

import (
	"container/list"
	"context"
	"database/sql"
	"database/sql/driver"
	"regexp"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5/stdlib"
	"modernc.org/sqlite"
)

// cacheableStmt reports whether a rendered statement may be prepared+cached. A statement carrying
// RETURNING is EXCLUDED: the live MySQL path emulates RETURNING at the DRIVER-CONNECTION layer
// (scpMysqlConn.QueryContext strips RETURNING, runs the write, re-selects — see livedb.go), and a
// prepared *sql.Stmt executes via the driver's STATEMENT path (StmtQueryContext), which BYPASSES that
// conn-level interception. Caching a RETURNING statement would thus send raw `… RETURNING …` to MySQL
// (Error). RETURNING writes also run at most once per tx (negligible cache benefit). Excluding them
// keeps the cache dialect-agnostic AND byte-identical (pg/sqlite RETURNING still runs the exact SQL,
// just un-prepared). The hot path — read SELECTs + non-RETURNING writes — is still cached.
// @implements PERF-1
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
// @implements PERF-1
func leadingVerb(query string) string {
	s := strings.TrimSpace(query)
	if i := strings.IndexAny(s, " \t\r\n"); i >= 0 {
		s = s[:i]
	}
	return strings.ToLower(s)
}

// containsFold is a case-insensitive strings.Contains (ASCII — the SQL keyword is ASCII).
// @implements PERF-1
func containsFold(s, sub string) bool {
	return strings.Contains(strings.ToLower(s), sub)
}

// hasSuffixFold is a case-insensitive strings.HasSuffix (ASCII).
// @implements PERF-1
func hasSuffixFold(s, suffix string) bool {
	if len(s) < len(suffix) {
		return false
	}
	return strings.EqualFold(s[len(s)-len(suffix):], suffix)
}

// keepsStatements reports whether conn, of db, keeps the statements it prepared for as long as it lives: those of pgx do,
// and of this runtime ([keptStmts]). Preparing them again through database/sql would only add round-trips.
// @implements PERF-1
func keepsStatements(db txDatabase, conn *sql.Conn) bool {
	sqlDB, ok := db.(*sql.DB)
	if !ok {
		return false
	}
	switch sqlDB.Driver().(type) {
	case *stdlib.Driver, scpMysqlDriver:
		return true
	case *sqlite.Driver: // of a database this runtime opened, not of one the application did
		keeps := false
		_ = conn.Raw(func(driverConn any) error { _, keeps = driverConn.(*keepingConn); return nil })
		return keeps
	}
	return false
}

// maxConnStmts is how many prepared statements a connection keeps: pgx's default for PostgreSQL. A MySQL server counts
// those of every connection against its max_prepared_stmt_count.
// @implements PERF-1
const maxConnStmts = 512

// maxListStmts is how many of those have a list in them, whose text is another for each length of it.
// @implements PERF-1, SQL-2
const maxListStmts = 32

// hasList: does query compare a column with values, a ? each?
// @implements PERF-1, SQL-2
var hasList = regexp.MustCompile(` IN \(+(?:\?|(?:CAST|UNHEX|CONCAT)\(\?)|\(VALUES ROW\(`).MatchString

// keptStmts are the statements prepared on one driver connection, by SQL text, and used their order of last use (the
// latest first). database/sql uses a connection from one goroutine at a time.
// @implements PERF-1
type keptStmts struct {
	stmts map[string]*list.Element
	used  list.List // of *keptStmt
}

// keptStmt is busy while a result of it is open, and is closed after that once it is not kept.
// @implements PERF-1
type keptStmt struct {
	driver.Stmt
	query         string
	busy, dropped bool
	list          bool // it has a list ([hasList])
}

// @implements PERF-1
func (k *keptStmts) has(query string) bool { return k.stmts[query] != nil }

// of is the statement kept for query, prepared on its first use, or while the kept one is busy one of its own. It is busy
// until the caller frees it.
// @implements PERF-1
func (k *keptStmts) of(query string, prepare func() (driver.Stmt, error)) (*keptStmt, error) {
	at := k.stmts[query]
	if at != nil {
		if st := at.Value.(*keptStmt); !st.busy {
			k.used.MoveToFront(at)
			st.busy = true
			return st, nil
		}
	} else if err := k.makeRoom(query); err != nil {
		return nil, err
	}
	stmt, err := prepare()
	if err != nil {
		return nil, err
	}
	st := &keptStmt{Stmt: stmt, query: query, busy: true, dropped: at != nil, list: hasList(query)}
	if at == nil {
		if k.stmts == nil {
			k.stmts = map[string]*list.Element{}
		}
		k.stmts[query] = k.used.PushFront(st)
	}
	return st, nil
}

// makeRoom drops the statement used the longest ago where there is no place for query beside those kept: of one with a list,
// beside those with one.
// @implements PERF-1, SQL-2
func (k *keptStmts) makeRoom(query string) error {
	oldest := k.used.Back()
	if hasList(query) {
		lists := 0
		var last *list.Element
		for e := k.used.Front(); e != nil; e = e.Next() {
			if e.Value.(*keptStmt).list {
				lists++
				last = e
			}
		}
		if lists >= maxListStmts {
			return k.drop(last)
		}
	}
	if k.used.Len() < maxConnStmts {
		return nil
	}
	return k.drop(oldest)
}

// @implements PERF-1
func (k *keptStmts) drop(e *list.Element) error {
	st := k.used.Remove(e).(*keptStmt)
	delete(k.stmts, st.query)
	st.dropped = true
	if st.busy {
		return nil
	}
	return st.Close()
}

// free ends the run of the statement.
// @implements PERF-1
func (s *keptStmt) free() error {
	s.busy = false
	if s.dropped {
		return s.Close()
	}
	return nil
}

// close closes the statements, before their connection is.
// @implements PERF-1
func (k *keptStmts) close() {
	for at := k.used.Front(); at != nil; at = at.Next() {
		_ = at.Value.(*keptStmt).Close()
	}
	k.stmts, k.used = nil, list.List{}
}

// txStmtCache is the prepared-statement cache of one owned connection, for a driver that has none, with PREPARE-ON-REPEAT: ONE owned
// *sql.Conn, statements prepared on it (conn.PrepareContext) so every handle is bound to the pinned
// connection. It is goroutine-safe: the settle guard admits a tx body's statements CONCURRENTLY on one
// txCtx (a shared RLock — goroutines the body joins before returning), so its maps are guarded by mu
// (an unguarded map aborted the whole process on concurrent statements, #348). database/sql itself
// serializes the statements on the one *sql.Conn. A concurrent tx owns a DIFFERENT *sql.Conn + a
// DIFFERENT cache.
//
// Why prepare-on-repeat: a tx is short-lived (its owned conn returns to the pool at COMMIT/ROLLBACK),
// so a prepared stmt CANNOT be reused across transactions — only WITHIN the tx body. A statement used
// ONCE in the tx would pay a NET EXTRA round-trip if prepared (PrepareContext + Exec vs a pipelined
// ExecContext). So a statement runs DIRECTLY (uncached) on first sight and is only PREPARED+cached when
// it REPEATS within the same tx — zero regression for one-shot writes, the reuse win for an intra-tx
// loop of identical statements. Every cached stmt is CLOSED via [closeAll] at tx teardown (the handles
// must not outlive the connection they were prepared on).
// @implements PERF-1
type txStmtCache struct {
	conn *sql.Conn
	mu   sync.Mutex // guards stmts
	// stmts holds every statement seen on the connection: nil until it repeats and is prepared.
	stmts map[string]*sql.Stmt
}

// @implements PERF-1
func newTxStmtCache(conn *sql.Conn) *txStmtCache {
	return &txStmtCache{conn: conn, stmts: map[string]*sql.Stmt{}}
}

// stmtFor returns the prepared statement query runs on, or nil when the caller runs it directly: on first
// sight (recorded here, so the NEXT occurrence prepares), when it is not one to prepare ([cacheableStmt] —
// asked only of a statement that repeats), and when preparing it failed (a driver may refuse to PREPARE what
// it runs directly). A nil cache prepares nothing. The lock is held across the prepare, so two concurrent
// repeats of one query prepare it ONCE (no overwritten handle escapes closeAll); the one *sql.Conn
// serializes the prepare anyway.
// @implements PERF-1
func (c *txStmtCache) stmtFor(ctx context.Context, query string) *sql.Stmt {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	st, seen := c.stmts[query]
	if !seen {
		c.stmts[query] = nil
		return nil
	}
	if st == nil && cacheableStmt(query) {
		if prepared, err := c.conn.PrepareContext(ctx, query); err == nil {
			st = prepared
			c.stmts[query] = st
		}
	}
	return st
}

// closeAll closes every cached prepared statement (called at tx teardown, BEFORE the owned *sql.Conn
// is released to the pool — the stmts are bound to that conn and must not leak). Errors are ignored
// (a poisoned connection's stmt-close can fail; the connection is being torn down regardless).
// @implements PERF-1
func (c *txStmtCache) closeAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, st := range c.stmts {
		if st != nil {
			_ = st.Close()
		}
		delete(c.stmts, k)
	}
}
