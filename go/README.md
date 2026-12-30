# litedbmodel/go

<!--@embedoc:explanation id="DOC-53"-->
The Go runtime of litedbmodel: the package that the code `generateBehaviors` makes from your models calls.

```bash
go get github.com/foo-ogawa/litedbmodel/go/v2
```

API reference: [docs/api/go](../docs/api/go/README.md).
<!--@embedoc:end-->

## Usage

<!--@embedoc:explanation id="DOC-54"-->
Generate the package from your repository class with [`generateBehaviors`](https://github.com/foo-ogawa/litedbmodel/blob/main/docs/api/functions/generateBehaviors.md) (`lang: 'go'`).
The generated functions take a `context.Context` first. The examples below call the package generated from the
benchmark model (a `benchmark_users` table).
For the class in [Generate code from your models](https://github.com/foo-ogawa/litedbmodel/blob/main/README.md#generate-code-from-your-models), the function is `userrepo.WithPosts(ctx, id)`.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="go/examples/usage_test.go" region="readme-imports" lang="go"-->
```go
import (
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	repo "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchsqlite" // your generated package
)
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-55"-->
Configure the database once, at start-up. `Driver` is `postgres` (default), `mysql` or `sqlite`; PostgreSQL and
MySQL also take `Host`, `Port`, `User` and `Password`
([`DBModel.SetConfig`](../docs/api/go/README.md)). MySQL's TLS and public key settings are `DBConfig.Mysql`, and PostgreSQL's TLS is
`DBConfig.Postgres`, or `PGSSLMODE` without it
([TLS](../docs/usage.md#tls-in-the-go-python-php-and-rust-runtimes)):
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="go/examples/usage_test.go" region="readme-config" lang="go"-->
```go
// once, at start-up
err = litedbmodel_runtime.DBModel.SetConfig(litedbmodel_runtime.DBConfig{
	Driver: "sqlite", Database: path,
}, litedbmodel_runtime.DBConfigOptions{})
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-56"-->
SQL runs inside a connection scope: one connection per pool for a unit of work. Outside one, a call fails with
`SqlOutsideScopeError`. A `net/http` server writes nothing more, because the context of a request is its scope:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="go/examples/usage_test.go" region="readme-web" lang="go"-->
```go
func showUser(w http.ResponseWriter, r *http.Request) {
	// a request's context is its connection scope: nothing else to write
	user, err := repo.FindUnique(r.Context(), r.PathValue("email"))
	switch {
	case err != nil:
		http.Error(w, "query failed", http.StatusInternalServerError)
	case user == nil:
		http.NotFound(w, r)
	default:
		fmt.Fprint(w, *user.Name)
	}
}
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-57"-->
A batch job or a queue worker opens the scope with `Middleware.Run`. A write runs inside a transaction:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="go/examples/usage_test.go" region="readme-run" lang="go"-->
```go
// a batch job or a queue worker has no request: one connection scope for the whole unit of work
err = litedbmodel_runtime.Middleware.Run(context.Background(), func(ctx context.Context) error {
	// a write runs inside a transaction: COMMIT when the function returns nil, ROLLBACK otherwise
	err := litedbmodel_runtime.DBModel.Transaction(ctx, func(ctx context.Context) error {
		_, err := repo.Create(ctx, "ann@example.com", "Ann")
		return err
	})
	if err != nil {
		return err
	}
	user, err = repo.FindUnique(ctx, "ann@example.com")
	return err
})
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-58"-->
`DBModel.Transaction` commits when the function returns `nil`, and rolls back otherwise. When a statement in it fails and the database rolls
the transaction back, the call fails even if the function goes on (a failure of kind `transaction_rolled_back`):
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="go/examples/usage_test.go" region="readme-transaction" lang="go"-->
```go
// a transaction is a connection scope of its own
err = litedbmodel_runtime.DBModel.Transaction(ctx, func(ctx context.Context) error {
	user, err := repo.FindUnique(ctx, "ann@example.com")
	if err != nil {
		return err
	}
	_, err = repo.Update(ctx, user.Id, "Anne")
	return err
})
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-97"-->
Pass the context the function receives to the SQL inside it. A statement given the outer context waits for the transaction to
end, so inside the function it fails at the wait limit.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-142"-->
In Go on PostgreSQL, a statement with `*` takes two round trips inside a transaction, so that a change to the columns of a
table does not break the transaction. Where such a read is time-critical, list the columns in its `select`.
<!--@embedoc:end-->
