// litedbmodel v2 SCP — SQL driver seam (database/sql).
//
// The runtime executes rendered SQL through the standard database/sql surface, so the SAME
// runtime plugs into any driver (the conformance bar uses an in-proc pure-Go SQLite —
// modernc.org/sqlite — the sanctioned in-proc substitute for a docker integration DB; a
// pgx/mysql driver plugs into the same seam later, spec §10 language-axis + the deferred live
// PG/MySQL cross-language pass).
//
// Value marshalling at the boundary mirrors the TS reference:
//   - a rendered param (bc Value: int64/float64/string/bool/nil/[]Value/*Obj) is converted to a
//     driver-bindable arg (toDriverParam); an emit `{obj:…}` payload is JSON-serialized to a text
//     column (write-runtime.ts toDriverParam), preserving bc key order.
//   - a result row column is read back as a bc Value (int64 for integers, float64, string, []byte
//     → string, bool, nil) so the assembled result encodes identically to better-sqlite3's rows.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
	"time"

	bc "github.com/foo-ogawa/behavior-contracts/go"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// jsonEscapeString writes a JSON string literal NATIVELY (JS JSON.stringify form) — no encoding/json.
// The exec path (IN-list JSON params, emit payload text) must carry no JSON library, so string/key
// escaping is hand-written: `"`/`\` and the C0 control chars escape; unicode is left raw (matching
// JSON.stringify's default, byte-true to the TS reference + the codegen cell's jsonEscapeInto).
func jsonEscapeString(s string) string {
	var sb strings.Builder
	sb.Grow(len(s) + 2)
	sb.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			sb.WriteString(`\"`)
		case '\\':
			sb.WriteString(`\\`)
		case '\n':
			sb.WriteString(`\n`)
		case '\r':
			sb.WriteString(`\r`)
		case '\t':
			sb.WriteString(`\t`)
		case '\b':
			sb.WriteString(`\b`)
		case '\f':
			sb.WriteString(`\f`)
		default:
			if r < 0x20 {
				sb.WriteString(`\u`)
				h := strconv.FormatInt(int64(r), 16)
				for len(h) < 4 {
					h = "0" + h
				}
				sb.WriteString(h)
			} else {
				sb.WriteRune(r)
			}
		}
	}
	sb.WriteByte('"')
	return sb.String()
}

// SQLDB is the minimal database/sql surface the runtime needs (a *sql.DB or *sql.Tx satisfies it).
type SQLDB interface {
	Query(query string, args ...any) (*sql.Rows, error)
	Exec(query string, args ...any) (sql.Result, error)
}

// TxDB is the transaction-capable database/sql surface (a *sql.DB satisfies all). Conn checks out ONE
// OWNED pooled connection (Phase D / #94 — the tx restructure: the runtime issues its OWN
// BEGIN/COMMIT/ROLLBACK/SET tx-control as REAL SQL strings THROUGH the seam on this one owned
// connection, so a registered middleware OBSERVES them). The tx machinery ([ExecutionContext]'s
// ConnectionFor) asserts this surface off the base db to check out the tx-owned *sql.Conn.
type TxDB interface {
	Conn(ctx context.Context) (*sql.Conn, error)
	Begin() (*sql.Tx, error)
	BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
}

// connSQLDB adapts an OWNED *sql.Conn to the [SQLDB] surface (Phase D / #94 tx restructure): every
// statement — including the runtime's OWN BEGIN/COMMIT/ROLLBACK/SET tx-control — runs on the SAME one
// owned pooled connection via the connection-bound ExecContext/QueryContext. This is what lets the
// runtime issue tx-control as REAL SQL strings THROUGH the seam (middleware-visible), on the pinned
// connection, without a *sql.Tx handle (whose BEGIN/Commit/Rollback are opaque method calls the seam
// can't observe). A *sql.Conn is exactly ONE pooled connection held for its lifetime — the same
// ownership guarantee a *sql.Tx gives — so concurrent transactions each own a DISTINCT connection.
type connSQLDB struct {
	conn *sql.Conn
	ctx  context.Context //nolint:containedctx // the owned-conn seam rides the tx's Go ctx (§3)
	// cache is the tx's per-connection prepared-statement cache (present ⇒ the tx-owned path reuses a
	// *sql.Stmt bound to THIS *sql.Conn across the tx body; nil ⇒ prepare-per-call, byte-identical).
	// Every cached stmt is closed at tx teardown (the handles are bound to conn and must not outlive it).
	cache *txStmtCache
}

func (c connSQLDB) Query(query string, args ...any) (*sql.Rows, error) {
	return c.conn.QueryContext(c.ctx, query, args...)
}

func (c connSQLDB) Exec(query string, args ...any) (sql.Result, error) {
	return c.conn.ExecContext(c.ctx, query, args...)
}

