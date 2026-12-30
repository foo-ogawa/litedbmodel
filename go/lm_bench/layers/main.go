//go:build bench_layers

// Command layers is the Go cell of the layered bench: it prints `go,<layer>,<op>,<side>,<ns>,<allocs>,<bytes>` lines.
package main

import (
	"cmp"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"reflect"
	"slices"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/layers/gen"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/layers/hand"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/layers/replay"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchpostgres/models"
)

// rounds is the number of times an operation is benchmarked; the median is reported.
// @implements BENCH-2
const rounds = 21

// @implements BENCH-2
type call = func(context.Context) (any, error)

// sink holds the last result, so that making it is not left out.
// @implements BENCH-2
var sink any

// @implements BENCH-2
func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// nested is what a call gave, with the rows of the relations it read under their parents, as the hand-written side has them.
// @implements BENCH-2
func nested(given any) any {
	switch g := given.(type) {
	case gen.Nested[models.User]:
		return under(g.Rows, (*models.User).Posts, func(posts []models.Post) any {
			return under(posts, (*models.Post).Comments, func(c []models.Comment) any { return c }, "Comments")
		}, "Posts")
	case gen.Nested[models.TenantUser]:
		return under(g.Rows, (*models.TenantUser).Posts, func(posts []models.TenantPost) any {
			return under(posts, (*models.TenantPost).Comments, func(c []models.TenantComment) any { return c }, "Comments")
		}, "Posts")
	}
	return given
}

// under is rows as records, each with the rows of its relation under name.
// @implements BENCH-2
func under[R, C any](rows []R, relation func(*R, context.Context) ([]C, error), then func([]C) any, name string) any {
	out := make([]map[string]any, len(rows))
	for i := range rows {
		if err := json.Unmarshal(must(json.Marshal(rows[i])), &out[i]); err != nil {
			panic(err)
		}
		if children := must(relation(&rows[i], context.Background())); len(children) > 0 {
			out[i][name] = then(children)
		} else {
			out[i][name] = nil // the hand-written side has no list
		}
	}
	return out
}

// plain is what a call gave, and the parameters it sent, as plain values.
// @implements BENCH-2
func plain(c call) (out [2]any) {
	raw := must(json.Marshal(nested(must(c(context.Background())))))
	if err := json.Unmarshal(raw, &out[0]); err != nil {
		panic(err)
	}
	out[1] = fmt.Sprint(replay.Sent)
	return out
}

// @implements BENCH-2
func nsPerOp(r testing.BenchmarkResult) float64 { return float64(r.T.Nanoseconds()) / float64(r.N) }

// @implements BENCH-2
func measure(c call) testing.BenchmarkResult {
	return testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for range b.N {
			sink = must(c(context.Background()))
		}
	})
}

// @implements BENCH-2
func main() {
	testing.Init()
	if err := flag.Set("test.benchtime", "10ms"); err != nil {
		panic(err)
	}
	for layer, sides := range [][2]map[string]call{{gen.Layer1(), hand.Layer1()}, {gen.Layer2(), hand.Layer2()}} {
		for _, op := range replay.Ops {
			if sides[0][op] == nil {
				continue
			}
			if a, b := plain(sides[0][op]), plain(sides[1][op]); !reflect.DeepEqual(a, b) {
				panic(fmt.Sprintf("layer %d %s: the two sides differ:\n%.2000v\n%.2000v", layer+1, op, a, b))
			}
			var results [2][]testing.BenchmarkResult
			for range rounds {
				for s, side := range sides {
					results[s] = append(results[s], measure(side[op]))
				}
			}
			for s, side := range []string{"generated", "hand"} {
				slices.SortFunc(results[s], func(a, b testing.BenchmarkResult) int { return cmp.Compare(nsPerOp(a), nsPerOp(b)) })
				median := results[s][rounds/2]
				fmt.Printf("go,%d,%s,%s,%.1f,%d,%d\n", layer+1, op, side, nsPerOp(median), median.AllocsPerOp(), median.AllocedBytesPerOp())
			}
		}
	}
}
