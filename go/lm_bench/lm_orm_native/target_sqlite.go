//go:build !bench_postgres && !bench_mysql

// The sqlite target's generated module, bound to the SAME `op()` switch (#156). The SQL is baked per
// dialect, so each target is its OWN package (bc names it after the declaring class) and the cell
// selects one AT BUILD TIME. sqlite is the DEFAULT target (no tag), so `go build ./...` stays green;
// `-tags bench_postgres` / `-tags bench_mysql` select the others. The aliases below are
// direct function values: the call in `op()` resolves statically, with no lookup at run time.
package main

import g "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchsqlite"

const benchDialect = "sqlite"

type (
	WriteSummary     = g.WriteSummary
	CreateManyRecord = g.CreateManyRecord
	UpsertManyRecord = g.UpsertManyRecord
	UpdateManyRecord = g.UpdateManyRecord
)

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
	createRecords      = g.CreateMany
	upsertRecords      = g.UpsertMany
	updateRecords      = g.UpdateMany
)
