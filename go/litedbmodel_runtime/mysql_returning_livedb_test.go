// MySQL has no RETURNING: a write that yields the primary keys of its rows is given, by the module generated for it,
// the keys that say how (the TS `_WrittenKeys`: src/scp/makesql/mysql-returning.ts), and the executor of them on the
// connection the write runs on (livedb.go mysqlReturning) must return EXACTLY the primary keys of the rows the write wrote — the
// set PG / SQLite native RETURNING returns — and fail where it cannot know that set. Each write below runs through the
// WriteReturningSQL leaf, as a generated module calls it, with the keys the TS producer makes for it.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live go suites.
package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// openMysqlReturning opens the shipped MySQL driver on a table name unique to this run.
func openMysqlReturning(t *testing.T) (*sql.DB, string) {
	t.Helper()
	db := openMysqlReturningDSN(t, "")
	tbl := fmt.Sprintf("scp_myret_go_%d", os.Getpid())
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })
	return db, tbl
}

// openMysqlReturningDSN opens the shipped driver with extra DSN parameters (e.g. "?clientFoundRows=true").
func openMysqlReturningDSN(t *testing.T, params string) *sql.DB {
	t.Helper()
	db, err := OpenMysql(mysqlReturningDSN(t, params))
	if err != nil {
		t.Fatalf("mysql connect: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

// openPlainMysql opens MySQL as an application does with go-sql-driver itself, on the database of [openMysqlReturning].
func openPlainMysql(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("mysql", mysqlReturningDSN(t, ""))
	if err != nil {
		t.Fatalf("mysql open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

// mysqlReturningDSN is the DSN of the live MySQL, with extra parameters.
func mysqlReturningDSN(t *testing.T, params string) string {
	t.Helper()
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: MySQL:3307)")
	}
	return fmt.Sprintf("%s:%s@tcp(%s:%s)/%s%s",
		envOr("TEST_MYSQL_USER", "testuser"), envOr("TEST_MYSQL_PASSWORD", "testpass"),
		envOr("TEST_MYSQL_HOST", "127.0.0.1"), envOr("TEST_MYSQL_PORT", "3307"), envOr("TEST_MYSQL_DB", "testdb"), params)
}

// myretRead is a read of primary keys (the TS `_KeyRead`) as a generated module passes it.
func myretRead(sql, tail string, params ...wire.WireValue) wire.WireValue {
	return wire.WireRowOf([]wire.WireField{{Key: "params", Val: wire.WireListOf(params)}, {Key: "sql", Val: wire.WireStr(sql)}, {Key: "tail", Val: wire.WireStr(tail)}})
}

// myretPlan is what a write on MySQL yields the primary keys of its rows by (the TS `_WrittenKeys`). A read left
// out is NULL.
type myretPlan struct {
	idColumn       string
	before, after  wire.WireValue
	anchorSQL      string
	counted        bool
	skipsDuplicate bool
	duplicates     wire.WireValue
}

// row is the plan as a generated module passes it to the leaf.
func (p myretPlan) row() *wire.WireRow {
	r := wire.WireRowOfFields([]wire.WireField{
		{Key: "after", Val: p.after}, {Key: "anchorSql", Val: wire.WireStr(p.anchorSQL)}, {Key: "before", Val: p.before},
		{Key: "counted", Val: wire.WireBool(p.counted)}, {Key: "idColumn", Val: wire.WireStr(p.idColumn)}, {Key: "skipsDuplicate", Val: wire.WireBool(p.skipsDuplicate)}, {Key: "duplicates", Val: p.duplicates},
	})
	return &r
}

// myretParams is the params of a statement: a string, an int or nil (NULL) each.
func myretParams(values ...any) []wire.WireValue {
	out := make([]wire.WireValue, len(values))
	for i, v := range values {
		switch v := v.(type) {
		case string:
			out[i] = wire.WireStr(v)
		case int:
			out[i] = wire.WireInt(int64(v))
		}
	}
	return out
}

// myretIn runs the write through the WriteReturningSQL leaf inside tx, with keys and opts as a generated module passes
// them, and reads every row as column → string (NULL ⇒ "<nil>").
func myretIn(tx *sql.Tx, query string, params []wire.WireValue, keys, opts *wire.WireRow) ([]map[string]string, error) {
	return myretOn(testCtxDB(tx), query, params, keys, opts)
}

// myretOn is [myretIn] on the connections of exec.
func myretOn(exec *ExecutionContext, query string, params []wire.WireValue, keys, opts *wire.WireRow) ([]map[string]string, error) {
	rows, err := writeReturningSQL(BindLeafTransport(exec, "mysql"), query, params, keys, "", "", 0, 0, opts)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]string, len(rows))
	for i, r := range rows {
		out[i] = map[string]string{}
		for _, f := range r.Entries {
			out[i][f.Key] = myretCell(f.Val)
		}
	}
	return out, nil
}

func myretCell(v wire.WireValue) string {
	if n, ok := v.ReadInt(); ok {
		return strconv.FormatInt(n, 10)
	}
	if s, ok := v.ReadString(); ok {
		return s
	}
	if v.IsNull() {
		return "<nil>"
	}
	return fmt.Sprint(v)
}

// myretWrite is [myretIn] in a transaction of its own on db, committed when the write succeeds.
func myretWrite(db interface {
	BeginTx(context.Context, *sql.TxOptions) (*sql.Tx, error)
}, txOpts *sql.TxOptions, query string, params []wire.WireValue, keys *wire.WireRow) ([]map[string]string, error) {
	tx, err := db.BeginTx(context.Background(), txOpts)
	if err != nil {
		return nil, err
	}
	rows, err := myretIn(tx, query, params, keys, nil)
	if err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return rows, tx.Commit()
}

// #359 — an insert-or-ignore returns only the row it inserted, never the conflicting row.
// @verifies CRUD-4-1
func TestMysqlReturningInsertIgnoreLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)

	// AUTO_INCREMENT key: the insert id; a conflict is the duplicate key, and no row.
	myretTable(t, db, tbl, "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email))",
		"INSERT INTO "+tbl+" (email, name) VALUES ('a@x', 'victim')")
	ignoreAutoInc, ignoreAutoIncKeys := "INSERT INTO "+tbl+" (email, name) VALUES (?, ?)", myretPlan{idColumn: "id", skipsDuplicate: true}.row()
	got, err := myretWrite(db, nil, ignoreAutoInc, myretParams("a@x", "mine"), ignoreAutoIncKeys)
	myretExpect(t, "autoinc conflict", got, err, []map[string]string{})
	got, err = myretWrite(db, nil, ignoreAutoInc, myretParams("b@x", "mine"), ignoreAutoIncKeys)
	myretExpect(t, "autoinc insert", got, err, myretQuery(t, db, "SELECT id FROM "+tbl+" WHERE email = 'b@x'"))

	// Client-supplied key: the call gave it, so the answer is one row of no column, or none for a conflict on any
	// unique key — the conflict key taken, or the PK taken.
	clientDDL := "(code VARCHAR(16) PRIMARY KEY, owner VARCHAR(64))"
	victim := "INSERT INTO " + tbl + " (code, owner) VALUES ('X1', 'victim')"
	ignoreClient, ignoreKeys := "INSERT INTO "+tbl+" (code, owner) VALUES (?, ?)", myretPlan{skipsDuplicate: true}.row()
	written := []map[string]string{{}}
	myretTable(t, db, tbl, clientDDL, victim)
	got, err = myretWrite(db, nil, ignoreClient, myretParams("X2", "mine"), ignoreKeys)
	myretExpect(t, "client insert", got, err, written)
	got, err = myretWrite(db, nil, ignoreClient, myretParams("X1", "mine"), ignoreKeys)
	myretExpect(t, "client conflict", got, err, []map[string]string{})
	myretTable(t, db, tbl, "(id VARCHAR(36) PRIMARY KEY, email VARCHAR(64) NOT NULL, owner VARCHAR(64), UNIQUE KEY uq (email))",
		"INSERT INTO "+tbl+" (id, email, owner) VALUES ('u-1', 'a@x', 'victim')")
	ignoreUnique := "INSERT INTO " + tbl + " (email, id, owner) VALUES (?, ?, ?)"
	got, err = myretWrite(db, nil, ignoreUnique, myretParams("a@x", "u-2", "mine"), ignoreKeys)
	myretExpect(t, "conflict key taken", got, err, []map[string]string{})
	got, err = myretWrite(db, nil, ignoreUnique, myretParams("b@x", "u-1", "mine"), ignoreKeys)
	myretExpect(t, "PK taken", got, err, []map[string]string{})
	got, err = myretWrite(db, nil, ignoreUnique, myretParams("b@x", "u-3", "mine"), ignoreKeys)
	myretExpect(t, "unique insert", got, err, written)
	myretExpect(t, "the rows", myretQuery(t, db, "SELECT id, owner FROM "+tbl+" ORDER BY id"), nil,
		[]map[string]string{{"id": "u-1", "owner": "victim"}, {"id": "u-3", "owner": "mine"}})

	// READ COMMITTED: another session inserts the same key while ours is in flight — its row is never
	// returned. A BEFORE INSERT trigger parks OUR insert (owner 'mine') on a row another session holds, so
	// the other session's insert of the same key lands exactly between a lock and the write.
	myretInsertIgnoreRace(t, db, tbl, clientDDL, ignoreClient, ignoreKeys)
}