// queryCached reuses a tx-cached *sql.Stmt via PREPARE-ON-REPEAT (see [txStmtCache]): a statement runs
// DIRECTLY on first sight and is prepared+reused only when it REPEATS within the tx. A prepare failure
// (e.g. a driver that refuses to PREPARE a tx-control verb) FALLS BACK to a direct QueryContext — it
// never fails a statement the direct path would have run (byte-identical).
func (c connSQLDB) queryCached(query string, args []any) (*sql.Rows, error) {
	if c.cache != nil && cacheableStmt(query) {
		if st, ok := c.cache.lookup(query); ok {
			rows, qerr := st.QueryContext(c.ctx, args...)
			if qerr != nil {
				return nil, mapSqliteError(qerr)
			}
			return rows, nil
		}
		if st, err := c.cache.prepareRepeat(c.ctx, query); err == nil && st != nil {
			rows, qerr := st.QueryContext(c.ctx, args...)
			if qerr != nil {
				return nil, mapSqliteError(qerr)
			}
			return rows, nil
		}
	}
	rows, err := c.conn.QueryContext(c.ctx, query, args...)
	if err != nil {
		return nil, mapSqliteError(err)
	}
	return rows, nil
}

// execCached reuses a tx-cached *sql.Stmt via PREPARE-ON-REPEAT for a write; on first sight (or a
// prepare failure) it runs directly via ExecContext (byte-identical). Tx-control (BEGIN/COMMIT/
// ROLLBACK/SET) is excluded by cacheableStmt and always runs directly.
func (c connSQLDB) execCached(query string, args []any) (sql.Result, error) {
	if c.cache != nil && cacheableStmt(query) {
		if st, ok := c.cache.lookup(query); ok {
			res, eerr := st.ExecContext(c.ctx, args...)
			if eerr != nil {
				return nil, mapSqliteError(eerr)
			}
			return res, nil
		}
		if st, err := c.cache.prepareRepeat(c.ctx, query); err == nil && st != nil {
			res, eerr := st.ExecContext(c.ctx, args...)
			if eerr != nil {
				return nil, mapSqliteError(eerr)
			}
			return res, nil
		}
	}
	res, err := c.conn.ExecContext(c.ctx, query, args...)
	if err != nil {
		return nil, mapSqliteError(err)
	}
	return res, nil
}

// toDriverParam converts a rendered bc Value to a driver-bindable arg (render-path parity with
// runtime.ts / write-runtime.ts toDriverParam). Scalars bind directly (database/sql accepts
// int64/float64/string/bool/nil). An object value (an emit payload) is JSON-serialized to a text
// column, matching TS's `JSON.stringify` (plain numbers, key insertion order preserved). An array
// (IN-list element) never reaches here as a whole (elements are flattened at render).
func toDriverParam(v bc.Value) any {
	switch t := v.(type) {
	case *bc.Obj:
		return jsStringify(t) // JSON text for the outbox payload column (JS JSON.stringify parity)
	case float64:
		// A rendered whole number may arrive as float64 (a JS-number-valued param). go-sql-driver's
		// binary prepared-statement protocol sends a float64 as DOUBLE,
		// which MySQL rejects for an integer slot such as `LIMIT ?` (Error 1210). Bind an integral
		// value int64 can hold as int64 so it lands in the integer slot; both drivers coerce int↔numeric otherwise.
		if n, ok := wholeInt64(t); ok {
			return n
		}
		return v
	default:
		return v
	}
}

// jsStringify serializes a bc Value the way TS's `JSON.stringify` does: numbers (int64 or float64)
// print as plain JSON numbers (no `$bigint`/`{float}` tag — this is the DB-payload boundary, not
// the conformance corpus), a whole float prints as an integer, object key order is preserved.
func jsStringify(v bc.Value) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case bool:
		if t {
			return "true"
		}
		return "false"
	case string:
		return jsonEscapeString(t)
	case int64:
		return strconv.FormatInt(t, 10)
	case float64:
		return encodeFloat(t)
	case []bc.Value:
		parts := make([]string, len(t))
		for i, e := range t {
			parts[i] = jsStringify(e)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case *bc.Obj:
		parts := make([]string, 0, t.Len())
		for _, k := range t.Keys {
			parts = append(parts, jsonEscapeString(k)+":"+jsStringify(t.Vals[k]))
		}
		return "{" + strings.Join(parts, ",") + "}"
	default:
		return "null"
	}
}

// scanCell converts one scanned column (database/sql's dynamic type) to its wire cell, matching the
// TS row encoding: an INTEGER column stays an exact int64 (the wire carries int and float as DISTINCT
// kinds, so a column declared `Int` cannot be satisfied by a float), real → float, bool → bool,
// text/[]byte → string, NULL → null. (The bc-int / `$bigint` encoding is reserved for render-path
// arithmetic values, not rows.) A time cell depends on its column too, so scanRows renders it ([timeText]).
func scanCell(v any) wire.WireValue {
	switch t := v.(type) {
	case nil:
		return wire.WireNull()
	case int64:
		return wire.WireInt(t)
	case float64:
		return wire.WireFloat(t)
	case bool:
		return wire.WireBool(t)
	case []byte:
		return wire.WireStr(string(t))
	case string:
		return wire.WireStr(t)
	default:
		return wire.WireStr(fmt.Sprintf("%v", t))
	}
}

