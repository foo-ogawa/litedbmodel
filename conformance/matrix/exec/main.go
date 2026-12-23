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
	Do     string `json:"do"`
	SQL    string `json:"sql"`
	Call   int    `json:"call"`
	End    string `json:"end"`
	Steps  []step `json:"steps"`
	Calls  []step `json:"calls"`
	Field  string `json:"field"`
	Column string `json:"column"`
}
type scenario struct {
	N       int      `json:"n"`
	Except  []string `json:"except"`
	MaxPool *int     `json:"maxPool"`
	Steps   []step   `json:"steps"`
}
type dialectPlan struct {
	DDL   []string   `json:"ddl"`
	Reset []string   `json:"reset"`
	Cases []scenario `json:"cases"`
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
}
type escaped struct {
	got    []any
	failed error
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
		case "tx":
			got = append(got, d.tx(exec, s))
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
func server(dialect string, maxPool *int) (*db, func()) {
	cfg, factory := config(dialect, maxPool)
	built, err := rt.BuildRoutingConfig([]rt.ConnectionSetup{{Config: cfg, PoolFactory: factory}}, rt.StickyOptions{})
	must(err)
	return &db{dialect: dialect, exec: rt.ContextForRouting(built.Routing, nil)}, func() { _ = built.Close() }
}

// open は、DB を開く。SQLite の時だけ、ここで表を作る。
func open(dialect string, ddl []string) *sql.DB {
	var raw *sql.DB
	var err error
	cfg, _ := config(dialect, nil)
	switch dialect {
	case "sqlite":
		raw, err = rt.OpenSqlite("file::memory:", rt.SqliteOptions{MaxOpenConns: 1})
	case "postgres":
		raw, err = rt.OpenPostgres(fmt.Sprintf("postgres://%s:%s@%s:%d/%s?sslmode=disable", cfg.User, cfg.Password, cfg.Host, cfg.Port, cfg.Database))
	default:
		raw, err = rt.OpenMysql(fmt.Sprintf("%s:%s@tcp(%s:%d)/%s", cfg.User, cfg.Password, cfg.Host, cfg.Port, cfg.Database))
	}
	must(err)
	if dialect != "sqlite" {
		return raw
	}
	for _, s := range ddl {
		if _, err := raw.Exec(s); err != nil {
			must(fmt.Errorf("%s: %w", s, err))
		}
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
			for _, s := range p.Reset {
				_, err := rt.Run(main.exec, s, nil, rt.StatementIntent{Write: true})
				must(err)
			}
			own, closeOwn := main, func() {}
			if c.MaxPool != nil && dialect != "sqlite" {
				own, closeOwn = server(dialect, c.MaxPool)
			}
			got, _ := own.steps(rt.BindLeafTransport(own.exec, dialect), own.exec, c.Steps, false)
			write(object{"dialect": dialect, "case": c.N, "got": got})
			closeOwn()
		}
		shut()
		_ = pool.Close()
	}
}
