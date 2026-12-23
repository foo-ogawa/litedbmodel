//go:build bench_sqlite

// 生成コード + runtime だけの費用を、同じ SQL を出す手書きと交互に測る（計測用）。
package main

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	g "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchsqlite"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/setup"
)

const (
	qUsers     = "SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100"
	qUnique    = "SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1"
	qPosts     = "SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC"
	qComments  = "SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC"
	qTUsers    = "SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100"
	qTPosts    = "SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ORDER BY post_id ASC"
	qTComments = "SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ORDER BY comment_id ASC"
	qCreate    = "INSERT INTO benchmark_users (email, name) VALUES (?, ?)"
	qMany      = "INSERT INTO benchmark_users (email, name) SELECT json_extract(value, '$.email'), json_extract(value, '$.name') FROM json_each(?)"
	qCreateRet = "INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id"
	qPostIns   = "INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)"
)

// ── stub の driver: 文ごとに決まった行を返す ──
type stubTable struct {
	cols []string
	rows [][]driver.Value
}
type stubDrv struct {
	tables map[string]stubTable
	record bool
	rec    []string
}
type stubConn struct{ d *stubDrv }
type stubStmt struct {
	d *stubDrv
	q string
	t stubTable
}
type stubRows struct {
	t stubTable
	i int
}
type stubRes struct{}

func (stubRes) LastInsertId() (int64, error) { return 7, nil }
func (stubRes) RowsAffected() (int64, error) { return 1, nil }

func (d *stubDrv) Connect(context.Context) (driver.Conn, error) { return &stubConn{d}, nil }
func (d *stubDrv) Driver() driver.Driver                        { return nil }
func (c *stubConn) Prepare(q string) (driver.Stmt, error) {
	return &stubStmt{c.d, q, c.d.tables[q]}, nil
}
func (c *stubConn) Close() error              { return nil }
func (c *stubConn) Begin() (driver.Tx, error) { return c, nil }
func (c *stubConn) Commit() error             { return nil }
func (c *stubConn) Rollback() error           { return nil }
func (s *stubStmt) Close() error              { return nil }
func (s *stubStmt) NumInput() int             { return strings.Count(s.q, "?") }
func (s *stubStmt) note(a []driver.Value) {
	if s.d.record {
		s.d.rec = append(s.d.rec, fmt.Sprintf("%s|%v", s.q, a))
	}
}
func (s *stubStmt) Exec(a []driver.Value) (driver.Result, error) { s.note(a); return stubRes{}, nil }
func (s *stubStmt) Query(a []driver.Value) (driver.Rows, error) {
	s.note(a)
	return &stubRows{t: s.t}, nil
}
func (r *stubRows) Columns() []string { return r.t.cols }
func (r *stubRows) Close() error      { return nil }
func (r *stubRows) Next(dst []driver.Value) error {
	if r.i >= len(r.t.rows) {
		return io.EOF
	}
	copy(dst, r.t.rows[r.i])
	r.i++
	return nil
}

func mkRows(n int, f func(i int) []driver.Value) [][]driver.Value {
	out := make([][]driver.Value, n)
	for i := range out {
		out[i] = f(i)
	}
	return out
}

