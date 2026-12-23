// Go の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。
// 生成コードの呼び出し（calls）は、build.ts が手順から書き出す。
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"runtime"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
	_ "modernc.org/sqlite"
)

type step struct {
	Do         string `json:"do"`
	SQL        string `json:"sql"`
	Call       int    `json:"call"`
	End        string `json:"end"`
	Connection string `json:"connection"`
	Refuse     string `json:"refuse"`
	Steps      []step `json:"steps"`
	Calls      []step `json:"calls"`
	Field      string `json:"field"`
	Column     string `json:"column"`
}
type scenario struct {
	N       int      `json:"n"`
	Except  []string `json:"except"`
	MaxPool *int     `json:"maxPool"`
	Routes  bool     `json:"routes"`
	Plain   bool     `json:"plain"`
	Steps   []step   `json:"steps"`
}
type dialectPlan struct {
	DDL   []string   `json:"ddl"`
	Reset []string   `json:"reset"`
	Cases []scenario `json:"cases"`
	Site  string     `json:"site"`
}
type object = map[string]any

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(3)
	}
}
func write(line object) {
	b, err := json.Marshal(line)
	must(err)
	fmt.Println(string(b))
}

// show は、生成コードが返した値を、型が分かる JSON の形にする。
func show(v reflect.Value) any {
	switch v.Kind() {
	case reflect.Invalid:
		return nil
	case reflect.Pointer, reflect.Interface:
		if v.IsNil() {
			return nil
		}
		return show(v.Elem())
	case reflect.Int64, reflect.Int:
		return object{"i": strconv.FormatInt(v.Int(), 10)}
	case reflect.Float64:
		return object{"f": strconv.FormatFloat(v.Float(), 'g', -1, 64)}
	case reflect.String:
		return v.String()
	case reflect.Bool:
		return v.Bool()
	case reflect.Slice:
		out := make([]any, v.Len())
		for i := range out {
			out[i] = show(v.Index(i))
		}
		return out
	case reflect.Struct:
		o := object{}
		for i := 0; i < v.NumField(); i++ {
			o[names[v.Type().String()+"."+v.Type().Field(i).Name]] = show(v.Field(i))
		}
		return object{"o": o}
	}
	return object{"type": v.Type().String()}
}

// rowsOf は、手で書いた読み取り（query の手順）の結果。列は、整数か文字列。
func rowsOf(rows []wire.WireValue) any {
	out := []any{}
	for _, r := range rows {
		o := object{}
		for _, f := range r.AsRow().Got.Entries() {
			if n := f.Val.IntOrNil(); n != nil {
				o[f.Key] = show(reflect.ValueOf(n))
			} else {
				o[f.Key] = f.Val.StringOrNil()
			}
		}
		out = append(out, object{"o": o})
	}
	return out
}

func failure(err error) object {
	e := object{"name": fmt.Sprintf("%T", err), "code": fmt.Sprintf("%T", err), "message": err.Error()}
	var b *wire.BehaviorError
	if errors.As(err, &b) {
		e["code"] = b.Code
	}
	if f := rt.SqlFailureOf(err); f != nil {
		e["kind"] = string(f.Kind)
		if f.Constraint != "" {
			e["constraint"] = string(f.Constraint)
		}
	}
	return object{"e": e}
}
func attempt(f func() (any, error)) any {
	v, err := f()
	if err != nil {
		return failure(err)
	}
	return object{"v": show(reflect.ValueOf(v))}
}

// share は、1 行目の子を書き換えて、2 行目の子を読む。
func share(rows reflect.Value, s step) any {
	cell := func(row int) reflect.Value {
		child := reflect.Indirect(rows.Index(row)).FieldByName(upper(s.Field))
		return reflect.Indirect(child).FieldByName(upper(s.Column))
	}
	changed := "changed"
	cell(0).Set(reflect.ValueOf(&changed))
	return cell(1).Interface()
}
func upper(s string) string { return strings.ToUpper(s[:1]) + s[1:] }

type db struct {
	dialect string
	exec    *rt.ExecutionContext
	late    context.Context
	own     *sql.DB
}

var errRollback = errors.New("rollback")

