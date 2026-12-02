// litedbmodel v2 SCP — live SQLite FILE driver wiring (Go).
//
// The sibling of [OpenPostgres] / [OpenMysql] (livedb.go): [OpenSqlite] opens a SQLite database file
// through the pure-Go modernc.org/sqlite driver (registered as "sqlite"; CGO_ENABLED=0 builds). The
// connection PRAGMAs travel in the DSN as `_pragma=` parameters, which modernc runs on EVERY new
// connection the *sql.DB pool opens — so journal_mode / synchronous / busy_timeout / foreign_keys hold
// on every pooled connection, not only the first. (journal_mode=WAL persists in the file; the other
// three are per-connection and would otherwise be lost on each reconnect.)

package litedbmodel_runtime

import (
	"database/sql"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	_ "modernc.org/sqlite" // PURE-GO sqlite driver (registered as "sqlite")
)

// SqliteOptions are the per-connection PRAGMAs and the pool ceiling [OpenSqlite] applies. A zero value
// selects the default of each field.
type SqliteOptions struct {
	// JournalMode is `PRAGMA journal_mode`: DELETE, TRUNCATE, PERSIST, MEMORY, WAL or OFF
	// (case-insensitive). "" ⇒ WAL.
	JournalMode string
	// Synchronous is `PRAGMA synchronous`: OFF, NORMAL, FULL or EXTRA (case-insensitive). "" ⇒ FULL.
	Synchronous string
	// BusyTimeoutMillis is `PRAGMA busy_timeout` (milliseconds a locked database is retried). 0 ⇒ 5000.
	BusyTimeoutMillis int
	// ForeignKeys is `PRAGMA foreign_keys`. nil ⇒ ON.
	ForeignKeys *bool
	// MaxOpenConns is the *sql.DB pool ceiling. 0 ⇒ [DefaultPoolSize].
	MaxOpenConns int
}

// Defaults of [SqliteOptions].
const (
	DefaultSqliteJournalMode       = "WAL"
	DefaultSqliteSynchronous       = "FULL"
	DefaultSqliteBusyTimeoutMillis = 5000
)

var (
	sqliteJournalModes = map[string]bool{"DELETE": true, "TRUNCATE": true, "PERSIST": true, "MEMORY": true, "WAL": true, "OFF": true}
	sqliteSynchronous  = map[string]bool{"OFF": true, "NORMAL": true, "FULL": true, "EXTRA": true}
)

// sqliteDSN builds the modernc DSN: the file path plus one `_pragma=` per PRAGMA. busy_timeout comes
// first so the later journal_mode switch already waits on a locked file.
func sqliteDSN(path string, o SqliteOptions) (string, error) {
	if path == "" {
		return "", fmt.Errorf("OpenSqlite: path is empty")
	}
	if strings.ContainsRune(path, '?') {
		return "", fmt.Errorf("OpenSqlite: path must not contain '?': %q", path)
	}
	journal := strings.ToUpper(o.JournalMode)
	if journal == "" {
		journal = DefaultSqliteJournalMode
	}
	if !sqliteJournalModes[journal] {
		return "", fmt.Errorf("OpenSqlite: unknown journal_mode %q", o.JournalMode)
	}
	sync := strings.ToUpper(o.Synchronous)
	if sync == "" {
		sync = DefaultSqliteSynchronous
	}
	if !sqliteSynchronous[sync] {
		return "", fmt.Errorf("OpenSqlite: unknown synchronous %q", o.Synchronous)
	}
	busy := o.BusyTimeoutMillis
	if busy < 0 {
		return "", fmt.Errorf("OpenSqlite: BusyTimeoutMillis must be >= 0, got %d", busy)
	}
	if busy == 0 {
		busy = DefaultSqliteBusyTimeoutMillis
	}
	fk := 1
	if o.ForeignKeys != nil && !*o.ForeignKeys {
		fk = 0
	}
	q := url.Values{}
	q.Add("_pragma", "busy_timeout("+strconv.Itoa(busy)+")")
	q.Add("_pragma", "journal_mode("+journal+")")
	q.Add("_pragma", "synchronous("+sync+")")
	q.Add("_pragma", "foreign_keys("+strconv.Itoa(fk)+")")
	return path + "?" + q.Encode(), nil
}

// OpenSqlite opens the SQLite database file at path (created if absent) with the PRAGMAs of opts applied
// to every pooled connection, and verifies it with a Ping. The pool is sized to opts.MaxOpenConns
// (default [DefaultPoolSize]).
func OpenSqlite(path string, opts SqliteOptions) (*sql.DB, error) {
	dsn, err := sqliteDSN(path, opts)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	n := opts.MaxOpenConns
	if n == 0 {
		n = DefaultPoolSize
	}
	db.SetMaxOpenConns(n)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}