func newStubDB() (*sql.DB, *stubDrv) {
	s := strconv.Itoa
	users := mkRows(100, func(i int) []driver.Value {
		return []driver.Value{int64(i + 1), "user" + s(i) + "@example.com", "User " + s(i)}
	})
	d := &stubDrv{tables: map[string]stubTable{
		qUsers:  {[]string{"id", "email", "name"}, users},
		qUnique: {[]string{"id", "email", "name"}, users[:1]},
		qPosts: {[]string{"id", "title", "author_id"}, mkRows(1000, func(i int) []driver.Value {
			return []driver.Value{int64(i + 1), "Post title " + s(i), int64(i%100 + 1)}
		})},
		qComments: {[]string{"id", "body", "post_id"}, mkRows(10000, func(i int) []driver.Value {
			return []driver.Value{int64(i + 1), "Comment body " + s(i), int64(i%1000 + 1)}
		})},
		qTUsers: {[]string{"tenant_id", "user_id", "name"}, mkRows(100, func(i int) []driver.Value {
			return []driver.Value{int64(i%10 + 1), int64(i + 1), "Tenant user " + s(i)}
		})},
		qTPosts: {[]string{"tenant_id", "post_id", "user_id", "title"}, mkRows(1000, func(i int) []driver.Value {
			return []driver.Value{int64(i%100%10 + 1), int64(i + 1), int64(i%100 + 1), "Post " + s(i)}
		})},
		qTComments: {[]string{"tenant_id", "comment_id", "post_id", "body"}, mkRows(10000, func(i int) []driver.Value {
			return []driver.Value{int64(i%1000%100%10 + 1), int64(i + 1), int64(i%1000 + 1), "Comment " + s(i)}
		})},
		qCreateRet: {[]string{"id"}, [][]driver.Value{{int64(7)}}},
	}}
	db := sql.OpenDB(d)
	db.SetMaxOpenConns(1)
	return db, d
}

// ── 手書き: 準備済みの文を使い回し、行を型付きの struct に直接受ける ──
type handDB struct {
	db *sql.DB
	st map[string]*sql.Stmt
}

func newHand(db *sql.DB) *handDB { return &handDB{db, map[string]*sql.Stmt{}} }

func (h *handDB) stmt(q string) (*sql.Stmt, error) {
	if s := h.st[q]; s != nil {
		return s, nil
	}
	s, err := h.db.Prepare(q)
	if err == nil {
		h.st[q] = s
	}
	return s, err
}

func i64(v any) (int64, error) {
	if n, ok := v.(int64); ok {
		return n, nil
	}
	return 0, fmt.Errorf("want int, got %T", v)
}
func oi64(v any) (*int64, error) {
	switch n := v.(type) {
	case nil:
		return nil, nil
	case int64:
		return &n, nil
	}
	return nil, fmt.Errorf("want int, got %T", v)
}
func ostr(v any) (*string, error) {
	switch s := v.(type) {
	case nil:
		return nil, nil
	case string:
		return &s, nil
	}
	return nil, fmt.Errorf("want string, got %T", v)
}

