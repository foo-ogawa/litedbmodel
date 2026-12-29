// Command lm_orm — the raw-driver SDK-baseline ORM-bench cell (Go), twin of go/lm_bench/lm_orm_native.
//
// The apples-to-apples SDK comparison for the go native cell: it runs the SAME 19 ORM ops over the SAME
// canonical fixture, with the SAME statements, values and RETURNING recoveries — all four from the ONE
// artifact every cell reads (.setup/<dialect>.json: `schema`/`delete`/`insert`, `ops`, `inputs`,
// `recover`/`batchColumns`) — against the SAME database the native cell of that dialect drives, but
// issued straight at database/sql. litedbmodel_runtime and the bc-generated
// RunNativeRawStruct_* runners are NOT in the path (#157 invariant 6): in particular MySQL is opened
// with the PLAIN go-sql-driver, never the runtime's RETURNING-emulating "mysql-scp" wrapper, which
// would hand the raw baseline a feature a raw driver does not have.
//
// Fairness (a strawman SDK invalidates the comparison):
//   - SAME storage per dialect: in-memory sqlite, or the same docker PG:5433 / MySQL:3307.
//   - Prepared-statement REUSE: every op's SQL is prepared once and cached (map[string]*sql.Stmt),
//     matching native's runtime prepared-statement cache — not re-parsed per call.
//   - N+1-FREE relations: parent read → pluck keys → ONE batched child read (WHERE fk IN (…)) → group
//     in memory, the SAME query counts the native cell proves (nestedFindAll=2, nestedRelations=3,
//     compositeRelations=3, a write is one transaction = BEGIN + 1 or 2 body + COMMIT = 3 or 4).
//   - SAME seed as the native twin: behaviors.STATEMENTS + behaviors.SEED, seeded ONCE (the native cell
//     seeds once too), and the SAME per-op inputs (findUnique=user500, update id=1, …).
//
// Modes:
//
//	lm_orm <dialect>        — run all 19 ops once; print per-op statement-count + row-count; assert the
//	                          N+1-free relation counts + the atomic tx statement counts (safety proof).
//	lm_orm <dialect> bench [reps] [warmup]
//	                        — additionally time each op over reps iterations (after warmup) and print a
//	                          flat CSV (cell,dialect,op,iter,us,rows) with cell label `sdk`.
package main

// @implements BENCH-1
import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/setup"
	"os"
	"strconv"
	"strings"
	"time"

	_ "github.com/go-sql-driver/mysql" // plain MySQL driver (registered as "mysql") — NOT the runtime's mysql-scp
	_ "github.com/jackc/pgx/v5/stdlib" // plain Postgres driver (registered as "pgx")
	_ "modernc.org/sqlite"             // PURE-GO sqlite driver (registered as "sqlite")
)

// ── the ONE exec seam. All DB access rides these methods, so the prepared-statement cache and the
//
//	per-op statement counter each live in exactly one place. ────────────────────────────────────────
//
// @implements BENCH-1
type cell struct {
	db      *sql.DB
	dialect string               // the target; every dialect divergence below is derived from it
	stmts   map[string]*sql.Stmt // per-SQL prepared-statement cache (reused across iterations)
	wanted  []string             // the statements first met in a transaction, which the next begin prepares
	tx      *sql.Tx              // the OPEN transaction, if any — every statement in one runs on it
	count   int64                // statement counter (safety proof); bumped once per prepared statement
	rows    int64                // rows this cell scanned (#170) — the report's per-row denominator, and
	// the proof this hand-written baseline moved the SAME rows the runtime cell did
}

// render rewrites the `?` every op below writes into this driver's placeholder form: pgx binds `$N`
// positionally, go-sql-driver and sqlite take `?` as written. One place, so no op carries a dialect if.
// @implements BENCH-1
func (c *cell) render(sqlText string) string {
	if c.dialect != "postgres" {
		return sqlText
	}
	var out strings.Builder
	n := 0
	for _, ch := range sqlText {
		if ch == '?' {
			n++
			fmt.Fprintf(&out, "$%d", n)
		} else {
			out.WriteRune(ch)
		}
	}
	return out.String()
}

// @implements BENCH-1
func (c *cell) prep(sqlText string) (*sql.Stmt, error) {
	if s, ok := c.stmts[sqlText]; ok {
		return s, nil
	}
	s, err := c.db.Prepare(c.render(sqlText))
	if err != nil {
		return nil, fmt.Errorf("prepare %q: %w", sqlText, err)
	}
	c.stmts[sqlText] = s
	return s, nil
}

