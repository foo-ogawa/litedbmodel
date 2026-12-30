package litedbmodel_runtime

import (
	"context"
	"errors"
	"testing"
)

// A transaction opened inside one joins it and sets no savepoint: when the inner one fails and the outer one
// takes the failure and goes on, the row the inner one wrote before failing is committed with the outer's.
// @verifies TX-10-2
func TestANestedTransactionJoinsTheOuterOne(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	inner := errors.New("inner")
	_, err := RunInTransaction(ctx, func(outer context.Context) (struct{}, error) {
		if _, err := insT(outer, 1, "outer"); err != nil {
			return struct{}{}, err
		}
		_, err := RunInTransaction(outer, func(in context.Context) (struct{}, error) {
			if _, err := insT(in, 2, "inner"); err != nil {
				return struct{}{}, err
			}
			return struct{}{}, inner
		}, nil, nil)
		if !errors.Is(err, inner) {
			t.Errorf("the inner transaction: %v, want its own failure", err)
		}
		_, err = insT(outer, 3, "after")
		return struct{}{}, err
	}, nil, nil)
	if err != nil {
		t.Fatalf("the outer transaction: %v", err)
	}
	if got := countT(t, ctx); got != "3" {
		t.Fatalf("rows after the outer commit = %s, want 3 (the inner write is kept)", got)
	}
}
