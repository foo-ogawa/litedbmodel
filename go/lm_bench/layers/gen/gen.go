//go:build bench_layers

// Package gen is the generated side of the layered bench: each operation is the generated function, called as an
// application calls it. Those of layer 1 are of
// benchmark/layers/flat.ts: run.sh makes the package leaf of the package flat, importing the replay package as its leaves.
package gen

import (
	"context"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	leaf "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/layers/gen/leaf"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/layers/replay"
	mysql "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchmysql"
	full "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchpostgres"
	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchpostgres/models"
)

// Nested is rows whose relations the application has read, down to those of their children.
// @implements BENCH-2
type Nested[T any] struct{ Rows []T }

// each reads a relation of every row, as the application that asked for it does, and hands its rows to then.
// @implements BENCH-2
func each[R, C any](ctx context.Context, rows []R, relation func(*R, context.Context) ([]C, error), then func([]C) error) error {
	for i := range rows {
		children, err := relation(&rows[i], ctx)
		if err == nil && then != nil {
			err = then(children)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// Layer1 are the operations over leaves that answer from memory.
// @implements BENCH-2
func Layer1() map[string]func(context.Context) (any, error) {
	email, created := replay.InputOf("findUnique").Email, replay.InputOf("create")
	var rows []leaf.NewUser
	for _, r := range replay.InputOf("createMany").Rows {
		rows = append(rows, leaf.NewUser{Email: r.Email, Name: r.Name})
	}
	return map[string]func(context.Context) (any, error){
		"findUnique": func(ctx context.Context) (any, error) { return leaf.FindUnique(ctx, email) },
		"findAll":    func(ctx context.Context) (any, error) { return leaf.FindAll(ctx) },
		"create":     func(ctx context.Context) (any, error) { return leaf.Create(ctx, created.Email, created.Name) },
		"createMany": func(ctx context.Context) (any, error) { return leaf.CreateMany(ctx, rows) },
	}
}

// Layer2 are the operations over a driver that answers from memory: each call is one request, and a write one transaction.
// @implements BENCH-2
func Layer2() map[string]func(context.Context) (any, error) {
	db, mysqlDB := replay.OpenDB(), replay.OpenMysql()
	request := func(body func(context.Context) (any, error)) func(context.Context) (any, error) {
		return func(ctx context.Context) (out any, err error) {
			err = rt.Middleware.Run(ctx, func(ctx context.Context) (err error) {
				out, err = body(rt.BindLeafTransport(rt.ContextForDBCtx(ctx, db), "postgres"))
				return err
			})
			return out, err
		}
	}
	write := func(body func(context.Context) (*struct{}, error)) func(context.Context) (any, error) {
		return request(func(ctx context.Context) (out any, err error) {
			err = rt.WithAmbientTransaction(ctx, func(ctx context.Context) (err error) {
				out, err = body(ctx)
				return err
			})
			return out, err
		})
	}
	email, created, nested := replay.InputOf("findUnique").Email, replay.InputOf("create"), replay.InputOf("nestedCreate")
	var rows []full.NewUser
	for _, r := range replay.InputOf("createMany").Rows {
		rows = append(rows, full.NewUser{Email: r.Email, Name: r.Name})
	}
	return map[string]func(context.Context) (any, error){
		"findUnique": request(func(ctx context.Context) (any, error) { return full.FindUnique(ctx, email) }),
		"findAll":    request(func(ctx context.Context) (any, error) { return full.FindAll(ctx) }),
		"nestedRelations": request(func(ctx context.Context) (any, error) {
			users, err := full.NestedRelations(ctx, 100)
			if err == nil {
				err = each(ctx, users, (*models.User).Posts, func(posts []models.Post) error { return each(ctx, posts, (*models.Post).Comments, nil) })
			}
			return Nested[models.User]{users}, err
		}),
		"compositeRelations": request(func(ctx context.Context) (any, error) {
			users, err := full.CompositeRelations(ctx, 100)
			if err == nil {
				err = each(ctx, users, (*models.TenantUser).Posts, func(posts []models.TenantPost) error {
					return each(ctx, posts, (*models.TenantPost).Comments, nil)
				})
			}
			return Nested[models.TenantUser]{users}, err
		}),
		"create":     write(func(ctx context.Context) (*struct{}, error) { return full.Create(ctx, created.Email, created.Name) }),
		"createMany": write(func(ctx context.Context) (*struct{}, error) { return full.CreateMany(ctx, rows) }),
		"nestedCreate": func(ctx context.Context) (out any, err error) {
			err = rt.Middleware.Run(ctx, func(ctx context.Context) error {
				ctx = rt.BindLeafTransport(rt.ContextForDBCtx(ctx, mysqlDB), "mysql")
				return rt.WithAmbientTransaction(ctx, func(ctx context.Context) (err error) {
					out, err = mysql.NestedCreate(ctx, nested.Email, nested.Name, nested.Title)
					return err
				})
			})
			return out, err
		},
	}
}