// scan は 1 文の行を、列の値の組として f に渡す。
func (h *handDB) scan(ctx context.Context, q string, ncol int, f func(c []any) error, args ...any) error {
	st, err := h.stmt(q)
	if err != nil {
		return err
	}
	rows, err := st.QueryContext(ctx, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	cells, ptrs := make([]any, ncol), make([]any, ncol)
	for i := range cells {
		ptrs[i] = &cells[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return err
		}
		if err := f(cells); err != nil {
			return err
		}
	}
	return rows.Err()
}

func (h *handDB) users(ctx context.Context, q string, args ...any) ([]g.UserRow, error) {
	out := []g.UserRow{}
	err := h.scan(ctx, q, 3, func(c []any) (err error) {
		var r g.UserRow
		if r.Id, err = i64(c[0]); err != nil {
			return err
		}
		if r.Email, err = ostr(c[1]); err != nil {
			return err
		}
		if r.Name, err = ostr(c[2]); err != nil {
			return err
		}
		out = append(out, r)
		return nil
	}, args...)
	return out, err
}

func jsonIDs(ids []int64) string {
	b := make([]byte, 0, len(ids)*6+2)
	b = append(b, '[')
	for i, id := range ids {
		if i > 0 {
			b = append(b, ',')
		}
		b = strconv.AppendInt(b, id, 10)
	}
	return string(append(b, ']'))
}

func (h *handDB) nestedFindAll(ctx context.Context) ([]g.UserWithPosts, error) {
	out := []g.UserWithPosts{}
	at := map[int64]int{}
	ids := []int64{}
	err := h.scan(ctx, qUsers, 3, func(c []any) (err error) {
		r := g.UserWithPosts{Posts: []g.PostRow{}}
		if r.Id, err = i64(c[0]); err != nil {
			return err
		}
		if r.Email, err = ostr(c[1]); err != nil {
			return err
		}
		if r.Name, err = ostr(c[2]); err != nil {
			return err
		}
		at[r.Id] = len(out)
		ids = append(ids, r.Id)
		out = append(out, r)
		return nil
	})
	if err != nil {
		return nil, err
	}
	err = h.scan(ctx, qPosts, 3, func(c []any) (err error) {
		var p g.PostRow
		if p.Id, err = i64(c[0]); err != nil {
			return err
		}
		if p.Title, err = ostr(c[1]); err != nil {
			return err
		}
		if p.Author_id, err = oi64(c[2]); err != nil {
			return err
		}
		if p.Author_id != nil {
			if i, ok := at[*p.Author_id]; ok {
				out[i].Posts = append(out[i].Posts, p)
			}
		}
		return nil
	}, jsonIDs(ids))
	return out, err
}

func (h *handDB) nestedRelations(ctx context.Context) ([]g.UserWithPostsAndComments, error) {
	out := []g.UserWithPostsAndComments{}
	at := map[int64]int{}
	ids := []int64{}
	err := h.scan(ctx, qUsers, 3, func(c []any) (err error) {
		r := g.UserWithPostsAndComments{Posts: []g.PostWithComments{}}
		if r.Id, err = i64(c[0]); err != nil {
			return err
		}
		if r.Email, err = ostr(c[1]); err != nil {
			return err
		}
		if r.Name, err = ostr(c[2]); err != nil {
			return err
		}
		at[r.Id] = len(out)
		ids = append(ids, r.Id)
		out = append(out, r)
		return nil
	})
	if err != nil {
		return nil, err
	}
	type loc struct{ u, p int }
	pat := map[int64]loc{}
	pids := []int64{}
	err = h.scan(ctx, qPosts, 3, func(c []any) (err error) {
		p := g.PostWithComments{Comments: []g.CommentRow{}}
		if p.Id, err = i64(c[0]); err != nil {
			return err
		}
		if p.Title, err = ostr(c[1]); err != nil {
			return err
		}
		if p.Author_id, err = oi64(c[2]); err != nil {
			return err
		}
		pids = append(pids, p.Id)
		if p.Author_id != nil {
			if i, ok := at[*p.Author_id]; ok {
				pat[p.Id] = loc{i, len(out[i].Posts)}
				out[i].Posts = append(out[i].Posts, p)
			}
		}
		return nil
	}, jsonIDs(ids))
	if err != nil {
		return nil, err
	}
	err = h.scan(ctx, qComments, 3, func(c []any) (err error) {
		var m g.CommentRow
		if m.Id, err = oi64(c[0]); err != nil {
			return err
		}
		if m.Body, err = ostr(c[1]); err != nil {
			return err
		}
		if m.Post_id, err = oi64(c[2]); err != nil {
			return err
		}
		if m.Post_id != nil {
			if l, ok := pat[*m.Post_id]; ok {
				p := &out[l.u].Posts[l.p]
				p.Comments = append(p.Comments, m)
			}
		}
		return nil
	}, jsonIDs(pids))
	return out, err
}

type pair struct{ a, b int64 }

func jsonPairs(ps []pair) string {
	b := make([]byte, 0, len(ps)*10+2)
	b = append(b, '[')
	for i, p := range ps {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(strconv.AppendInt(append(b, '['), p.a, 10), ',')
		b = append(strconv.AppendInt(b, p.b, 10), ']')
	}
	return string(append(b, ']'))
}

func (h *handDB) compositeRelations(ctx context.Context) ([]g.TenantUserWithPosts, error) {
	out := []g.TenantUserWithPosts{}
	at := map[pair]int{}
	keys := []pair{}
	err := h.scan(ctx, qTUsers, 3, func(c []any) (err error) {
		r := g.TenantUserWithPosts{Posts: []g.TenantPostWithComments{}}
		if r.Tenant_id, err = oi64(c[0]); err != nil {
			return err
		}
		if r.User_id, err = oi64(c[1]); err != nil {
			return err
		}
		if r.Name, err = ostr(c[2]); err != nil {
			return err
		}
		if r.Tenant_id != nil && r.User_id != nil {
			k := pair{*r.Tenant_id, *r.User_id}
			if _, dup := at[k]; !dup {
				at[k] = len(out)
				keys = append(keys, k)
			}
		}
		out = append(out, r)
		return nil
	})
	if err != nil {
		return nil, err
	}
	type loc struct{ u, p int }
	pat := map[pair]loc{}
	pkeys := []pair{}
	err = h.scan(ctx, qTPosts, 4, func(c []any) (err error) {
		p := g.TenantPostWithComments{Comments: []g.TenantCommentRow{}}
		if p.Tenant_id, err = oi64(c[0]); err != nil {
			return err
		}
		if p.Post_id, err = oi64(c[1]); err != nil {
			return err
		}
		if p.User_id, err = oi64(c[2]); err != nil {
			return err
		}
		if p.Title, err = ostr(c[3]); err != nil {
			return err
		}
		if p.Tenant_id == nil || p.User_id == nil {
			return nil
		}
		i, ok := at[pair{*p.Tenant_id, *p.User_id}]
		if ok && p.Post_id != nil {
			k := pair{*p.Tenant_id, *p.Post_id}
			if _, dup := pat[k]; !dup {
				pat[k] = loc{i, len(out[i].Posts)}
				pkeys = append(pkeys, k)
			}
		}
		if ok {
			out[i].Posts = append(out[i].Posts, p)
		}
		return nil
	}, jsonPairs(keys))
	if err != nil {
		return nil, err
	}
	err = h.scan(ctx, qTComments, 4, func(c []any) (err error) {
		var m g.TenantCommentRow
		if m.Tenant_id, err = oi64(c[0]); err != nil {
			return err
		}
		if m.Comment_id, err = oi64(c[1]); err != nil {
			return err
		}
		if m.Post_id, err = oi64(c[2]); err != nil {
			return err
		}
		if m.Body, err = ostr(c[3]); err != nil {
			return err
		}
		if m.Tenant_id != nil && m.Post_id != nil {
			if l, ok := pat[pair{*m.Tenant_id, *m.Post_id}]; ok {
				p := &out[l.u].Posts[l.p]
				p.Comments = append(p.Comments, m)
			}
		}
		return nil
	}, jsonPairs(pkeys))
	return out, err
}

func summary(r sql.Result, err error) ([]g.WriteSummary, error) {
	if err != nil {
		return nil, err
	}
	n, err := r.RowsAffected()
	if err != nil {
		return nil, err
	}
	id, err := r.LastInsertId()
	return []g.WriteSummary{{Changes: n, LastInsertRowid: id}}, err
}

func (h *handDB) create(ctx context.Context, email, name string) ([]g.WriteSummary, error) {
	st, err := h.stmt(qCreate)
	if err != nil {
		return nil, err
	}
	return summary(st.ExecContext(ctx, email, name))
}

func (h *handDB) createMany(ctx context.Context, rows []NewUser) ([]g.WriteSummary, error) {
	type rec struct {
		Email string `json:"email"`
		Name  string `json:"name"`
	}
	recs := make([]rec, len(rows))
	for i, r := range rows {
		recs[i] = rec(r)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(recs); err != nil {
		return nil, err
	}
	st, err := h.stmt(qMany)
	if err != nil {
		return nil, err
	}
	return summary(st.ExecContext(ctx, strings.TrimSuffix(buf.String(), "\n")))
}

func (h *handDB) nestedCreate(ctx context.Context, email, name, title string) ([][]g.WriteSummary, error) {
	tx, err := h.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var id int64
	if err := tx.QueryRowContext(ctx, qCreateRet, email, name).Scan(&id); err != nil {
		return nil, err
	}
	s, err := summary(tx.ExecContext(ctx, qPostIns, id, title))
	if err != nil {
		return nil, err
	}
	return [][]g.WriteSummary{s}, tx.Commit()
}

var splitCases = []string{"findAll", "findUnique", "nestedFindAll", "nestedRelations", "compositeRelations", "create", "createMany", "nestedCreate"}

var seq int

func fresh() string { seq++; return "split" + strconv.Itoa(seq) + "@x.test" }

func freshMany(base string) []NewUser {
	out := make([]NewUser, 10)
	for i := range out {
		out[i] = NewUser{Email: base + strconv.Itoa(i), Name: "Many " + strconv.Itoa(i)}
	}
	return out
}

type opFn func(ctx context.Context, email string, many []NewUser) (any, error)

func nativeFn(cs string) opFn {
	switch cs {
	case "findAll":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return findAll(c) }
	case "findUnique":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return findUnique(c, "user1@example.com") }
	case "nestedFindAll":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return nestedFindAll(c) }
	case "nestedRelations":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return nestedRelations(c) }
	case "compositeRelations":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return compositeRelations(c) }
	case "create":
		return func(c context.Context, e string, _ []NewUser) (any, error) { return create(c, e, "New User") }
	case "createMany":
		return func(c context.Context, _ string, m []NewUser) (any, error) { return createMany(c, m) }
	}
	return func(c context.Context, e string, _ []NewUser) (any, error) {
		var out any
		err := rt.WithAmbientTransaction(c, func(tx context.Context) (err error) {
			out, err = nestedCreate(tx, e, "New User", "Title")
			return err
		})
		return out, err
	}
}