func myretTable(t *testing.T, db *sql.DB, tbl, ddl string, seed ...string) {
	t.Helper()
	for _, s := range append([]string{"DROP TABLE IF EXISTS " + tbl, "CREATE TABLE " + tbl + " " + ddl}, seed...) {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
}

// myretRows runs one query and reads every row as column → string (NULL ⇒ "<nil>").
func myretRows(t *testing.T, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, query string, args ...any) ([]map[string]string, error) {
	t.Helper()
	rows, err := q.QueryContext(context.Background(), query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, _ := rows.Columns()
	out := []map[string]string{}
	for rows.Next() {
		cells := make([]sql.NullString, len(cols))
		ptrs := make([]any, len(cols))
		for i := range cells {
			ptrs[i] = &cells[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := map[string]string{}
		for i, c := range cols {
			if cells[i].Valid {
				row[c] = cells[i].String
			} else {
				row[c] = "<nil>"
			}
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// myretQuery is [myretRows] of a query that must succeed: what the table holds.
func myretQuery(t *testing.T, db *sql.DB, query string) []map[string]string {
	t.Helper()
	rows, err := myretRows(t, db, query)
	if err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	return rows
}

func myretExpect(t *testing.T, label string, got []map[string]string, err error, want []map[string]string) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", label, err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s: rows = %v, want %v", label, got, want)
	}
}

// #358 — a composite key is matched on EVERY column, never the first alone.
// @verifies CRUD-4-1
func TestMysqlReturningCompositeKeyLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	ddl := "(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email, tenant_id))"
	victim := "INSERT INTO " + tbl + " (email, tenant_id, name) VALUES ('a@x', 2, 'victim')"
	mine := func() []map[string]string {
		return myretQuery(t, db, "SELECT id FROM "+tbl+" WHERE tenant_id = 1 ORDER BY id")
	}
	record := func(email string) wire.WireValue {
		return wire.WireRowOf([]wire.WireField{{Key: "email", Val: wire.WireStr(email)}, {Key: "name", Val: wire.WireStr("mine")}, {Key: "tenant_id", Val: wire.WireInt(1)}})
	}
	// The keys of the records of a JSON parameter, each as its column compares with it (mysql-returning.ts recordKeys).
	byRecords := func(records ...wire.WireValue) *wire.WireRow {
		return myretPlan{after: myretRead("SELECT id FROM "+tbl+" WHERE (email, tenant_id) IN (SELECT JSON_UNQUOTE(v.email), v.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', tenant_id DECIMAL(65,30) PATH '$.tenant_id')) AS v)",
			" ORDER BY id", wire.WireListOf(records))}.row()
	}
	odku := " ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name), tenant_id = VALUES(tenant_id)"

	myretTable(t, db, tbl, ddl, victim)
	got, err := myretWrite(db, nil, "INSERT INTO "+tbl+" (email, name, tenant_id) VALUES (?, ?, ?)"+odku, myretParams("a@x", "mine", 1),
		myretPlan{after: myretRead("SELECT id FROM "+tbl+" WHERE email = ? AND tenant_id = ?", " ORDER BY id", myretParams("a@x", 1)...)}.row())
	myretExpect(t, "upsert", got, err, mine())

	// A multi-row VALUES upsert: every row's key tuple, never the first row's alone.
	myretTable(t, db, tbl, ddl, victim)
	got, err = myretWrite(db, nil, "INSERT INTO "+tbl+" (email, name, tenant_id) VALUES (?, ?, ?), (?, ?, ?)"+odku, myretParams("a@x", "mine", 1, "b@x", "mine", 1), byRecords(record("a@x"), record("b@x")))
	myretExpect(t, "multi-row upsert", got, err, mine())

	myretTable(t, db, tbl, ddl, victim)
	records := wire.WireListOf([]wire.WireValue{record("a@x")})
	got, err = myretWrite(db, nil, "INSERT INTO "+tbl+" (email, name, tenant_id) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name', tenant_id BIGINT PATH '$.tenant_id')) jt"+odku,
		[]wire.WireValue{records}, byRecords(record("a@x")))
	myretExpect(t, "upsertMany", got, err, mine())

	// ON u.id = … AND u.tenant_id = …: the victim shares the FIRST key column (id) only.
	myretTable(t, db, tbl, "(tenant_id INT NOT NULL, id INT NOT NULL, name VARCHAR(64), PRIMARY KEY (tenant_id, id))",
		"INSERT INTO "+tbl+" (tenant_id, id, name) VALUES (2, 7, 'victim')")
	join := " AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', tenant_id DECIMAL(65,30) PATH '$.tenant_id')) AS v ON u.id = v.id AND u.tenant_id = v.tenant_id"
	got, err = myretWrite(db, nil, "UPDATE "+tbl+" AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', tenant_id DECIMAL(65,30) PATH '$.tenant_id', name JSON PATH '$.name')) AS v ON u.id = v.id AND u.tenant_id = v.tenant_id SET u.name = JSON_UNQUOTE(v.name)",
		[]wire.WireValue{wire.WireStr(`[{"id":7,"tenant_id":1,"name":"hijack"}]`)},
		myretPlan{before: myretRead("SELECT DISTINCT u.tenant_id, u.id FROM "+tbl+join, " ORDER BY u.tenant_id, u.id FOR UPDATE OF u", wire.WireStr(`[{"id":7,"tenant_id":1,"name":"hijack"}]`))}.row())
	myretExpect(t, "updateMany", got, err, []map[string]string{})
	myretExpect(t, "updateMany leaves the victim", myretQuery(t, db, "SELECT name FROM "+tbl), nil, []map[string]string{{"name": "victim"}})
}

// myretUntilRunning polls the server until a thread runs a statement starting with prefix, then lets
// it reach the lock it waits on.
func myretUntilRunning(t *testing.T, c *sql.Conn, prefix string) {
	t.Helper()
	for i := 0; i < 200; i++ {
		var n int
		if err := c.QueryRowContext(context.Background(), "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE ?", prefix+"%").Scan(&n); err != nil {
			t.Fatalf("processlist: %v", err)
		}
		if n > 0 {
			time.Sleep(300 * time.Millisecond)
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("no thread ever ran %q…", prefix)
}

// #360 — a bulk INSERT…RETURNING returns its own rows, not the ids another session took between them.
// @verifies CRUD-4-1
func TestMysqlReturningBulkAutoIncLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	ctx := context.Background()
	createMany := "INSERT INTO " + tbl + " (tenant_id, uk) SELECT jt.tenant_id, JSON_UNQUOTE(jt.uk) FROM JSON_TABLE(?, '$[*]' COLUMNS(tenant_id BIGINT PATH '$.tenant_id', uk JSON PATH '$.uk')) jt"
	createManyKeys := myretPlan{after: myretRead("SELECT id FROM "+tbl+" WHERE id >= ?", " ORDER BY id"), anchorSQL: "SELECT 1 FROM " + tbl + " LIMIT 1", counted: true}.row()
	payload := myretParams(`[{"tenant_id":1,"uk":"k1"},{"tenant_id":1,"uk":"k2"},{"tenant_id":1,"uk":"k3"},{"tenant_id":1,"uk":"k4"}]`)
	mine := func() []map[string]string {
		return myretQuery(t, db, "SELECT id FROM "+tbl+" WHERE uk IN ('k1', 'k2', 'k3', 'k4') ORDER BY id")
	}

	// A bounded two-connection schedule: the other session holds a gap lock the bulk insert must wait
	// on, inserts its own row (taking the next id) while the bulk insert is blocked mid-way, and commits.
	myretTable(t, db, tbl, "(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL, UNIQUE KEY uq (uk))",
		"INSERT INTO "+tbl+" (uk, tenant_id) VALUES ('seed', 0)")
	other, err := openMysqlReturningDSN(t, "").Conn(ctx)
	if err != nil {
		t.Fatalf("other conn: %v", err)
	}
	defer other.Close()
	for _, s := range []string{"BEGIN", "SELECT id FROM " + tbl + " WHERE uk = 'k3' FOR UPDATE"} {
		if _, err := other.ExecContext(ctx, s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	type result struct {
		rows []map[string]string
		err  error
	}
	done := make(chan result, 1)
	go func() {
		rows, err := myretWrite(db, nil, createMany, payload, createManyKeys)
		done <- result{rows, err}
	}()
	myretUntilRunning(t, other, "INSERT INTO "+tbl+" ")
	for _, s := range []string{"INSERT INTO " + tbl + " (uk, tenant_id) VALUES ('zz', 2)", "COMMIT"} {
		if _, err := other.ExecContext(ctx, s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	r := <-done
	myretExpect(t, "interleaved createMany", r.rows, r.err, mine())
	order, err := myretRows(t, db, "SELECT uk FROM "+tbl+" ORDER BY id")
	myretExpect(t, "id order (the foreign row landed between the bulk insert's ids)", order, err,
		[]map[string]string{{"uk": "seed"}, {"uk": "k1"}, {"uk": "zz"}, {"uk": "k2"}, {"uk": "k3"}, {"uk": "k4"}})

	// A non-concurrent createMany keeps returning exactly its rows.
	myretTable(t, db, tbl, "(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL)")
	got, err := myretWrite(db, nil, createMany, payload, createManyKeys)
	myretExpect(t, "plain createMany", got, err, mine())
}

// #361 — an UPDATE…RETURNING returns the rows it updated, keyed before the write.
// @verifies CRUD-4-1
func TestMysqlReturningUpdateByKeyLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	myretTable(t, db, tbl, "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)",
		"INSERT INTO "+tbl+" (id, state) VALUES (1, 'open'), (2, 'open'), (3, 'done')")
	// A state transition: the SET changes the WHERE column, so the WHERE no longer matches afterwards.
	got, err := myretWrite(db, nil, "UPDATE "+tbl+" SET state = ? WHERE state = ?", myretParams("claimed", "open"),
		myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE state = ?", " ORDER BY id FOR UPDATE", myretParams("open")...)}.row())
	myretExpect(t, "state transition", got, err, []map[string]string{{"id": "1"}, {"id": "2"}})
	myretExpect(t, "the rows", myretQuery(t, db, "SELECT id, state FROM "+tbl+" ORDER BY id"), nil,
		[]map[string]string{{"id": "1", "state": "claimed"}, {"id": "2", "state": "claimed"}, {"id": "3", "state": "done"}})

	// The WHERE of a write with parts is its last part: the read before it is its `sql`, that part, then its `tail`, and
	// an item the write leaves out is left out of the read too.
	where := wire.WireListOf([]wire.WireValue{wire.WireRowOf([]wire.WireField{
		{Key: "lead", Val: wire.WireStr(" WHERE ")}, {Key: "join", Val: wire.WireStr(" AND ")},
		{Key: "items", Val: wire.WireListOf([]wire.WireValue{
			wire.WireRowOf([]wire.WireField{{Key: "skipped", Val: wire.WireBool(true)}, {Key: "sql", Val: wire.WireStr("id = ?")}, {Key: "params", Val: wire.WireListOf(myretParams(3))}}),
			wire.WireRowOf([]wire.WireField{{Key: "skipped", Val: wire.WireBool(false)}, {Key: "sql", Val: wire.WireStr("state = ?")}, {Key: "params", Val: wire.WireListOf(myretParams("claimed"))}}),
		})},
		{Key: "tail", Val: wire.WireStr("")}, {Key: "tailParams", Val: wire.WireListOf(nil)}, {Key: "needed", Val: wire.WireBool(false)},
	})})
	opts := wire.WireRowOfFields([]wire.WireField{{Key: "db", Val: wire.WireNull()}, {Key: "parts", Val: where}, {Key: "guard", Val: wire.WireNull()}, {Key: "cast", Val: wire.WireNull()}})
	tx, err := db.BeginTx(context.Background(), nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	got, err = myretIn(tx, "UPDATE "+tbl+" SET state = ?", myretParams("reopened"), myretPlan{before: myretRead("SELECT id FROM "+tbl, " ORDER BY id FOR UPDATE")}.row(), &opts)
	myretExpect(t, "a write with parts", got, err, []map[string]string{{"id": "1"}, {"id": "2"}})
}

// An UPDATE that writes the values a row already has still returns the row it matched: the rows are read before the
// write, whether the connection counts the rows an UPDATE matched or those it changed.
// @verifies CRUD-4-1, CRUD-3, CRUD-3-01
func TestMysqlReturningUpdateToTheSameValuesLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	myretTable(t, db, tbl, "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)", "INSERT INTO "+tbl+" (id, state) VALUES (1, 'open'), (2, 'done')")
	got, err := myretWrite(db, nil, "UPDATE "+tbl+" SET state = ? WHERE id = ?", myretParams("done", 2),
		myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE id = ?", " ORDER BY id FOR UPDATE", myretParams(2)...)}.row())
	myretExpect(t, "update to the same values", got, err, []map[string]string{{"id": "2"}})
}

// A write reads its keys only where the call does not know them: a create of one record not at all (its insert id),
// a createMany once after its anchor, an update once before it.
// @verifies CRUD-4-1, CRUD-3, CRUD-3-01
func TestMysqlReturningKeyOnlyLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	myretTable(t, db, tbl, "(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL) AUTO_INCREMENT = 9007199254740993")
	tx, err := db.BeginTx(context.Background(), nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	selects := func() int {
		got, err := myretRows(t, tx, "SHOW SESSION STATUS LIKE 'Com_select'")
		if err != nil {
			t.Fatalf("status: %v", err)
		}
		n, _ := strconv.Atoi(got[0]["Value"])
		return n
	}
	id := func(ids ...string) []map[string]string {
		out := []map[string]string{}
		for _, i := range ids {
			out = append(out, map[string]string{"id": i})
		}
		return out
	}
	insertID := myretPlan{idColumn: "id"}.row()
	byName := func(name string) *wire.WireRow {
		return myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE name = ?", " ORDER BY id FOR UPDATE", myretParams(name)...)}.row()
	}
	for _, c := range []struct {
		what, sql string
		params    []wire.WireValue
		keys      *wire.WireRow
		want      []map[string]string
		selects   int
	}{
		{"create", "INSERT INTO " + tbl + " (name) VALUES (?)", myretParams("a"), insertID, id("9007199254740993"), 0},
		{"createMany", "INSERT INTO " + tbl + " (name) VALUES (?), (?)", myretParams("a", "b"),
			myretPlan{after: myretRead("SELECT id FROM "+tbl+" WHERE id >= ?", " ORDER BY id"), anchorSQL: "SELECT 1 FROM " + tbl + " LIMIT 1", counted: true}.row(),
			id("9007199254740994", "9007199254740995"), 2},
		{"create with its own id", "INSERT INTO " + tbl + " (id, name) VALUES (?, ?)", myretParams(7, "c"), insertID, id("7"), 0},
		{"update", "UPDATE " + tbl + " SET name = ? WHERE name = ?", myretParams("z", "a"), byName("a"), id("9007199254740993", "9007199254740994"), 1},
		{"update of no row", "UPDATE " + tbl + " SET name = ? WHERE name = ?", myretParams("z", "none"), byName("none"), id(), 1},
	} {
		before := selects()
		got, err := myretIn(tx, c.sql, c.params, c.keys, nil)
		myretExpect(t, c.what, got, err, c.want)
		if n := selects() - before; n != c.selects {
			t.Errorf("%s: %d SELECTs, want %d", c.what, n, c.selects)
		}
	}
}

// A create of one record returns the id the row was stored with, whether the call gives the AUTO_INCREMENT column a
// value, NULL, 0, or leaves it out.
// @verifies CRUD-4-1
func TestMysqlCreateReturnsTheInsertIdLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	myretTable(t, db, tbl, "(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL) AUTO_INCREMENT = 9007199254740993")
	insertID := myretPlan{idColumn: "id"}.row()
	withID := "INSERT INTO " + tbl + " (id, name) VALUES (?, ?)"
	for _, c := range []struct {
		what, sql string
		params    []wire.WireValue
	}{
		{"a value", withID, myretParams(7, "value")},
		{"NULL", withID, myretParams(nil, "null")},
		{"0", withID, myretParams(0, "zero")},
		{"left out", "INSERT INTO " + tbl + " (name) VALUES (?)", myretParams("none")},
	} {
		got, err := myretWrite(db, nil, c.sql, c.params, insertID)
		name, _ := c.params[len(c.params)-1].ReadString()
		myretExpect(t, c.what, got, err, myretQuery(t, db, "SELECT id FROM "+tbl+" WHERE name = '"+name+"'"))
	}
	myretExpect(t, "the ids", myretQuery(t, db, "SELECT id FROM "+tbl+" ORDER BY id"), nil,
		[]map[string]string{{"id": "7"}, {"id": "9007199254740993"}, {"id": "9007199254740994"}, {"id": "9007199254740995"}})
}

// #362 — a DELETE…RETURNING returns only the rows it deleted.
// @verifies CRUD-4-1, CRUD-3, CRUD-3-01
func TestMysqlReturningDeleteLockedLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	ctx := context.Background()
	ddl := "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)"
	del := "DELETE FROM " + tbl + " WHERE id = ?"
	delKeys := func(id int) *wire.WireRow {
		return myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE id = ?", " ORDER BY id FOR UPDATE", myretParams(id)...), counted: true}.row()
	}
	none := []map[string]string{}

	// Another session deletes the row after OUR snapshot: a plain pre-image still sees it.
	myretTable(t, db, tbl, ddl, "INSERT INTO "+tbl+" (id, state) VALUES (8, 'open')")
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	var seen int
	if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+tbl).Scan(&seen); err != nil || seen != 1 {
		t.Fatalf("snapshot: %d, %v", seen, err)
	}
	if _, err := openMysqlReturningDSN(t, "").Exec("DELETE FROM " + tbl + " WHERE id = 8"); err != nil {
		t.Fatalf("other delete: %v", err)
	}
	got, err := myretIn(tx, del, myretParams(8), delKeys(8), nil)
	myretExpect(t, "deleted after our snapshot", got, err, none)
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit: %v", err)
	}

	// Another session deletes the row first and holds it; we wait on its lock, then it commits.
	myretTable(t, db, tbl, ddl, "INSERT INTO "+tbl+" (id, state) VALUES (1, 'open')")
	other, err := openMysqlReturningDSN(t, "").Conn(ctx)
	if err != nil {
		t.Fatalf("other conn: %v", err)
	}
	defer other.Close()
	for _, s := range []string{"BEGIN", "DELETE FROM " + tbl + " WHERE id = 1"} {
		if _, err := other.ExecContext(ctx, s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	type result struct {
		rows []map[string]string
		err  error
	}
	done := make(chan result, 1)
	go func() {
		rows, err := myretWrite(db, nil, del, myretParams(1), delKeys(1))
		done <- result{rows, err}
	}()
	// Ours is blocked on row 1: at the locking read before the DELETE.
	for i := 0; ; i++ {
		var n int
		if err := other.QueryRowContext(ctx, "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE ? OR INFO LIKE ?", "SELECT id FROM "+tbl+" %", "DELETE FROM "+tbl+" %").Scan(&n); err != nil {
			t.Fatalf("processlist: %v", err)
		}
		if n > 0 {
			time.Sleep(300 * time.Millisecond)
			break
		}
		if i > 200 {
			t.Fatalf("our DELETE never ran")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := other.ExecContext(ctx, "COMMIT"); err != nil {
		t.Fatalf("other commit: %v", err)
	}
	r := <-done
	myretExpect(t, "deleted first by another session", r.rows, r.err, none)

	// A row it did delete is returned.
	myretTable(t, db, tbl, ddl, "INSERT INTO "+tbl+" (id, state) VALUES (5, 'open')")
	got, err = myretWrite(db, nil, del, myretParams(5), delKeys(5))
	myretExpect(t, "own delete", got, err, []map[string]string{{"id": "5"}})
	myretExpect(t, "the rows after it", myretQuery(t, db, "SELECT id FROM "+tbl), nil, none)
}

// #379 — a batch RETURNING compares its keys the way the write did: the read of its keys has the write's own JSON_TABLE
// declaration (k BIGINT PATH). Read as the JSON_UNQUOTE string, a BIGINT key compares as DOUBLE, and past 2^53 every
// neighbouring key in the same double matches. Each key column is UNINDEXED, so the read scans (an index lookup would
// compare exactly and hide it).
// @verifies CRUD-4-1
func TestMysqlReturningBigintKeyLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	// Our two keys 2^60+1 / 2^60+14, among 38 other-tenant rows whose keys round to the same doubles.
	seed := func(ddl string, ours bool) {
		stmts := []string{}
		for i := 1; i <= 40; i++ {
			mine := i == 1 || i == 14
			if mine && !ours {
				continue
			}
			tenant := 2
			if mine {
				tenant = 1
			}
			stmts = append(stmts, fmt.Sprintf("INSERT INTO %s (k, tenant_id, name) VALUES (1152921504606846976 + %d, %d, 'theirs')", tbl, i, tenant))
		}
		myretTable(t, db, tbl, ddl, stmts...)
	}
	payload := `[{"k":1152921504606846977,"name":"mine","tenant_id":1},{"k":1152921504606846990,"name":"mine","tenant_id":1}]` // reassigned for the UUID cases
	count := func(what, sql string, keys myretPlan) {
		t.Helper()
		got, err := myretWrite(db, nil, sql, myretParams(payload), keys.row())
		if err != nil {
			t.Errorf("%s: %v", what, err)
		} else if len(got) != 2 {
			t.Errorf("%s: returned %d rows, want the 2 it wrote", what, len(got))
		}
	}
	// An updateMany: its rows locked before it, through the JSON_TABLE and the ON of the write (`k` read as `column`).
	updateMany := func(what, column, on string) {
		t.Helper()
		count(what, "UPDATE "+tbl+" AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS("+column+", name JSON PATH '$.name')) AS v ON "+on+" SET u.name = JSON_UNQUOTE(v.name)",
			myretPlan{before: myretRead("SELECT DISTINCT u.id FROM "+tbl+" AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS("+column+")) AS v ON "+on, " ORDER BY u.id FOR UPDATE OF u", myretParams(payload)...)})
	}
	// An upsertMany by `k`, not the primary key: its rows read after it, `k` read as `column` and compared as `read`.
	upsertMany := func(what, column, read, write string) {
		t.Helper()
		count(what, "INSERT INTO "+tbl+" (k, name, tenant_id) SELECT "+write+", JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '$[*]' COLUMNS("+strings.ReplaceAll(column, "v.", "jt.")+", name JSON PATH '$.name', tenant_id BIGINT PATH '$.tenant_id')) jt ON DUPLICATE KEY UPDATE k = VALUES(k), name = VALUES(name), tenant_id = VALUES(tenant_id)",
			myretPlan{after: myretRead("SELECT id FROM "+tbl+" WHERE (k) IN (SELECT "+read+" FROM JSON_TABLE(?, '$[*]' COLUMNS("+column+")) AS v)", " ORDER BY id", myretParams(payload)...)})
	}
	ddl := "(id INT AUTO_INCREMENT PRIMARY KEY, k BIGINT NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))"

	seed(ddl, true)
	updateMany("updateMany", "k BIGINT PATH '$.k'", "u.k = v.k")
	// #384: the write reads each key by its OWN rule — the JSON value (no declared type), a declared
	// numeric type, or unquoted text — and the read of its keys reads it the same way.
	seed(ddl, true)
	updateMany("updateMany, no declared type", "k JSON PATH '$.k'", "u.k = v.k")
	seed(ddl, true)
	updateMany("updateMany, declared BIGINT", "k DECIMAL(65,30) PATH '$.k'", "u.k = v.k")
	seed(ddl, false)
	upsertMany("upsertMany", "k DECIMAL(65,30) PATH '$.k'", "v.k", "jt.k")

	// A string (UUID) key the write reads as unquoted text.
	uuid := func(i int) string { return fmt.Sprintf("0b0d8a52-7a7e-4c43-9a8e-%012d", i) }
	seedText := func(ddl string, ours bool) {
		stmts := []string{}
		for i := 1; i <= 40; i++ {
			mine := i == 1 || i == 14
			if mine && !ours {
				continue
			}
			tenant := 2
			if mine {
				tenant = 1
			}
			stmts = append(stmts, fmt.Sprintf("INSERT INTO %s (k, tenant_id, name) VALUES ('%s', %d, 'theirs')", tbl, uuid(i), tenant))
		}
		myretTable(t, db, tbl, ddl, stmts...)
	}
	payload = fmt.Sprintf(`[{"k":%q,"name":"mine","tenant_id":1},{"k":%q,"name":"mine","tenant_id":1}]`, uuid(1), uuid(14))
	textDDL := "(id INT AUTO_INCREMENT PRIMARY KEY, k VARCHAR(36) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))"
	seedText(textDDL, true)
	updateMany("updateMany, UUID key", "k JSON PATH '$.k'", "u.k = JSON_UNQUOTE(v.k)")
	seedText(textDDL, false)
	upsertMany("upsertMany, UUID key", "k JSON PATH '$.k'", "JSON_UNQUOTE(v.k)", "JSON_UNQUOTE(jt.k)")
}

// myretInsertIgnoreRace runs the insert-or-ignore `ignore` (code, owner) for key K1 under READ COMMITTED
// while another session inserts K1 — parked by a trigger until that other row is committed — and checks
// that the other session's row is never returned as ours.
func myretInsertIgnoreRace(t *testing.T, db *sql.DB, tbl, ddl, ignore string, keys *wire.WireRow) {
	t.Helper()
	ctx := context.Background()
	gate := tbl + "_gate"
	myretTable(t, db, tbl, ddl)
	myretTable(t, db, gate, "(id INT PRIMARY KEY)", "INSERT INTO "+gate+" (id) VALUES (1)")
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + gate) })
	if _, err := db.Exec("CREATE TRIGGER " + tbl + "_park BEFORE INSERT ON " + tbl + " FOR EACH ROW BEGIN " +
		"IF NEW.owner = 'mine' THEN SELECT id INTO @scp_park FROM " + gate + " WHERE id = 1 FOR UPDATE; END IF; END"); err != nil {
		t.Fatalf("trigger: %v", err)
	}
	holder, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("holder: %v", err)
	}
	defer holder.Close()
	for _, q := range []string{"BEGIN", "SELECT id FROM " + gate + " WHERE id = 1 FOR UPDATE"} {
		if _, err := holder.ExecContext(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	type result struct {
		rows []map[string]string
		err  error
	}
	done := make(chan result, 1)
	go func() {
		rows, err := myretWrite(db, &sql.TxOptions{Isolation: sql.LevelReadCommitted}, ignore, myretParams("K1", "mine"), keys)
		done <- result{rows, err}
	}()
	myretUntilRunning(t, holder, "SELECT id INTO @scp_park ") // ours: parked in its trigger, before its row
	if _, err := db.Exec("INSERT INTO " + tbl + " (code, owner) VALUES ('K1', 'victim')"); err != nil {
		t.Fatalf("other session's insert: %v", err)
	}
	if _, err := holder.ExecContext(ctx, "COMMIT"); err != nil {
		t.Fatalf("COMMIT: %v", err)
	}
	r := <-done
	myretExpect(t, "READ COMMITTED race", r.rows, r.err, []map[string]string{})
	myretExpect(t, "the rows after the race", myretQuery(t, db, "SELECT code, owner FROM "+tbl), nil, []map[string]string{{"code": "K1", "owner": "victim"}})
}

// The WriteReturningSQL leaf runs the keys it is given, inside the transaction of the write; without keys it sends
// the statement as it is written, and MySQL refuses a RETURNING.
// @verifies CRUD-4-1
func TestMysqlWriteReturningSQLReadsBackByItsKeyLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	ctx := BindLeafTransport(ContextForDBCtx(context.Background(), db), "mysql")
	write := func(sql string, params []wire.WireValue, keys *wire.WireRow) ([]wire.WireValue, error) {
		var rows []wire.WireValue
		err := WithAmbientTransaction(ctx, func(txCtx context.Context) (err error) {
			rows, err = writeReturningSQL(txCtx, sql, params, keys, "Key.create", "", 0, 0, nil)
			return err
		})
		return rows, err
	}
	myretTable(t, db, tbl, "(id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20) NOT NULL)")
	rows, err := write("INSERT INTO "+tbl+" (name) VALUES (?), (?)", myretParams("a", "b"),
		myretPlan{after: myretRead("SELECT id FROM "+tbl+" WHERE id >= ?", " ORDER BY id"), anchorSQL: "SELECT 1 FROM " + tbl + " LIMIT 1", counted: true}.row())
	if err != nil || len(rows) != 2 || rows[0].Get("id").AsInt() != 1 || rows[1].Get("id").AsInt() != 2 {
		t.Fatalf("auto-increment keys: %v (%v)", rows, err)
	}
	keys := myretPlan{skipsDuplicate: true}.row()
	if rows, err = write("INSERT INTO "+tbl+" (id, name) VALUES (?, ?)", myretParams(9, "c"), keys); err != nil || len(rows) != 1 || len(rows[0].Entries) != 0 {
		t.Fatalf("a given key: %v (%v), want one row of no column", rows, err)
	}
	if rows, err = write("INSERT INTO "+tbl+" (id, name) VALUES (?, ?)", myretParams(9, "d"), keys); err != nil || len(rows) != 0 {
		t.Fatalf("a duplicate key: %v (%v), want none", rows, err)
	}
	if _, err := write("INSERT INTO "+tbl+" (name) VALUES (?) RETURNING id", myretParams("e"), nil); err == nil || !strings.Contains(err.Error(), "1064") {
		t.Fatalf("a RETURNING with no keys is sent as written, and MySQL refuses it: %v", err)
	}
	myretExpect(t, "the rows", myretQuery(t, db, "SELECT id, name FROM "+tbl+" ORDER BY id"), nil,
		[]map[string]string{{"id": "1", "name": "a"}, {"id": "2", "name": "b"}, {"id": "9", "name": "c"}})
}

// The application's own DELETE … RETURNING returns the rows it deleted, with the columns it names; an INSERT … RETURNING
// is sent as it is written, and MySQL refuses it.
// @verifies CRUD-4-1, RAW-2-1
func TestMysqlRawDeleteReturningLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	myretTable(t, db, tbl, "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)", "INSERT INTO "+tbl+" (id, state) VALUES (1, 'open'), (2, 'done'), (3, 'open')")
	ctx := testCtxDB(db)
	res, err := RawExecute(ctx, "DELETE FROM "+tbl+" WHERE state = ? RETURNING id, state", []any{"open"}, RawExecuteOptions{})
	if err != nil {
		t.Fatalf("DELETE … RETURNING: %v", err)
	}
	if got := fmt.Sprint(res.Rows); got != "[map[id:1 state:open] map[id:3 state:open]]" || res.RowCount != 2 {
		t.Fatalf("DELETE … RETURNING = %s (%d), want the two rows it deleted", got, res.RowCount)
	}
	myretExpect(t, "the rows after it", myretQuery(t, db, "SELECT id FROM "+tbl), nil, []map[string]string{{"id": "2"}})
	if _, err := RawExecute(ctx, "INSERT INTO "+tbl+" (id, state) VALUES (?, ?) RETURNING id", []any{4, "open"}, RawExecuteOptions{}); err == nil || !strings.Contains(err.Error(), "1064") {
		t.Fatalf("INSERT … RETURNING is sent as written, and MySQL refuses it: %v", err)
	}
}

// The rows of a DELETE … RETURNING of the application are read whole before it is run: more of them than the driver reads at once
// keep their texts.
//
// @verifies CRUD-4
func TestMysqlDeleteReturningOfManyRowsKeepsTheirTextsLive(t *testing.T) {
	db := openMysqlReturningDSN(t, "")
	tbl := fmt.Sprintf("scp_delete_many_go_%d", os.Getpid())
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + tbl) })
	for _, ddl := range []string{"DROP TABLE IF EXISTS " + tbl, "CREATE TABLE " + tbl + " (id INT PRIMARY KEY, name VARCHAR(60))"} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	name := func(i int) string { return fmt.Sprintf("name-%04d-%s", i, strings.Repeat(string(rune('a'+i%26)), 40)) }
	for _, n := range []int{200, 2000} {
		values := make([]string, n)
		for i := range values {
			values[i] = fmt.Sprintf("(%d, '%s')", i, name(i))
		}
		if _, err := db.Exec("INSERT INTO " + tbl + " VALUES " + strings.Join(values, ", ")); err != nil {
			t.Fatal(err)
		}
		rows, err := db.Query("DELETE FROM "+tbl+" WHERE id >= ? RETURNING id, name", 0)
		if err != nil {
			t.Fatal(err)
		}
		read := 0
		for rows.Next() {
			var id int
			var got string
			if err := rows.Scan(&id, &got); err != nil {
				t.Fatal(err)
			}
			if got != name(id) {
				t.Fatalf("%d rows: the name of %d = %q, want %q", n, id, got, name(id))
			}
			read++
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil || read != n {
			t.Fatalf("%d rows: read %d (%v)", n, read, err)
		}
	}
}

// The application's own DELETE … RETURNING outside a transaction runs its read and its write in one: another session
// that writes a row the DELETE names, between them, waits for it, so the rows it returns are the rows it deleted. A
// BEFORE DELETE trigger parks OUR DELETE (after its read) on a row another session holds, and another session inserts a
// row the WHERE names meanwhile.
// @verifies CRUD-4-1
func TestMysqlRawDeleteReturningOutsideATransactionLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	ctx := context.Background()
	gate := tbl + "_gate"
	myretTable(t, db, tbl, "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)", "INSERT INTO "+tbl+" (id, state) VALUES (1, 'open'), (2, 'open'), (5, 'done')")
	myretTable(t, db, gate, "(id INT PRIMARY KEY)", "INSERT INTO "+gate+" (id) VALUES (1)")
	t.Cleanup(func() { _, _ = db.Exec("DROP TABLE IF EXISTS " + gate) })
	if _, err := db.Exec("CREATE TRIGGER " + tbl + "_park BEFORE DELETE ON " + tbl + " FOR EACH ROW BEGIN " +
		"SELECT id INTO @scp_park FROM " + gate + " WHERE id = 1 FOR UPDATE; END"); err != nil {
		t.Fatalf("trigger: %v", err)
	}
	holder, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("holder: %v", err)
	}
	defer holder.Close()
	for _, q := range []string{"BEGIN", "SELECT id FROM " + gate + " WHERE id = 1 FOR UPDATE"} {
		if _, err := holder.ExecContext(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	type result struct {
		rows string
		err  error
	}
	deleted := make(chan result, 1)
	go func() {
		res, err := RawExecute(testCtxDB(db), "DELETE FROM "+tbl+" WHERE state = ? RETURNING id, state", []any{"open"}, RawExecuteOptions{})
		deleted <- result{fmt.Sprint(res.Rows), err}
	}()
	myretUntilRunning(t, holder, "SELECT id INTO @scp_park ") // ours: read, and parked before its first row is deleted
	other := openMysqlReturningDSN(t, "")
	inserted := make(chan error, 1)
	go func() {
		_, err := other.Exec("INSERT INTO " + tbl + " (id, state) VALUES (3, 'open')")
		inserted <- err
	}()
	myretUntilRunning(t, holder, "INSERT INTO "+tbl+" ") // theirs: waits on the rows ours read
	if _, err := holder.ExecContext(ctx, "COMMIT"); err != nil {
		t.Fatalf("COMMIT: %v", err)
	}
	r := <-deleted
	if r.err != nil || r.rows != "[map[id:1 state:open] map[id:2 state:open]]" {
		t.Fatalf("DELETE … RETURNING = %s (%v), want the two rows it read", r.rows, r.err)
	}
	if err := <-inserted; err != nil {
		t.Fatalf("other session's insert: %v", err)
	}
	myretExpect(t, "the rows after it", myretQuery(t, db, "SELECT id FROM "+tbl+" ORDER BY id"), nil, []map[string]string{{"id": "3"}, {"id": "5"}})
}

// The keys of a write reach the MySQL connection on the routed pool too (a pinned *sql.Conn): a create returns its
// insert id, and an update — as a generated model method calls the leaf — the keys it read before it.
// @verifies CRUD-4-1
func TestMysqlWriteReturningSQLOnRoutedPoolLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	reg, err := registryFromDefault(singlePoolPair(NewSQLDBPool(db, 0))).Build()
	if err != nil {
		t.Fatal(err)
	}
	ctx := BindLeafTransport(testCtxRouting(RoutingConfig{registry: reg}, nil), "mysql")
	write := func(sql string, params []wire.WireValue, keys *wire.WireRow, call string) ([]wire.WireValue, error) {
		var rows []wire.WireValue
		err := WithAmbientTransaction(ctx, func(txCtx context.Context) (err error) {
			rows, err = writeReturningSQL(txCtx, sql, params, keys, call, "", 0, 0, nil)
			return err
		})
		return rows, err
	}
	myretTable(t, db, tbl, "(id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20) NOT NULL)", "INSERT INTO "+tbl+" (name) VALUES ('a')")
	rows, err := write("INSERT INTO "+tbl+" (name) VALUES (?)", myretParams("b"), myretPlan{idColumn: "id"}.row(), "Key.create")
	if err != nil || len(rows) != 1 || rows[0].Get("id").AsInt() != 2 {
		t.Fatalf("create: %v (%v)", rows, err)
	}
	rows, err = write("UPDATE "+tbl+" SET name = ? WHERE name = ?", myretParams("z", "b"),
		myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE name = ?", " ORDER BY id FOR UPDATE", myretParams("b")...)}.row(), "Key.update")
	if err != nil || len(rows) != 1 || rows[0].Get("id").AsInt() != 2 {
		t.Fatalf("update: %v (%v)", rows, err)
	}
	myretExpect(t, "the rows", myretQuery(t, db, "SELECT id, name FROM "+tbl+" ORDER BY id"), nil, []map[string]string{{"id": "1", "name": "a"}, {"id": "2", "name": "z"}})
}

// A connection the application opens with go-sql-driver itself runs a write with the keys of its rows too: on a *sql.Tx
// it gives, and on the *sql.Conn a transaction checks out of a *sql.DB it gives, an update returns the keys it read
// before it, and a create its insert id.
// @verifies CRUD-4-1
func TestMysqlReturningOnAPlainConnectionLive(t *testing.T) {
	_, tbl := openMysqlReturning(t)
	db := openPlainMysql(t)
	myretTable(t, db, tbl, "(id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20) NOT NULL)", "INSERT INTO "+tbl+" (name) VALUES ('a'), ('b')")
	update := func(from string) *wire.WireRow {
		return myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE name = ?", " ORDER BY id FOR UPDATE", myretParams(from)...)}.row()
	}
	got, err := myretWrite(db, nil, "UPDATE "+tbl+" SET name = ? WHERE name = ?", myretParams("x", "a"), update("a"))
	myretExpect(t, "update on the *sql.Tx", got, err, []map[string]string{{"id": "1"}})

	ctx := testCtxDB(db)
	in := func(sql string, params []wire.WireValue, keys *wire.WireRow) ([]map[string]string, error) {
		return Transaction(ctx, "mysql", DefaultTransactionOptions(), func(tx *ExecutionContext) ([]map[string]string, error) {
			return myretOn(tx, sql, params, keys, nil)
		})
	}
	got, err = in("UPDATE "+tbl+" SET name = ? WHERE name = ?", myretParams("y", "b"), update("b"))
	myretExpect(t, "update on the transaction's *sql.Conn", got, err, []map[string]string{{"id": "2"}})
	got, err = in("INSERT INTO "+tbl+" (name) VALUES (?)", myretParams("c"), myretPlan{idColumn: "id"}.row())
	myretExpect(t, "create on the transaction's *sql.Conn", got, err, []map[string]string{{"id": "3"}})
	myretExpect(t, "the rows", myretQuery(t, db, "SELECT id, name FROM "+tbl+" ORDER BY id"), nil,
		[]map[string]string{{"id": "1", "name": "x"}, {"id": "2", "name": "y"}, {"id": "3", "name": "c"}})
}

// On a *sql.DB the application gives, outside a transaction, a write with the keys of its rows fails before it is sent:
// each statement there may run on another connection. Nothing is written.
// @verifies CRUD-4-1
func TestMysqlReturningOnAPlainPoolOutsideATransactionLive(t *testing.T) {
	_, tbl := openMysqlReturning(t)
	db := openPlainMysql(t)
	myretTable(t, db, tbl, "(id INT PRIMARY KEY, name VARCHAR(20) NOT NULL)", "INSERT INTO "+tbl+" (id, name) VALUES (1, 'a')")
	keys := myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE id = ?", " ORDER BY id FOR UPDATE", myretParams(1)...)}.row()
	if _, err := writeReturningSQL(BindLeafTransport(testCtxDB(db), "mysql"), "UPDATE "+tbl+" SET name = ? WHERE id = ?", myretParams("x", 1), keys, "", "", 0, 0, nil); err == nil {
		t.Fatal("a write with the keys of its rows on a *sql.DB outside a transaction succeeded")
	}
	myretExpect(t, "the rows", myretQuery(t, db, "SELECT id, name FROM "+tbl), nil, []map[string]string{{"id": "1", "name": "a"}})
}

// On a connection the application opens, a write that must write as many rows as were read fails when it does not, and
// its transaction writes nothing.
// @verifies CRUD-4-1, FR-009-06
func TestReturningCountedOnAPlainConnectionLive_mysql(t *testing.T) {
	_, tbl := openMysqlReturning(t)
	db := openPlainMysql(t)
	myretTable(t, db, tbl, "(id INT PRIMARY KEY, name VARCHAR(20) NOT NULL)", "INSERT INTO "+tbl+" (id, name) VALUES (1, 'a'), (2, 'a')")
	keys := myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE name = ?", " ORDER BY id FOR UPDATE", myretParams("a")...), counted: true}.row()
	_, err := myretWrite(db, nil, "UPDATE "+tbl+" SET name = ? WHERE id = ?", myretParams("x", 1), keys)
	if err == nil || !strings.Contains(err.Error(), "wrote 1 row(s), and 2 key(s) were read") {
		t.Fatalf("a write of fewer rows than were read: %v", err)
	}
	myretExpect(t, "the rows", myretQuery(t, db, "SELECT id, name FROM "+tbl+" ORDER BY id"), nil,
		[]map[string]string{{"id": "1", "name": "a"}, {"id": "2", "name": "a"}})
}

// A condition a method hook adds to an updateMany or a delete on MySQL reaches the read of the keys before the
// write too: the rows returned are those the write wrote, never a row the condition leaves out.
// @verifies CRUD-4-1, GEN-13
func TestMysqlReturningWithAMethodConditionLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	ddl := "(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL, tenant INT NOT NULL)"
	seed := "INSERT INTO " + tbl + " (id, state, tenant) VALUES (1, 'open', 7), (2, 'open', 8), (3, 'open', 7)"
	// The execute hook sees the write, not the read of the keys before it (GEN-13).
	var seen []string
	tenant := MiddlewareConfig{Methods: map[MethodKind]MethodFn{
		MethodUpdateMany: where("tenant = ?", 7),
		MethodDelete:     where("tenant = ?", 7),
	}, Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
		seen = append(seen, strings.Fields(sql)[0])
		return next(sql, args)
	}}
	write := func(sql, call string, params []wire.WireValue) ([]map[string]string, error) {
		before := myretPlan{before: myretRead("SELECT id FROM "+tbl+" WHERE state = ?", " ORDER BY id FOR UPDATE", myretParams("open")...)}.row()
		return WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) ([]map[string]string, error) {
			RegisterMiddleware(scopeCtx, NewMiddleware(tenant).Descriptor())
			tx, err := db.BeginTx(scopeCtx, nil)
			if err != nil {
				return nil, err
			}
			defer func() { _ = tx.Rollback() }()
			exec := testCtxDBCtx(scopeCtx, tx)
			defer exec.closeScope()
			rows, err := writeReturningSQL(BindLeafTransport(exec, "mysql"), sql, params, before, call, " AND ", int64(len(sql)), int64(len(params)), nil)
			if err != nil {
				return nil, err
			}
			out := make([]map[string]string, len(rows))
			for i, r := range rows {
				out[i] = map[string]string{}
				for _, f := range r.Entries {
					out[i][f.Key] = myretCell(f.Val)
				}
			}
			return out, tx.Commit()
		})
	}
	written := []map[string]string{{"id": "1"}, {"id": "3"}}

	myretTable(t, db, tbl, ddl, seed)
	got, err := write("UPDATE "+tbl+" SET state = ? WHERE state = ?", "T.updateMany:id,state,tenant", myretParams("claimed", "open"))
	myretExpect(t, "updateMany", got, err, written)
	myretExpect(t, "the rows after the updateMany", myretQuery(t, db, "SELECT id, state FROM "+tbl+" ORDER BY id"), nil,
		[]map[string]string{{"id": "1", "state": "claimed"}, {"id": "2", "state": "open"}, {"id": "3", "state": "claimed"}})

	myretTable(t, db, tbl, ddl, seed)
	got, err = write("DELETE FROM "+tbl+" WHERE state = ?", "T.delete:id,state,tenant", myretParams("open"))
	myretExpect(t, "delete", got, err, written)
	myretExpect(t, "the rows after the delete", myretQuery(t, db, "SELECT id FROM "+tbl+" ORDER BY id"), nil, []map[string]string{{"id": "2"}})
	if want := "[UPDATE DELETE]"; fmt.Sprint(seen) != want {
		t.Fatalf("the statements the execute hook saw = %v, want %s", seen, want)
	}
}
