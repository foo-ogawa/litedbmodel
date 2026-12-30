package litedbmodel_runtime_test

import (
	"context"
	"database/sql"
	"slices"
	"strings"
	"testing"

	gen "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/sqlite"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"

	_ "modernc.org/sqlite"
)

// The generated findOne, findById and createMany run the method hooks of their kind, and a condition added to a
// createMany fails it, with nothing written.
// @verifies GEN-13
func TestTheGeneratedFindOneFindByIDAndCreateManyRunTheHooksOfTheirKind(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	for _, s := range []string{
		"CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
		"INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')",
		"CREATE TABLE conf_tags (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL, label TEXT)",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}

	var ran []string
	adding := false
	hook := func(_ any, next litedbmodel_runtime.MethodNext, args ...any) (any, error) {
		call := args[0].(*litedbmodel_runtime.MethodCall)
		ran = append(ran, call.Model()+"."+string(call.Kind()))
		if adding {
			call.Where("id = ?", 1)
		}
		return next(args...)
	}
	_, err = litedbmodel_runtime.WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		litedbmodel_runtime.RegisterMiddleware(scopeCtx, litedbmodel_runtime.NewMiddleware(litedbmodel_runtime.MiddlewareConfig{
			Methods: map[litedbmodel_runtime.MethodKind]litedbmodel_runtime.MethodFn{
				litedbmodel_runtime.MethodFind: hook, litedbmodel_runtime.MethodFindOne: hook, litedbmodel_runtime.MethodFindByID: hook,
				litedbmodel_runtime.MethodCreate: hook, litedbmodel_runtime.MethodCreateMany: hook,
			},
		}).Descriptor())
		return struct{}{}, litedbmodel_runtime.Middleware.Run(scopeCtx, func(reqCtx context.Context) error {
			ctx := litedbmodel_runtime.BindLeafTransport(litedbmodel_runtime.ContextForDBCtx(reqCtx, db), "sqlite")
			post, err := gen.NewestPostOf(ctx, 7)
			if err != nil || post == nil || post.Id != 3 {
				t.Fatalf("NewestPostOf: %v %v", post, err)
			}
			if posts, err := gen.PostsOfIds(ctx, []int64{3}); err != nil || len(posts) != 1 {
				t.Fatalf("PostsOfIds: %v %v", posts, err)
			}
			create := func(id int64) error {
				var failure error
				err := litedbmodel_runtime.WithAmbientTransaction(ctx, func(txCtx context.Context) error {
					_, failure = gen.CreateTags(txCtx, []gen.TagRow{{Id: id, Post_id: 3}})
					return nil // the transaction commits whatever it wrote
				})
				if err != nil {
					t.Fatalf("transaction: %v", err)
				}
				return failure
			}
			if err := create(1); err != nil {
				t.Fatalf("CreateTags: %v", err)
			}
			if want := []string{"ConfPost.findOne", "ConfPost.findById", "ConfTag.createMany"}; !slices.Equal(ran, want) {
				t.Fatalf("hooks ran %v, want %v", ran, want)
			}
			adding = true
			if err := create(2); err == nil || !strings.Contains(err.Error(), "ConfTag.createMany") || !strings.Contains(err.Error(), "has no WHERE") {
				t.Fatalf("a createMany with a condition: %v", err)
			}
			return nil
		})
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	var ids string
	if err := db.QueryRow("SELECT group_concat(id) FROM conf_tags").Scan(&ids); err != nil || ids != "1" {
		t.Fatalf("conf_tags holds %q (%v), want only 1", ids, err)
	}
}