// stmt returns the cached prepared statement BOUND TO THE CURRENT SCOPE: the open transaction if there
// is one, the pool otherwise. Every statement inside BEGIN..COMMIT must run on the transaction's own
// connection — that is what makes it atomic.
// @implements BENCH-1
func (c *cell) stmt(sqlText string) (*sql.Stmt, error) {
	if c.tx != nil {
		if s, ok := c.stmts[sqlText]; ok {
			return c.tx.Stmt(s), nil // the statement its connection has already
		}
		// The first time, on the transaction's own connection: SQLite has one, which the transaction holds. The next
		// begin prepares it for good.
		c.wanted = append(c.wanted, sqlText)
		st, err := c.tx.Prepare(c.render(sqlText))
		if err != nil {
			return nil, fmt.Errorf("prepare in tx %q: %w", sqlText, err)
		}
		return st, nil
	}
	return c.prep(sqlText)
}

// begin / commit use database/sql's OWN transaction API rather than sending the words through Exec.
// This is not style. `db.Exec("BEGIN")` leaves database/sql unaware that the connection is now in a
// transaction: it hands the connection back to the pool, cannot reuse it safely, and reconnects —
// measured against this bench's Postgres, 20 iterations each:
//
//	db.Exec("BEGIN") + db.Exec("COMMIT"), nothing between   7625 us
//	Exec(BEGIN) + INSERT..RETURNING + Exec(COMMIT)          8867 us
//	db.Begin()  + INSERT..RETURNING + tx.Commit()            929 us
//	one INSERT..RETURNING, autocommit                         258 us
//
// So ~8ms per tx op was connection churn inside the driver layer, not the database and not fsync. It
// made this baseline read ~12x the library it is the baseline FOR, on the four tx ops only. Both forms
// put BEGIN and COMMIT on the wire, so the statement count is unchanged at 4.
// @implements BENCH-1
func (c *cell) begin() error {
	for _, sqlText := range c.wanted {
		if _, err := c.prep(sqlText); err != nil {
			return err
		}
	}
	c.wanted = c.wanted[:0]
	c.count++
	tx, err := c.db.Begin()
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	c.tx = tx
	return nil
}

