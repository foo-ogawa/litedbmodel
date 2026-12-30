//go:build bench_many

// Command many is the Go cell of the bench of many rows (benchmark/many/run.sh), against PostgreSQL.
//
//	many check <rows>
//	many time <side> <op> <rows> <set> <reps>    go,<side>,<op>,<rows>,<set>,<us>,<bytes>,<allocs>,<gcs>
//	many peak <side> <op> <rows>                 go,<side>,<op>,<rows>,<the most memory of the process, kB>
//
// `gen` is generated for a run (benchmark/many/gen.ts) and not committed.
package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	gen "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/many/gen"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/setup"
)

// @implements BENCH-1
type read func(ctx context.Context, n int64) (any, error)

// @implements BENCH-1
const (
	narrowSQL = "SELECT id, group_id, title, note FROM rows_bench ORDER BY id ASC LIMIT $1"
	wideSQL   = "SELECT id, group_id, title, note, big, body, amount, score, flag, at FROM rows_bench ORDER BY id ASC LIMIT $1"
)

// @implements BENCH-1
func query[T any](ctx context.Context, db *sql.DB, text string, n int64, scan func(*sql.Rows, *T) error) ([]T, error) {
	rows, err := db.QueryContext(ctx, text, n)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []T
	for rows.Next() {
		out = append(out, *new(T))
		if err := scan(rows, &out[len(out)-1]); err != nil {
			return nil, err
		}
	}
	return out, rows.Err()
}

// @implements BENCH-1
func scanNarrow(r *sql.Rows, x *gen.Narrow) error {
	return r.Scan(&x.Id, &x.Group_id, &x.Title, &x.Note)
}

// @implements BENCH-1
func scanWide(r *sql.Rows, x *gen.Wide) error {
	var at time.Time
	if err := r.Scan(&x.Id, &x.Group_id, &x.Title, &x.Note, &x.Big, &x.Body, &x.Amount, &x.Score, &x.Flag, &at); err != nil {
		return err
	}
	text := at.Format(time.DateTime)
	x.At = &text
	return nil
}

// @implements BENCH-1
func sides(db *sql.DB) map[string]read {
	return map[string]read{
		"hand narrow":      func(ctx context.Context, n int64) (any, error) { return query(ctx, db, narrowSQL, n, scanNarrow) },
		"hand wide":        func(ctx context.Context, n int64) (any, error) { return query(ctx, db, wideSQL, n, scanWide) },
		"generated narrow": func(ctx context.Context, n int64) (any, error) { return gen.NarrowBehavior(ctx, n) },
		"generated wide":   func(ctx context.Context, n int64) (any, error) { return gen.WideBehavior(ctx, n) },
	}
}

// run is one request: the read in a connection scope of its own.
// @implements BENCH-1
func run(db *sql.DB, of read, n int64) (out any) {
	err := rt.Middleware.Run(context.Background(), func(ctx context.Context) (err error) {
		out, err = of(rt.BindLeafTransport(rt.ContextForDBCtx(ctx, db), "postgres"), n)
		return err
	})
	if err != nil {
		panic(err)
	}
	return out
}

// @implements BENCH-1
func number(text string) int64 {
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil {
		panic(err)
	}
	return n
}

// sink keeps the rows of the last call, as an application holds them.
// @implements BENCH-1
var sink any

// @implements BENCH-1
func main() {
	db, err := rt.OpenPostgres(setup.PostgresDSN())
	if err != nil {
		panic(err)
	}
	defer db.Close()
	of := sides(db)
	if os.Args[1] == "check" {
		n := number(os.Args[2])
		for _, op := range []string{"narrow", "wide"} {
			if !reflect.DeepEqual(run(db, of["generated "+op], n), run(db, of["hand "+op], n)) {
				panic(op + ": the rows are not those of the hand-written function")
			}
			fmt.Printf("postgres generated %s: %d rows, those of the hand-written function\n", op, n)
		}
		return
	}
	side, op, n := os.Args[2], os.Args[3], number(os.Args[4])
	call := of[side+" "+op]
	if os.Args[1] == "peak" {
		for range 20 {
			sink = run(db, call, n)
		}
		status, err := os.ReadFile("/proc/self/status")
		if err != nil {
			panic(err)
		}
		for _, line := range strings.Split(string(status), "\n") {
			if strings.HasPrefix(line, "VmHWM") {
				fmt.Printf("go,%s,%s,%d,%s\n", side, op, n, strings.Fields(line)[1])
			}
		}
		return
	}
	set, reps := os.Args[5], number(os.Args[6])
	for range reps {
		sink = run(db, call, n)
	}
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	us := make([]float64, reps)
	for i := range us {
		start := time.Now()
		sink = run(db, call, n)
		us[i] = float64(time.Since(start).Nanoseconds()) / 1e3
	}
	runtime.ReadMemStats(&after)
	slices.Sort(us)
	per := uint64(reps)
	fmt.Printf("go,%s,%s,%d,%s,%.1f,%d,%d,%.2f\n", side, op, n, set, us[reps/2], (after.TotalAlloc-before.TotalAlloc)/per, (after.Mallocs-before.Mallocs)/per, float64(after.NumGC-before.NumGC)/float64(reps))
}
