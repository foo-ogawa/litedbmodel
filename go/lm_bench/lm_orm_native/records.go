//go:build !bench_postgres

// The batch writes of SQLite and MySQL take the rows as records.
package main

import (
	"context"

	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/setup"
)

func createMany(ctx context.Context, rows []setup.Values) (WriteSummary, error) {
	users := make([]CreateManyRecord, len(rows))
	for i, r := range rows {
		email, name := r.Str("email"), r.Str("name")
		users[i] = CreateManyRecord{Email: &email, Name: &name}
	}
	return createRecords(ctx, users)
}

func upsertMany(ctx context.Context, rows []setup.Values) (WriteSummary, error) {
	users := make([]UpsertManyRecord, len(rows))
	for i, r := range rows {
		email, name := r.Str("email"), r.Str("name")
		users[i] = UpsertManyRecord{Email: &email, Name: &name}
	}
	return upsertRecords(ctx, users)
}

func updateMany(ctx context.Context, rows []setup.Values) (WriteSummary, error) {
	users := make([]UpdateManyRecord, len(rows))
	for i, r := range rows {
		name := r.Str("name")
		users[i] = UpdateManyRecord{Id: r.Int("id"), Name: &name}
	}
	return updateRecords(ctx, users)
}