func (d *db) steps(ctx context.Context, exec *rt.ExecutionContext, list []step, inTx bool) ([]any, error) {
	got := []any{}
	table := calls[d.dialect]
	for i, s := range list {
		switch s.Do {
		case "sql":
			got = append(got, attempt(func() (any, error) {
				_, err := rt.Run(exec, s.SQL, nil, rt.StatementIntent{Write: true})
				return nil, err
			}))
		case "query":
			rows, err := rt.Execute(exec, s.SQL, nil, rt.StatementIntent{})
			if err != nil {
				got = append(got, failure(err))
			} else {
				got = append(got, object{"v": rowsOf(rows)})
			}
		case "share":
			got = append(got, attempt(func() (any, error) {
				v, err := table[s.Call](ctx)
				if err != nil {
					return nil, err
				}
				return share(reflect.ValueOf(v), s), nil
			}))
		case "together":
			out := make([]any, len(s.Calls))
			var wg sync.WaitGroup
			for j, c := range s.Calls {
				wg.Add(1)
				go func() {
					defer wg.Done()
					out[j] = attempt(func() (any, error) { return table[c.Call](ctx) })
				}()
			}
			wg.Wait()
			got = append(got, out)
		case "after":
			got = append(got, attempt(func() (any, error) { return table[s.Call](d.late) }))
		case "watch":
			sees := []string{}
			stop := rt.RegisterMiddleware(context.Background(), rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
				word := strings.ToUpper(strings.Fields(sql)[0])
				sees = append(sees, word)
				if word == s.Refuse {
					return nil, errors.New("refused")
				}
				return next(sql, args)
			}}).Descriptor())
			inner, _ := d.steps(ctx, exec, s.Steps, false)
			stop()
			got = append(got, object{"steps": inner, "sees": sees})
		case "tx":
			got = append(got, d.tx(exec, s))
		case "ownTx":
			own, err := d.own.Begin()
			must(err)
			inside := rt.ContextForDB(own)
			inner, _ := d.steps(rt.BindLeafTransport(inside, d.dialect), inside, s.Steps, false)
			end := own.Commit
			if s.End == "rollback" {
				end = own.Rollback
			}
			out := attempt(func() (any, error) { return nil, end() }).(object)
			out["steps"] = inner
			got = append(got, out)
		default:
			v, err := table[s.Call](ctx)
			got = append(got, attempt(func() (any, error) { return v, err }))
			if inTx && err != nil && i == len(list)-1 {
				return got, err
			}
		}
	}
	return got, nil
}

func (d *db) tx(exec *rt.ExecutionContext, s step) object {
	var inner []any
	if s.Connection != "" {
		exec = exec.WithConnectionName(s.Connection)
	}
	_, err := rt.Transaction(exec, d.dialect, rt.DefaultTransactionOptions(), func(tx *rt.ExecutionContext) (any, error) {
		ctx := rt.BindLeafTransport(tx, d.dialect)
		d.late = ctx
		got, err := d.steps(ctx, tx, s.Steps, true)
		inner = got
		if err == nil && s.End == "rollback" {
			err = errRollback
		}
		return nil, err
	})
	out := object{"steps": inner, "v": nil}
	if err != nil && !errors.Is(err, errRollback) {
		out = failure(err)
		out["steps"] = inner
	}
	return out
}

func config(dialect string, maxPool *int) (rt.ConnectionConfig, rt.PoolFactory) {
	if dialect == "postgres" {
		port, _ := strconv.Atoi(env("TEST_DB_PORT", "5433"))
		return rt.ConnectionConfig{Driver: dialect, Host: env("TEST_DB_HOST", "localhost"), Port: port, User: env("TEST_DB_USER", "testuser"), Password: env("TEST_DB_PASSWORD", "testpass"), Database: env("TEST_DB_NAME", "testdb"), MaxPool: maxPool}, rt.PgPoolFactory()
	}
	port, _ := strconv.Atoi(env("TEST_MYSQL_PORT", "3307"))
	return rt.ConnectionConfig{Driver: dialect, Host: env("TEST_MYSQL_HOST", "127.0.0.1"), Port: port, User: env("TEST_MYSQL_USER", "testuser"), Password: env("TEST_MYSQL_PASSWORD", "testpass"), Database: env("TEST_MYSQL_DB", "testdb"), MaxPool: maxPool}, rt.MysqlPoolFactory()
}
func built(cfg rt.ConnectionConfig, factory rt.PoolFactory) rt.BuiltRouting {
	b, err := rt.BuildRoutingConfig([]rt.ConnectionSetup{{Config: cfg, PoolFactory: factory}}, rt.StickyOptions{})
	must(err)
	return b
}
func server(dialect string, maxPool *int) (*db, func()) {
	b := built(config(dialect, maxPool))
	return &db{dialect: dialect, exec: rt.ContextForRouting(b.Routing, nil)}, func() { _ = b.Close() }
}

// routes は、4 つの DB を、既定と main の、読み取り用と書き込み用にする。
func routes(dialect string, site string) (*db, func()) {
	sites := []string{"dr", "dw", "mr", "mw"}
	pools := make([]rt.Pool, len(sites))
	closers := []func(){}
	if dialect == "sqlite" {
		folder, err := os.MkdirTemp("", "confm")
		must(err)
		closers = append(closers, func() { _ = os.RemoveAll(folder) })
		for i, s := range sites {
			raw, err := sql.Open("sqlite", folder+"/"+s)
			must(err)
			raw.SetMaxOpenConns(1)
			_, err = raw.Exec(site)
			must(err)
			for _, other := range sites {
				_, err = raw.Exec("ATTACH '" + folder + "/" + other + "' AS confm_" + other)
				must(err)
			}
			pools[i] = rt.NewSQLDBPool(raw, 0)
			closers = append(closers, func() { _ = raw.Close() })
		}
	} else {
		for i, s := range sites {
			cfg, factory := config(dialect, nil)
			if dialect == "postgres" {
				cfg.SearchPath = "confm_" + s
			} else {
				cfg.Database = "scp_confm_" + s
			}
			b := built(cfg, factory)
			pair, err := b.Routing.Registry.PairFor("")
			must(err)
			pools[i] = pair.Writer
			closers = append(closers, func() { _ = b.Close() })
		}
	}
	registry, err := rt.RegistryFromDefault(rt.ReaderWriterPools{Reader: pools[0], Writer: pools[1]}).Add("main", rt.ReaderWriterPools{Reader: pools[2], Writer: pools[3]}).Build()
	must(err)
	return &db{dialect: dialect, exec: rt.ContextForRouting(rt.RoutingConfig{Registry: registry, Sticky: rt.NewWriterStickyClock(rt.StickyOptions{})}, nil)}, func() {
		slices.Reverse(closers)
		for _, c := range closers {
			c()
		}
	}
}