// timeText is the canonical text of a time cell, the SAME one the rust driver's pg_cell_to_wire emits and
// PostgreSQL prints: the UTC wall clock `YYYY-MM-DD HH:MM:SS`, with its sub-second digits (at most 6, no
// trailing zero) when it has any — NOT Go's default `%v` (`… +0000 UTC`), a driver-native rendering below
// the v2 date→canonical-string read contract. A DATE column's cell is its date; SQLite types no value, so
// one that holds a time of day keeps it.
func timeText(t time.Time, isDate bool) string {
	t = t.UTC()
	if isDate && t.Equal(t.Truncate(24*time.Hour)) {
		return t.Format("2006-01-02")
	}
	return t.Format("2006-01-02 15:04:05.999999")
}

// dateColumns reports which columns of the result set the driver types as DATE.
func dateColumns(rows *sql.Rows) ([]bool, error) {
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, mapSqliteError(err)
	}
	out := make([]bool, len(types))
	for i, ct := range types {
		out[i] = ct.DatabaseTypeName() == "DATE"
	}
	return out, nil
}

// queryRows runs a SELECT/RETURNING statement and returns the rows as wire rows (column order
// preserved), or a mapped SqlFailure. db.Query PREPAREs a fresh statement per call; the cached seam
// ([cachedSQLDB]) reuses a prepared *sql.Stmt instead (byte-identical rows, one fewer prepare
// round-trip).
func queryRows(db SQLDB, query string, args []any) ([]wire.WireValue, error) {
	if c, ok := db.(cachedSQLDB); ok {
		rows, err := c.queryCached(query, args)
		if err != nil {
			return nil, err // already mapped by queryCached
		}
		return scanRows(rows)
	}
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil, mapSqliteError(err)
	}
	return scanRows(rows)
}

// scanRows drains a *sql.Rows into wire rows (the shared scan the cached + uncached paths use). It
// closes rows before returning (both paths hand it ownership).
func scanRows(rows *sql.Rows) ([]wire.WireValue, error) {
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, mapSqliteError(err)
	}
	// One reusable scan-target pair for the whole result set (raw cells + their pointers): rows.Scan
	// overwrites raw[i] each row, and scanCell copies the cell out into the wire row immediately, so the
	// same backing arrays serve every row.
	raw := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range raw {
		ptrs[i] = &raw[i]
	}
	var isDate []bool // which columns are DATE, looked up at the first time cell
	var out []wire.WireValue
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return nil, mapSqliteError(err)
		}
		fields := make([]wire.WireField, len(cols))
		for i, c := range cols {
			// The pgx and SQLite drivers scan a TIMESTAMP/DATE column as a native time.Time (MySQL returns
			// these as text).
			if t, ok := raw[i].(time.Time); ok {
				if isDate == nil {
					if isDate, err = dateColumns(rows); err != nil {
						return nil, err
					}
				}
				fields[i] = wire.WireField{Key: c, Val: wire.WireStr(timeText(t, isDate[i]))}
				continue
			}
			fields[i] = wire.WireField{Key: c, Val: scanCell(raw[i])}
		}
		out = append(out, wire.WireRowOf(fields))
	}
	if err := rows.Err(); err != nil {
		return nil, mapSqliteError(err)
	}
	if out == nil {
		out = []wire.WireValue{}
	}
	return out, nil
}

// execWrite runs a non-returning write and returns (rowsAffected, lastInsertRowid), or a mapped
// SqlFailure. Mirrors better-sqlite3's `run` → {changes, lastInsertRowid}. db.Exec PREPAREs a fresh
// statement per call; the cached seam ([cachedSQLDB]) reuses a prepared *sql.Stmt instead.
func execWrite(db SQLDB, query string, args []any) (changes int64, lastInsert int64, err error) {
	if c, ok := db.(cachedSQLDB); ok {
		res, e := c.execCached(query, args)
		if e != nil {
			return 0, 0, e
		}
		changes, _ = res.RowsAffected()
		lastInsert, _ = res.LastInsertId()
		return changes, lastInsert, nil
	}
	res, e := db.Exec(query, args...)
	if e != nil {
		return 0, 0, mapSqliteError(e)
	}
	changes, _ = res.RowsAffected()
	lastInsert, _ = res.LastInsertId()
	return changes, lastInsert, nil
}

// cachedSQLDB is a [SQLDB] that ALSO offers prepared-statement-cached execution: queryCached /
// execCached reuse a cached *sql.Stmt for the SQL instead of re-preparing per call. The connection
// adapters that own a stmt cache (the non-tx *sql.DB path, the tx-owned *sql.Conn path) implement it;
// queryRows / execWrite prefer it and map driver errors themselves. Returned errors are ALREADY
// mapped (mapSqliteError) so the seam surfaces the SAME failure shape as the uncached path.
type cachedSQLDB interface {
	SQLDB
	queryCached(query string, args []any) (*sql.Rows, error)
	execCached(query string, args []any) (sql.Result, error)
}