func handFn(cs string, h *handDB) opFn {
	switch cs {
	case "findAll":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return h.users(c, qUsers) }
	case "findUnique":
		return func(c context.Context, _ string, _ []NewUser) (any, error) {
			return h.users(c, qUnique, "user1@example.com")
		}
	case "nestedFindAll":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return h.nestedFindAll(c) }
	case "nestedRelations":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return h.nestedRelations(c) }
	case "compositeRelations":
		return func(c context.Context, _ string, _ []NewUser) (any, error) { return h.compositeRelations(c) }
	case "create":
		return func(c context.Context, e string, _ []NewUser) (any, error) { return h.create(c, e, "New User") }
	case "createMany":
		return func(c context.Context, _ string, m []NewUser) (any, error) { return h.createMany(c, m) }
	}
	return func(c context.Context, e string, _ []NewUser) (any, error) {
		return h.nestedCreate(c, e, "New User", "Title")
	}
}

func TestSplitSameWork(t *testing.T) {
	db, d := newStubDB()
	d.record = true
	ctx := rt.BindLeafTransport(rt.ContextForDB(db), benchDialect)
	h := newHand(db)
	for _, cs := range splitCases {
		d.rec = nil
		nv, err := nativeFn(cs)(ctx, "a@x", freshMany("m"))
		if err != nil {
			t.Fatalf("%s native: %v", cs, err)
		}
		nrec := d.rec
		d.rec = nil
		hv, err := handFn(cs, h)(context.Background(), "a@x", freshMany("m"))
		if err != nil {
			t.Fatalf("%s hand: %v", cs, err)
		}
		if cs == "nestedCreate" { // BEGIN / COMMIT は手書きでは driver の Tx（文でなく呼び出し）
			body := nrec[:0:0]
			for _, r := range nrec {
				if !txControl.MatchString(r) {
					body = append(body, r)
				}
			}
			nrec = body
		}
		if !reflect.DeepEqual(nrec, d.rec) {
			t.Errorf("%s: 文か引数が違う\nnative %.300v\nhand   %.300v", cs, nrec, d.rec)
		}
		if !reflect.DeepEqual(nv, hv) {
			a, _ := json.Marshal(nv)
			b, _ := json.Marshal(hv)
			t.Errorf("%s: 結果が違う\nnative %.300s\nhand   %.300s", cs, a, b)
		}
	}
}

