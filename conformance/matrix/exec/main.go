// Go の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。
// 生成コードの呼び出し（calls）は、build.ts が手順から書き出す。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strconv"
	"strings"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

type step struct {
	Do    string `json:"do"`
	SQL   string `json:"sql"`
	Call  int    `json:"call"`
	Steps []step `json:"steps"`
}
type scenario struct {
	N     int    `json:"n"`
	Steps []step `json:"steps"`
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
func show(ctx context.Context, v reflect.Value) any {
	switch v.Kind() {
	case reflect.Invalid:
		return nil
	case reflect.Pointer, reflect.Interface:
		if v.IsNil() {
			return nil
		}
		return show(ctx, v.Elem())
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
			out[i] = show(ctx, v.Index(i))
		}
		return out
	case reflect.Struct:
		if v.NumField() == 0 { // 書き込みの結果は、何も持たない。
			return nil
		}
		o := object{}
		for i := 0; i < v.NumField(); i++ {
			f := v.Type().Field(i)
			if f.Anonymous || !f.IsExported() { // RowGroup など、行の値でない欄。
				continue
			}
			name, ok := names[v.Type().String()+"."+f.Name]
			if !ok { // モデルの欄は、列の名前の先頭を大文字にした名前。
				name = lowerFirst(f.Name)
			}
			o[name] = show(ctx, v.Field(i))
		}
		// 関連は、読み込みのメソッド（今の版の生成コード）。
		row := reflect.New(v.Type())
		row.Elem().Set(v)
		for i := 0; i < row.NumMethod(); i++ {
			m := row.Method(i)
			if t := m.Type(); t.NumIn() == 1 && t.NumOut() == 2 && t.In(0) == reflect.TypeOf((*context.Context)(nil)).Elem() {
				out := m.Call([]reflect.Value{reflect.ValueOf(ctx)})
				if err, _ := out[1].Interface().(error); err != nil {
					o[lowerFirst(row.Type().Method(i).Name)] = failure(err)
				} else {
					o[lowerFirst(row.Type().Method(i).Name)] = show(ctx, out[0])
				}
			}
		}
		return object{"o": o}
	}
	return object{"type": v.Type().String()}
}

// columnsOf は、手で書いた読み取りの 1 行。列は、整数か文字列。
func columnsOf(r map[string]any) object {
	o := object{}
	for k, v := range r {
		switch x := v.(type) {
		case int64:
			o[k] = show(context.Background(), reflect.ValueOf(x))
		case float64:
			if x == float64(int64(x)) {
				o[k] = show(context.Background(), reflect.ValueOf(int64(x)))
			} else {
				o[k] = nil
			}
		case string:
			o[k] = x
		default:
			o[k] = nil
		}
	}
	return o
}

// classify は、失敗の種類を書き足す。
func classify(err error, e object) {
	var f *rt.SqlFailure
	if errors.As(err, &f) {
		e["kind"] = string(f.Kind)
	}
}

// rowsOf は、手で書いた読み取り（query の手順）の結果。列は、整数か文字列。
func rowsOf(rows []map[string]any) any {
	out := []any{}
	for _, r := range rows {
		out = append(out, object{"o": columnsOf(r)})
	}
	return out
}

func failure(err error) object {
	e := object{"name": fmt.Sprintf("%T", err), "code": fmt.Sprintf("%T", err), "message": err.Error()}
	var b *wire.BehaviorError
	if errors.As(err, &b) {
		e["code"] = b.Code
	}
	classify(err, e)
	return object{"e": e}
}
func attempt(ctx context.Context, f func() (any, error)) any {
	v, err := f()
	if err != nil {
		return failure(err)
	}
	return object{"v": show(ctx, reflect.ValueOf(v))}
}

func lowerFirst(s string) string { return strings.ToLower(s[:1]) + s[1:] }

func steps(ctx context.Context, dialect string, list []step, inTx bool) ([]any, error) {
	got := []any{}
	table := calls[dialect]
	for i, s := range list {
		switch s.Do {
		case "query":
			rows, err := rt.DBModel.Query(ctx, s.SQL, nil)
			if err != nil {
				got = append(got, failure(err))
			} else {
				got = append(got, object{"v": rowsOf(rows)})
			}
		case "tx":
			got = append(got, tx(ctx, dialect, s))
		default:
			v, err := table[s.Call](ctx)
			got = append(got, attempt(ctx, func() (any, error) { return v, err }))
			if inTx && err != nil && i == len(list)-1 {
				return got, err
			}
		}
	}
	return got, nil
}

func tx(ctx context.Context, dialect string, s step) object {
	var inner []any
	err := rt.DBModel.Transaction(ctx, func(txCtx context.Context) error {
		got, err := steps(txCtx, dialect, s.Steps, true)
		inner = got
		return err
	})
	out := object{"steps": inner, "v": nil}
	if err != nil {
		out = failure(err)
		out["steps"] = inner
	}
	return out
}

func config(dialect string) rt.DBConfig {
	if dialect == "sqlite" {
		// memory の DB は接続ごとに別なので、1 本だけにする。
		return rt.DBConfig{Driver: dialect, Database: "file::memory:", Max: ptr(1)}
	}
	if dialect == "postgres" {
		port, _ := strconv.Atoi(env("TEST_DB_PORT", "5433"))
		return rt.DBConfig{Driver: dialect, Host: env("TEST_DB_HOST", "localhost"), Port: port, User: env("TEST_DB_USER", "testuser"), Password: env("TEST_DB_PASSWORD", "testpass"), Database: env("TEST_DB_NAME", "testdb")}
	}
	port, _ := strconv.Atoi(env("TEST_MYSQL_PORT", "3307"))
	return rt.DBConfig{Driver: dialect, Host: env("TEST_MYSQL_HOST", "127.0.0.1"), Port: port, User: env("TEST_MYSQL_USER", "testuser"), Password: env("TEST_MYSQL_PASSWORD", "testpass"), Database: env("TEST_MYSQL_DB", "testdb")}
}

func request(fn func(ctx context.Context)) {
	must(rt.Middleware.Run(context.Background(), func(ctx context.Context) error {
		fn(ctx)
		return nil
	}))
}

func main() {
	raw, err := os.ReadFile(os.Args[1] + "/plan.json")
	must(err)
	plan := map[string]dialectPlan{}
	must(json.Unmarshal(raw, &plan))
	for _, dialect := range []string{"sqlite", "postgres", "mysql"} {
		p := plan[dialect]
		must(rt.DBModel.SetConfig(config(dialect), rt.DBConfigOptions{}))
		if dialect == "sqlite" {
			request(func(ctx context.Context) {
				for _, s := range p.DDL {
					_, err := rt.RunSQL(ctx, s, nil, nil)
					must(err)
				}
			})
		}
		for _, c := range p.Cases {
			request(func(ctx context.Context) {
				for _, s := range p.Reset {
					_, err := rt.RunSQL(ctx, s, nil, nil)
					must(err)
				}
			})
			got := []any{}
			request(func(ctx context.Context) {
				done, _ := steps(ctx, dialect, c.Steps, false)
				got = done
			})
			write(object{"dialect": dialect, "case": c.N, "got": got})
		}
	}
}