func dsn(dialect string) string {
	cfg, _ := config(dialect, nil)
	if dialect == "postgres" {
		return fmt.Sprintf("postgres://%s:%s@%s:%d/%s?sslmode=disable", cfg.User, cfg.Password, cfg.Host, cfg.Port, cfg.Database)
	}
	return fmt.Sprintf("%s:%s@tcp(%s:%d)/%s", cfg.User, cfg.Password, cfg.Host, cfg.Port, cfg.Database)
}

// plain は、利用者が普通に開いた *sql.DB。
func plain(dialect string, ddl []string) (*db, func()) {
	name, at := map[string]string{"sqlite": "sqlite", "postgres": "pgx", "mysql": "mysql"}[dialect], ":memory:"
	if dialect != "sqlite" {
		at = dsn(dialect)
	}
	raw, err := sql.Open(name, at)
	must(err)
	if dialect == "sqlite" {
		raw.SetMaxOpenConns(1)
		fill(raw, ddl)
	}
	return &db{dialect: dialect, exec: rt.ContextForDB(raw), own: raw}, func() { _ = raw.Close() }
}
func fill(raw *sql.DB, ddl []string) {
	for _, s := range ddl {
		if _, err := raw.Exec(s); err != nil {
			must(fmt.Errorf("%s: %w", s, err))
		}
	}
}

// open は、DB を開く。SQLite の時だけ、ここで表を作る。
func open(dialect string, ddl []string) *sql.DB {
	var raw *sql.DB
	var err error
	switch dialect {
	case "sqlite":
		raw, err = rt.OpenSqlite("file::memory:", rt.SqliteOptions{MaxOpenConns: 1})
	case "postgres":
		raw, err = rt.OpenPostgres(dsn(dialect))
	default:
		raw, err = rt.OpenMysql(dsn(dialect))
	}
	must(err)
	if dialect == "sqlite" {
		fill(raw, ddl)
	}
	return raw
}

func driver(path string) string {
	info, _ := debug.ReadBuildInfo()
	for _, d := range info.Deps {
		if d.Path == path {
			return path + " " + d.Version
		}
	}
	return path
}

func main() {
	raw, err := os.ReadFile(os.Args[1] + "/plan.json")
	must(err)
	plan := map[string]dialectPlan{}
	must(json.Unmarshal(raw, &plan))
	drivers := map[string]string{"sqlite": "modernc.org/sqlite", "postgres": "github.com/jackc/pgx/v5", "mysql": "github.com/go-sql-driver/mysql"}
	for _, dialect := range []string{"sqlite", "postgres", "mysql"} {
		p := plan[dialect]
		pool := open(dialect, p.DDL)
		main, shut := &db{dialect: dialect, exec: rt.ContextForDB(pool)}, func() {}
		if dialect != "sqlite" {
			main, shut = server(dialect, nil)
		}
		var version string
		if dialect == "sqlite" {
			must(pool.QueryRow("SELECT sqlite_version()").Scan(&version))
		} else {
			must(pool.QueryRow("SELECT version()").Scan(&version))
		}
		write(object{"dialect": dialect, "driver": driver(drivers[dialect]), "db": version, "runtime": runtime.Version()})
		for _, c := range p.Cases {
			if slices.Contains(c.Except, "go") {
				continue
			}
			own, closeOwn := main, func() {}
			switch {
			case c.Plain:
				own, closeOwn = plain(dialect, p.DDL)
			case c.Routes:
				own, closeOwn = routes(dialect, p.Site)
			case c.MaxPool != nil && dialect != "sqlite":
				own, closeOwn = server(dialect, c.MaxPool)
			}
			reset := main.exec
			if c.Plain {
				reset = own.exec
			}
			for _, s := range p.Reset {
				_, err := rt.Run(reset, s, nil, rt.StatementIntent{Write: true})
				must(err)
			}
			got, _ := own.steps(rt.BindLeafTransport(own.exec, dialect), own.exec, c.Steps, false)
			write(object{"dialect": dialect, "case": c.N, "got": got})
			closeOwn()
		}
		shut()
		_ = pool.Close()
	}
}