func cpuNs() int64 {
	var u syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &u)
	return u.Utime.Nano() + u.Stime.Nano()
}

func timed(n int, ctx context.Context, f opFn) [4]float64 {
	emails, many := make([]string, n), make([][]NewUser, n)
	for i := range emails {
		emails[i] = fresh()
		many[i] = freshMany(emails[i])
	}
	var m0, m1 runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&m0)
	c0, t0 := cpuNs(), time.Now()
	for i := 0; i < n; i++ {
		if _, err := f(ctx, emails[i], many[i]); err != nil {
			panic(err)
		}
	}
	w, c := time.Since(t0), cpuNs()-c0
	runtime.ReadMemStats(&m1)
	d := float64(n)
	return [4]float64{float64(w.Nanoseconds()) / d, float64(c) / d, float64(m1.Mallocs-m0.Mallocs) / d, float64(m1.TotalAlloc-m0.TotalAlloc) / d}
}

var perCase = map[string]int{"findAll": 2000, "findUnique": 10000, "nestedFindAll": 300, "nestedRelations": 30, "compositeRelations": 30, "create": 10000, "createMany": 3000, "nestedCreate": 3000}

func openLayer(tb testing.TB, layer string) (*sql.DB, func()) {
	if layer != "sqlite" {
		db, _ := newStubDB()
		return db, func() {}
	}
	db, err := openSeeded()
	if err != nil {
		tb.Fatal(err)
	}
	doc, err := setup.Load(benchDialect)
	if err != nil {
		tb.Fatal(err)
	}
	return db, func() {
		if err := reseed(db, doc); err != nil {
			tb.Fatal(err)
		}
	}
}

