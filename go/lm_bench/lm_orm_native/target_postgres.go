//go:build bench_postgres

// The postgres target's generated module, bound to the SAME `op()` switch (#156). The SQL is baked per
// dialect, so each target is its OWN package (bc names it after the declaring class) and the cell
// selects one AT BUILD TIME — a `-tags bench_postgres` binary can only ever run postgres. The aliases below are
// direct function values: the call in `op()` resolves statically, with no lookup at run time.
package main

import (
	"context"

	g "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchpostgres"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/setup"
)

const benchDialect = "postgres"

var (
	findAll            = g.FindAll
	filterPaginateSort = g.FilterPaginateSort
	findFirst          = g.FindFirst
	findUnique         = g.FindUnique
	nestedFindAll      = g.NestedFindAll
	nestedFindFirst    = g.NestedFindFirst
	nestedFindUnique   = g.NestedFindUnique
	nestedRelations    = g.NestedRelations
	compositeRelations = g.CompositeRelations
	create             = g.Create
	update             = g.Update
	upsert             = g.Upsert
	createUser         = g.CreateUser
	upsertUser         = g.UpsertUser
	createPost         = g.CreatePost
	updateUser         = g.UpdateUser
	retitlePosts       = g.RetitlePosts
	removeUser         = g.RemoveUser
)

// PostgreSQL's batch writes take one list per column.

func columns(rows []setup.Values, names ...string) [][]*string {
	out := make([][]*string, len(names))
	for c, name := range names {
		out[c] = make([]*string, len(rows))
		for i, r := range rows {
			v := r.Str(name)
			out[c][i] = &v
		}
	}
	return out
}

func createMany(ctx context.Context, rows []setup.Values) (g.WriteSummary, error) {
	cols := columns(rows, "email", "name")
	return g.CreateMany(ctx, cols[0], cols[1])
}

func upsertMany(ctx context.Context, rows []setup.Values) (g.WriteSummary, error) {
	cols := columns(rows, "email", "name")
	return g.UpsertMany(ctx, cols[0], cols[1])
}

func updateMany(ctx context.Context, rows []setup.Values) (g.WriteSummary, error) {
	ids := make([]int64, len(rows))
	for i, r := range rows {
		ids[i] = r.Int("id")
	}
	return g.UpdateMany(ctx, ids, columns(rows, "name")[0])
}