// @implements BENCH-1
func (c *cell) commit() error {
	c.count++
	err := c.tx.Commit()
	c.tx = nil
	if err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

// rollback ends the transaction of a write that failed: the failure is what the call gives.
// @implements BENCH-1
func (c *cell) rollback() {
	c.count++
	c.tx.Rollback() //nolint:errcheck // the statement's failure is given
	c.tx = nil
}

// query runs a prepared SELECT and makes a T of each row: `scan` reads every column straight into its field, as one writes
// it over database/sql.
// @implements BENCH-1
func query[T any](c *cell, scan func(*sql.Rows, *T) error, sqlText string, args ...any) ([]T, error) {
	c.count++
	return recoverRows(c, scan, sqlText, args...)
}

// recoverRows fetches and tallies rows WITHOUT bumping the statement count. It is the body of `query`,
// and it is also the MySQL RETURNING recovery, which belongs to the logical statement just issued.
// @implements BENCH-1
func recoverRows[T any](c *cell, scan func(*sql.Rows, *T) error, sqlText string, args ...any) ([]T, error) {
	stmt, err := c.stmt(sqlText)
	if err != nil {
		return nil, err
	}
	rows, err := stmt.Query(args...)
	if err != nil {
		return nil, fmt.Errorf("query %q: %w", sqlText, err)
	}
	defer rows.Close()
	var out []T
	for rows.Next() {
		out = append(out, *new(T))
		if err := scan(rows, &out[len(out)-1]); err != nil {
			return nil, fmt.Errorf("scan %q: %w", sqlText, err)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read %q: %w", sqlText, err)
	}
	c.rows += int64(len(out))
	return out, nil
}

// exec runs a prepared, parameterised write on the current scope (the open transaction, or the pool), and gives its insert
// id: 0 where the driver has none (pgx) — PostgreSQL never needs one, since it executes RETURNING itself.
// @implements BENCH-1
func (c *cell) exec(sqlText string, args ...any) (int64, error) {
	c.count++
	stmt, err := c.stmt(sqlText)
	if err != nil {
		return 0, err
	}
	res, err := stmt.Exec(args...)
	if err != nil {
		return 0, fmt.Errorf("exec %q: %w", sqlText, err)
	}
	id, _ := res.LastInsertId()
	return id, nil
}

// writeReturningID runs a write that hands back the id of the row it wrote — the ` RETURNING id` the
// generated code asks for at every id-chaining write (benchmark/crosslang/behaviors.ts).
// The baseline issues the SAME statement and reads the SAME row back, so the two surfaces do equal work.
//
// `rec` is the artifact's recovery for this statement: nil wherever the database executes the RETURNING
// itself, and on MySQL — which cannot parse it — the write with the clause stripped plus the keyed
// SELECT that recovers the written rows. Both come from the library's own `buildMysqlReselect`
// (benchmark/crosslang/derive-ops.ts), so the baseline issues exactly what the runtime issues instead of
// a hand-copied guess at it. The recovery is part of the SAME logical statement: the runtime's own seam
// counts a MySQL RETURNING write as ONE (it issues the recovery below the seam) while counting the row
// it recovers, so this tallies the rows without bumping the statement count a second time.
// @implements BENCH-1
func (c *cell) writeReturningID(sqlText string, rec *setup.Recovery, args ...any) (int64, error) {
	if rec == nil {
		return one(query(c, scanID, sqlText, args...))
	}
	insertID, err := c.exec(rec.WriteSQL, args...)
	if err != nil {
		return 0, err
	}
	if rec.IDColumn != "" {
		c.rows++
		return insertID, nil
	}
	bound := make([]any, len(rec.Binds))
	for i, at := range rec.Binds {
		bound[i] = args[at]
	}
	return one(recoverRows(c, scanID, rec.SelectSQL, bound...))
}

// one is the id of the row a write gives back; none is a failure.
// @implements BENCH-1
func one(ids []int64, err error) (int64, error) {
	if err == nil && len(ids) == 0 {
		err = errors.New("the write gave no row back")
	}
	if err != nil {
		return 0, err
	}
	return ids[0], nil
}

// @implements BENCH-1
func scanID(r *sql.Rows, id *int64) error { return r.Scan(id) }

// openSeeded opens the target DB — the SAME database the native cell of that dialect drives (#157
// invariant 1) — and applies this dialect's schema from the ONE seed SSoT (.setup/<dialect>.json, from
// orm-domain.ts; invariant 2). The connection is the PLAIN driver: no litedbmodel_runtime, no generated
// module (invariant 6). An unknown dialect is a LOUD failure — there is no sqlite fallback.
// @implements BENCH-1
func openSeeded(dialect string) *cell {
	doc, err := setup.Load(dialect)
	if err != nil {
		panic(err)
	}
	var db *sql.DB
	switch dialect {
	case "sqlite":
		db, err = sql.Open("sqlite", ":memory:")
		if err == nil {
			db.SetMaxOpenConns(1) // one in-memory connection so schema + seed + ops share the same DB
			db.SetMaxIdleConns(1)
		}
	case "postgres":
		db, err = sql.Open("pgx", setup.PostgresDSN())
	case "mysql":
		db, err = sql.Open("mysql", setup.MysqlDSN())
	default:
		panic(fmt.Sprintf("unknown dialect %q (sqlite|postgres|mysql)", dialect))
	}
	if err != nil {
		panic(fmt.Sprintf("open %s: %v", dialect, err))
	}
	if err := db.Ping(); err != nil {
		panic(fmt.Sprintf("connect %s: %v", dialect, err))
	}
	c := &cell{db: db, dialect: dialect, stmts: map[string]*sql.Stmt{}}
	for _, s := range doc.Schema {
		if _, err := db.Exec(s); err != nil {
			panic(fmt.Sprintf("schema %q: %v", s, err))
		}
	}
	c.seed(doc)
	return c
}

// seed re-applies this dialect's canonical fixture. Run before EACH op (as the python/php/rust cells
// do), OFF the counted seam so it never lands in a statement count or a timing.
// @implements BENCH-1
func (c *cell) seed(doc setup.Doc) {
	for _, group := range [][]string{doc.Delete, doc.Insert} {
		for _, s := range group {
			if _, err := c.db.Exec(s); err != nil {
				panic(fmt.Sprintf("seed %q: %v", s, err))
			}
		}
	}
}

// ── nested materialization (fair vs the native cell) ─────────────────────────────────────────────────
// The native ORM assembles a nested TYPED object graph: each parent record with its child list nested
// under the relation key (the runtime group_children builds it; the generated de-box holds it). The SDK
// mirrors that — decode every selected column into a plain typed struct and ATTACH the grouped children
// into their parent BY MOVE (assign the grouped slice into parent.<children>, no per-parent element
// copy). The fully-assembled []parent is sunk into benchSink so it is not optimized away.
//
// Every column is read into a field of its type; a column that may be NULL into a pointer.
// @implements BENCH-1
type sdkUser struct {
	id    int64
	email *string
	name  *string
	posts []sdkPost
}

// @implements BENCH-1
type sdkPostFull struct {
	id        int64
	title     *string
	content   *string
	published *int64
	authorID  *int64
	createdAt *string
}

// @implements BENCH-1
type sdkPost struct {
	sdkPostFull
	comments []sdkComment
}

// @implements BENCH-1
type sdkComment struct {
	id     int64
	body   *string
	postID *int64
}

// @implements BENCH-1
type sdkTenantUser struct {
	tenantID int64
	userID   int64
	name     *string
	posts    []sdkTenantPost
}

// @implements BENCH-1
type sdkTenantPost struct {
	tenantID int64
	postID   int64
	userID   *int64
	title    *string
	comments []sdkTenantComment
}

// @implements BENCH-1
type sdkTenantComment struct {
	tenantID  int64
	commentID int64
	postID    *int64
	body      *string
}

// key2 is the composite (tenant_id,*) grouping key — group on the FULL tuple (no scalar-collapse).
// @implements BENCH-1
type key2 struct{ a, b int64 }

// benchSink holds the last materialized graph so the compiler cannot elide the assembly work (the Go
// analogue of the rust cell's black_box(&roots) / a package-level escape).
// @implements BENCH-1
var benchSink any

// @implements BENCH-1
func scanUser(r *sql.Rows, u *sdkUser) error { return r.Scan(&u.id, text{&u.email}, text{&u.name}) }

// @implements BENCH-1
func scanPostFull(r *sql.Rows, p *sdkPostFull) error {
	return r.Scan(&p.id, text{&p.title}, text{&p.content}, &p.published, &p.authorID, stamp{&p.createdAt})
}

// @implements BENCH-1
func scanPost(r *sql.Rows, p *sdkPost) error { return scanPostFull(r, &p.sdkPostFull) }

// @implements BENCH-1
func scanComment(r *sql.Rows, c *sdkComment) error { return r.Scan(&c.id, text{&c.body}, &c.postID) }

// @implements BENCH-1
func scanTenantUser(r *sql.Rows, u *sdkTenantUser) error {
	return r.Scan(&u.tenantID, &u.userID, text{&u.name})
}

// @implements BENCH-1
func scanTenantPost(r *sql.Rows, p *sdkTenantPost) error {
	return r.Scan(&p.tenantID, &p.postID, &p.userID, text{&p.title})
}

// @implements BENCH-1
func scanTenantComment(r *sql.Rows, c *sdkTenantComment) error {
	return r.Scan(&c.tenantID, &c.commentID, &c.postID, text{&c.body})
}

// text reads a text: a number is none, as in the generated code. Scan by itself writes it as one.
// @implements BENCH-1
type text struct{ to **string }

// @implements BENCH-1
func (t text) Scan(v any) error {
	switch v := v.(type) {
	case nil:
	case string:
		*t.to = &v
	case []byte:
		s := string(v)
		*t.to = &s
	default:
		return fmt.Errorf("a text as %T", v)
	}
	return nil
}

// stamp reads a time as its text: pgx hands over a time.Time, the other two drivers the text.
// @implements BENCH-1
type stamp struct{ to **string }

// @implements BENCH-1
func (s stamp) Scan(v any) error {
	var text string
	switch v := v.(type) {
	case nil:
		return nil
	case time.Time:
		text = v.Format(time.DateTime)
	case []byte:
		text = string(v)
	case string:
		text = v
	default:
		return fmt.Errorf("a time as %T", v)
	}
	*s.to = &text
	return nil
}

// materializeUsersPosts: ONE batched child posts read, MOVED into their parent user by author_id (2 queries; the parent read
// already happened in the op arm).
// @implements BENCH-1
func (c *cell) materializeUsersPosts(childSQL string, users []sdkUser, err error) ([]sdkUser, error) {
	if err != nil || len(users) == 0 {
		return users, err
	}
	posts, err := query(c, scanPost, childSQL, keyParams(childSQL, users, func(u *sdkUser) key2 { return key2{a: u.id} }, 1)...)
	if err != nil {
		return nil, err
	}
	return attachPosts(users, posts), nil
}

// materializeUsersPostsComments: 3-level chain — batched posts then batched comments, assembled into the
// full nested typed graph (comments MOVED into posts by post_id, posts MOVED into users by author_id).
// @implements BENCH-1
func (c *cell) materializeUsersPostsComments(postSQL, commentSQL string, users []sdkUser, err error) ([]sdkUser, error) {
	if err != nil || len(users) == 0 {
		return users, err
	}
	posts, err := query(c, scanPost, postSQL, keyParams(postSQL, users, func(u *sdkUser) key2 { return key2{a: u.id} }, 1)...)
	if err != nil {
		return nil, err
	}
	if len(posts) > 0 {
		comments, err := query(c, scanComment, commentSQL, keyParams(commentSQL, posts, func(p *sdkPost) key2 { return key2{a: p.id} }, 1)...)
		if err != nil {
			return nil, err
		}
		byPost := make(map[int64][]sdkComment, len(posts))
		for _, cm := range comments {
			if cm.postID != nil {
				byPost[*cm.postID] = append(byPost[*cm.postID], cm)
			}
		}
		for i := range posts {
			posts[i].comments = byPost[posts[i].id] // MOVE the grouped slice into the parent
		}
	}
	return attachPosts(users, posts), nil
}

// @implements BENCH-1
func attachPosts(users []sdkUser, posts []sdkPost) []sdkUser {
	byAuthor := make(map[int64][]sdkPost, len(users))
	for _, p := range posts {
		if p.authorID != nil {
			byAuthor[*p.authorID] = append(byAuthor[*p.authorID], p)
		}
	}
	for i := range users {
		users[i].posts = byAuthor[users[i].id] // MOVE the grouped slice into the parent
	}
	return users
}

// materializeComposite: tenant_users(tenant=1) → batched tenant_posts by (tenant_id,user_id) → batched
// tenant_comments by (tenant_id,post_id). 3 queries; assembled into the nested typed graph keyed on the
// FULL composite (tenant_id,*) tuple.
// @implements BENCH-1
func (c *cell) materializeComposite(sqlList []string, parents int64) ([]sdkTenantUser, error) {
	users, err := query(c, scanTenantUser, sqlList[0], parents)
	if err != nil || len(users) == 0 {
		return users, err
	}
	posts, err := query(c, scanTenantPost, sqlList[1], keyParams(sqlList[1], users, func(u *sdkTenantUser) key2 { return key2{u.tenantID, u.userID} }, 2)...)
	if err != nil {
		return nil, err
	}
	if len(posts) > 0 {
		comments, err := query(c, scanTenantComment, sqlList[2], keyParams(sqlList[2], posts, func(p *sdkTenantPost) key2 { return key2{p.tenantID, p.postID} }, 2)...)
		if err != nil {
			return nil, err
		}
		byPost := make(map[key2][]sdkTenantComment, len(posts))
		for _, cm := range comments {
			if cm.postID != nil {
				k := key2{cm.tenantID, *cm.postID}
				byPost[k] = append(byPost[k], cm)
			}
		}
		for i := range posts {
			posts[i].comments = byPost[key2{posts[i].tenantID, posts[i].postID}]
		}
	}
	byUser := make(map[key2][]sdkTenantPost, len(users))
	for _, p := range posts {
		if p.userID != nil {
			k := key2{p.tenantID, *p.userID}
			byUser[k] = append(byUser[k], p)
		}
	}
	for i := range users {
		users[i].posts = byUser[key2{users[i].tenantID, users[i].userID}]
	}
	return users, nil
}

// rowsIn counts the rows a read put into its result: those of the relations in their parents.
// @implements BENCH-1
func rowsIn(result any) (n int64) {
	switch rows := result.(type) {
	case []sdkPostFull:
		return int64(len(rows))
	case []sdkUser:
		for _, u := range rows {
			n += 1 + int64(len(u.posts))
			for _, p := range u.posts {
				n += int64(len(p.comments))
			}
		}
	case []sdkTenantUser:
		for _, u := range rows {
			n += 1 + int64(len(u.posts))
			for _, p := range u.posts {
				n += int64(len(p.comments))
			}
		}
	}
	return n
}

// keyParams encodes one relation level's key set as the params the captured SQL expects: on PostgreSQL an array per
// key column (= ANY(?::t[]) / unnest(?::t[], ?::t[])), on MySQL and SQLite one JSON array (JSON_TABLE(?) / json_each(?)),
// of tuples for a composite key; never N placeholders.
// @implements BENCH-1
func keyParams[T any](sqlText string, rows []T, key func(*T) key2, columns int) []any {
	// The children of one parent are read by `= ?`, which takes the key itself.
	if strings.Contains(sqlText, " = ?") {
		return []any{key(&rows[0]).a}
	}
	// The statement says which encoding it wants: an array cast (`?::int[]`) takes PostgreSQL array literals, the
	// json_each and JSON_TABLE of SQLite and MySQL take JSON.
	if strings.Contains(sqlText, "[]") {
		params := []any{intArray(rows, func(row *T) int64 { return key(row).a })}
		if columns == 2 {
			params = append(params, intArray(rows, func(row *T) int64 { return key(row).b }))
		}
		return params
	}
	out := append(make([]byte, 0, 2+16*len(rows)), '[')
	for i := range rows {
		if i > 0 {
			out = append(out, ',')
		}
		k := key(&rows[i])
		if columns == 1 {
			out = strconv.AppendInt(out, k.a, 10)
			continue
		}
		out = strconv.AppendInt(append(out, '['), k.a, 10)
		out = append(strconv.AppendInt(append(out, ','), k.b, 10), ']')
	}
	return []any{string(append(out, ']'))}
}

// intArray is a PostgreSQL array literal of one key column.
// @implements BENCH-1
func intArray[T any](rows []T, key func(*T) int64) string {
	out := append(make([]byte, 0, 2+8*len(rows)), '{')
	for i := range rows {
		if i > 0 {
			out = append(out, ',')
		}
		out = strconv.AppendInt(out, key(&rows[i]), 10)
	}
	return string(append(out, '}'))
}

// pgArrayLiteral renders values as a PostgreSQL array literal (`{a,b}`), bound as TEXT and cast by the
// statement's own `::int[]` / `::text[]` — so no driver-specific array support is needed.
// @implements BENCH-1
func pgArrayLiteral(vals []string, quote bool) string {
	out := make([]string, len(vals))
	for i, v := range vals {
		if quote {
			out[i] = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(v) + `"`
		} else {
			out[i] = v
		}
	}
	return "{" + strings.Join(out, ",") + "}"
}

// batchParams renders a batch write's record set as the param(s) the captured statement expects: ONE JSON
// array on MySQL/SQLite, one array PER COLUMN on PostgreSQL (its UNNEST form takes column arrays). The
// payload repeats once per `?` — updateMany's SET subquery and its WHERE each read it.
//
// `columns` is the statement's OWN column list (.setup/<dialect>.json `batchColumns`, read off the SQL
// by derive-ops.ts). PostgreSQL's `UNNEST(?::int[], ?::text[]) AS v(id, name)` binds the Nth array to
// the Nth alias, so the order is the statement's to choose; sorting the record's keys here agreed with
// it only by coincidence.
// @implements BENCH-1
func (c *cell) batchParams(sqlText string, columns []string, records []record) []any {
	var one []any
	if c.dialect == "postgres" {
		for _, col := range columns {
			vals := make([]string, len(records))
			for i := range records {
				vals[i] = records[i].text(col)
			}
			one = append(one, pgArrayLiteral(vals, col != "id"))
		}
	} else {
		enc, err := json.Marshal(records)
		if err != nil {
			panic(fmt.Sprintf("encode batch records: %v", err))
		}
		one = []any{string(enc)}
	}
	n := strings.Count(sqlText, "?") / len(one)
	if n < 1 {
		n = 1
	}
	out := make([]any, 0, n*len(one))
	for i := 0; i < n; i++ {
		out = append(out, one...)
	}
	return out
}

// record is a row of a batch write: of a user to make, or of the name of one.
// @implements BENCH-1
type record struct {
	ID    int64  `json:"id,omitempty"`
	Email string `json:"email,omitempty"`
	Name  string `json:"name"`
}

// text is the value of a column as text.
// @implements BENCH-1
func (r *record) text(column string) string {
	switch column {
	case "id":
		return strconv.FormatInt(r.ID, 10)
	case "email":
		return r.Email
	case "name":
		return r.Name
	}
	panic("no such column of a record: " + column)
}

// input is what an op is called with, made before the clock starts: an application has it.
// @implements BENCH-1
type input struct {
	setup.Values
	records []record
}

// @implements BENCH-1
func inputOf(doc setup.Doc, name string, it int) input {
	in := input{Values: doc.Input(name, it)}
	switch name {
	case "createMany", "upsertMany":
		for _, r := range in.Records("rows") {
			in.records = append(in.records, record{Email: r.Str("email"), Name: r.Str("name")})
		}
	case "updateMany":
		for _, r := range in.Records("rows") {
			in.records = append(in.records, record{ID: r.Int("id"), Name: r.Str("name")})
		}
	}
	return in
}

// ── the 19 ops (native-cell order). Fixed inputs mirror the go native cell; mutating ops vary their
//
//	UNIQUE column by it. Reads: LIMIT/ORDER shapes match the ops SSoT (== the native generated SQL). ──
//
// op runs ONE op with its input, issuing the statements the GENERATED module issues for this dialect
// (`sqlList` = doc.Ops[name], captured at the runtime seam). The baseline hand-writes no SQL: the report
// divides native by sdk, which only isolates the runtime's cost if both send the DB the same statements.
// What stays hand-written is what a raw-driver user writes: param binding, decode, grouping children into
// parents, and the transaction bracket.
// @implements BENCH-1
func (c *cell) op(doc setup.Doc, name string, in input) error {
	if !txOps[name] {
		return c.statements(doc, name, in)
	}
	if err := c.begin(); err != nil {
		return err
	}
	if err := c.statements(doc, name, in); err != nil {
		c.rollback()
		return err
	}
	return c.commit()
}

// mustOp runs an op of the bench, which has nothing to do after a failure.
// @implements BENCH-1
func (c *cell) mustOp(doc setup.Doc, name string, in input) {
	if err := c.op(doc, name, in); err != nil {
		panic(fmt.Sprintf("%s: %v", name, err))
	}
}

// statements runs the op's statements, without the transaction every write runs in.
// @implements BENCH-1
func (c *cell) statements(doc setup.Doc, name string, in input) (err error) {
	sqlList := doc.Ops[name]
	rec := func(i int) *setup.Recovery { return doc.Recovery(name, i) }
	switch name {
	case "findAll":
		benchSink, err = query(c, scanUser, sqlList[0])
	case "filterPaginateSort":
		benchSink, err = query(c, scanPostFull, sqlList[0], in.Int("published"))
	case "findFirst":
		benchSink, err = query(c, scanUser, sqlList[0], in.Str("name"))
	case "findUnique":
		benchSink, err = query(c, scanUser, sqlList[0], in.Str("email"))
	case "nestedFindAll":
		users, err := query(c, scanUser, sqlList[0], in.Int("parents"))
		benchSink, err = c.materializeUsersPosts(sqlList[1], users, err)
		return err
	case "nestedFindFirst":
		users, err := query(c, scanUser, sqlList[0], in.Str("name"))
		benchSink, err = c.materializeUsersPosts(sqlList[1], users, err)
		return err
	case "nestedFindUnique":
		users, err := query(c, scanUser, sqlList[0], in.Str("email"))
		benchSink, err = c.materializeUsersPosts(sqlList[1], users, err)
		return err
	case "nestedRelations":
		users, err := query(c, scanUser, sqlList[0], in.Int("parents"))
		benchSink, err = c.materializeUsersPostsComments(sqlList[1], sqlList[2], users, err)
		return err
	case "compositeRelations":
		benchSink, err = c.materializeComposite(sqlList, in.Int("parents"))
	case "create":
		_, err = c.exec(sqlList[0], in.Str("email"), in.Str("name"))
	case "update":
		_, err = c.exec(sqlList[0], in.Str("name"), in.Int("id"))
	case "upsert":
		// The captured statement declares ` RETURNING id`, so the baseline reads the id back too.
		benchSink, err = c.writeReturningID(sqlList[0], rec(0), in.Str("email"), in.Str("name"))
	case "createMany", "upsertMany", "updateMany":
		// The SAME 10 records the native module writes, bound the way the statement asks for them.
		_, err = c.exec(sqlList[0], c.batchParams(sqlList[0], doc.Columns(name), in.records)...)
	case "nestedCreate", "nestedUpsert":
		uid, err := c.writeReturningID(sqlList[0], rec(0), in.Str("email"), in.Str("name"))
		if err != nil {
			return err
		}
		_, err = c.exec(sqlList[1], uid, in.Str("title"))
		return err
	case "nestedUpdate":
		if _, err = c.exec(sqlList[0], in.Str("name"), in.Int("id")); err != nil {
			return err
		}
		_, err = c.exec(sqlList[1], in.Str("title"), in.Int("id"))
	case "delete":
		uid, err := c.writeReturningID(sqlList[0], rec(0), in.Str("email"), in.Str("name"))
		if err != nil {
			return err
		}
		_, err = c.exec(sqlList[1], uid)
		return err
	default:
		panic("unknown op " + name)
	}
	return err
}

// @implements BENCH-1
var ops = []string{
	"findAll", "filterPaginateSort", "findFirst", "findUnique",
	"nestedFindAll", "nestedFindFirst", "nestedFindUnique", "nestedRelations", "compositeRelations",
	"create", "update", "upsert",
	"createMany", "upsertMany", "updateMany",
	"nestedCreate", "nestedUpsert", "nestedUpdate", "delete",
}

// expectedStatements — the per-op hand-issued statement count (reads + writes + tx-control BEGIN/COMMIT;
// pluck/group are in-memory and do NOT issue statements). Matches the native cell's expectations.
// @implements BENCH-1
var expectedStatements = map[string]int{
	"findAll": 1, "filterPaginateSort": 1, "findFirst": 1, "findUnique": 1,
	"nestedFindAll": 2, "nestedFindFirst": 2, "nestedFindUnique": 2, "nestedRelations": 3, "compositeRelations": 3,
	"create": 3, "update": 3, "upsert": 3,
	"createMany": 3, "upsertMany": 3, "updateMany": 3,
	"nestedCreate": 4, "nestedUpsert": 4, "nestedUpdate": 4, "delete": 4,
}

// txOps are the writes: each is one transaction.
// @implements BENCH-1
var txOps = map[string]bool{"create": true, "update": true, "upsert": true, "createMany": true, "upsertMany": true, "updateMany": true, "nestedCreate": true, "nestedUpsert": true, "nestedUpdate": true, "delete": true}

// @implements BENCH-1
func main() {
	dialect := "sqlite"
	if len(os.Args) > 1 && os.Args[1] != "bench" {
		dialect = os.Args[1]
	}
	rest := os.Args[1:]
	if len(rest) > 0 && rest[0] == dialect {
		rest = rest[1:]
	}
	doBench := len(rest) > 0 && rest[0] == "bench"

	c := openSeeded(dialect)
	defer c.db.Close()
	doc, err := setup.Load(dialect)
	if err != nil {
		panic(err)
	}

	fmt.Println("op                    statements  rows")
	// The rows each op moves, measured in the proof pass below (iteration 0, off the timed loop) — the
	// report's per-row denominator (#170).
	rowsByOp := map[string]int64{}
	fail := 0
	for _, name := range ops {
		c.seed(doc) // clean fixture per op (matches the python/php/rust cells); off-seam, never counted
		c.count = 0
		c.rows = 0
		c.mustOp(doc, name, inputOf(doc, name, 0))
		q := int(c.count)
		mark := "ok"
		if exp, okk := expectedStatements[name]; okk && exp != q {
			mark = fmt.Sprintf("STATEMENT-COUNT MISMATCH (want %d)", exp)
			fail++
		}
		if got := rowsIn(benchSink); !txOps[name] && got != c.rows {
			mark = fmt.Sprintf("ROWS LEFT OUT (the result holds %d)", got)
			fail++
		}
		kind := ""
		if txOps[name] {
			kind = " (BEGIN + body + COMMIT)"
		}
		rowsByOp[name] = c.rows
		result := ""
		if txOps[name] {
			result = setup.WrittenDigest(c.db, doc)
		} else {
			result = setup.Digest(benchSink, 2)
		}
		rows := c.rows
		for _, it := range doc.Compared[name] {
			c.mustOp(doc, name, inputOf(doc, name, it))
			result += "/" + setup.Digest(benchSink, 2)
		}
		// The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold the
		// ten cells to the same statements and rows per op instead of ten human tables being eyeballed.
		fmt.Printf("proof,sdk,%s,%s,%d,%d,%s\n", c.dialect, name, q, rows, result)
		fmt.Printf("%-20s  %-10d  %-5d %s%s\n", name, q, rows, mark, kind)
	}

	if doBench {
		reps := 300
		warmup := 30
		if len(rest) > 1 {
			if n, e := strconv.Atoi(rest[1]); e == nil {
				reps = n
			}
		}
		if len(rest) > 2 {
			if n, e := strconv.Atoi(rest[2]); e == nil {
				warmup = n
			}
		}
		fmt.Println("\ncell,dialect,op,iter,us,rows")
		for _, name := range ops {
			c.seed(doc) // clean fixture per op, as in the safety pass above
			for it := 0; it < warmup; it++ {
				c.mustOp(doc, name, inputOf(doc, name, it+1))
			}
			for it := 0; it < reps; it++ {
				in := inputOf(doc, name, it+warmup+1)
				t := time.Now()
				c.mustOp(doc, name, in)
				fmt.Printf("sdk,%s,%s,%d,%.3f,%d\n", c.dialect, name, it, float64(time.Since(t).Nanoseconds())/1e3, rowsByOp[name])
			}
		}
	}

	if fail > 0 {
		fmt.Fprintf(os.Stderr, "\nFAILED: %d op(s) mismatched.\n", fail)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, "\nOK: 19 ops ran; relation counts N+1-free; a write = BEGIN + body + COMMIT.")
}