func TestSplitMeasure(t *testing.T) {
	layer := os.Getenv("SPLIT_LAYER")
	if layer == "" {
		t.Skip("SPLIT_LAYER")
	}
	rounds := 10
	fmt.Println("lib,lang,layer,case,surface,round,wall_ns,cpu_ns,allocs,bytes")
	db, reset := openLayer(t, layer)
	defer db.Close()
	ctx := rt.BindLeafTransport(rt.ContextForDB(db), benchDialect)
	h := newHand(db)
	for _, cs := range splitCases {
		reset()
		n := perCase[cs]
		if layer == "sqlite" && n > 1000 {
			n = 1000
		}
		type sf struct {
			name string
			ctx  context.Context
			f    opFn
		}
		ops := []sf{{"native", ctx, nativeFn(cs)}, {"hand", context.Background(), handFn(cs, h)}}
		for _, o := range ops {
			timed(max(n/4, 5), o.ctx, o.f)
		}
		for r := 0; r < rounds; r++ {
			for k := range ops {
				o := ops[(k+r)%2]
				s := timed(n, o.ctx, o.f)
				fmt.Printf("litedbmodel,go,%s,%s,%s,%d,%.1f,%.1f,%.2f,%.1f\n", layer, cs, o.name, r, s[0], s[1], s[2], s[3])
			}
		}
	}
}

func BenchmarkSplitNative(b *testing.B) {
	db, _ := newStubDB()
	ctx := rt.BindLeafTransport(rt.ContextForDB(db), benchDialect)
	for _, cs := range splitCases {
		f := nativeFn(cs)
		m := freshMany("m")
		b.Run(cs, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if _, err := f(ctx, "a@x", m); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
