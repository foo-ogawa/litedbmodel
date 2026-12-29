// Package examples_test holds the examples of go/README.md (the `readme-*` regions are inserted there
// by `npm run docs`): the application's entry points, called on the package generated from the
// benchmark model.
package examples_test

// #region readme-imports
import (
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	repo "github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/lm_orm_native/gen/benchsqlite" // your generated package
)

// #endregion

import (
	"github.com/foo-ogawa/litedbmodel/go/v2/examples/userrepo" // generated from the class of the README
)

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

// #region readme-web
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

// #endregion

// @verifies REQ-1, FR-006-01, GEN-3-01, FR-014
func TestExamples_sqlite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "app.db")
	other, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if _, err := other.Exec("CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)"); err != nil {
		t.Fatal(err)
	}
	name := func() (name string) {
		if err := other.QueryRow("SELECT name FROM benchmark_users WHERE email = 'ann@example.com'").Scan(&name); err != nil {
			t.Fatal(err)
		}
		return name
	}

	// #region readme-config
	// once, at start-up
	err = litedbmodel_runtime.DBModel.SetConfig(litedbmodel_runtime.DBConfig{
		Driver: "sqlite", Database: path,
	}, litedbmodel_runtime.DBConfigOptions{})
	// #endregion
	if err != nil {
		t.Fatal(err)
	}

	var user *repo.User
	// #region readme-run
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
	// #endregion
	if err != nil {
		t.Fatal(err)
	}
	if user == nil || *user.Name != "Ann" || name() != "Ann" {
		t.Fatalf("user = %v", user)
	}

	ctx := context.Background()
	// #region readme-transaction
	// a transaction is a connection scope of its own
	err = litedbmodel_runtime.DBModel.Transaction(ctx, func(ctx context.Context) error {
		user, err := repo.FindUnique(ctx, "ann@example.com")
		if err != nil {
			return err
		}
		_, err = repo.Update(ctx, user.Id, "Anne")
		return err
	})
	// #endregion
	if err != nil {
		t.Fatal(err)
	}
	if got := name(); got != "Anne" {
		t.Fatalf("after COMMIT: %q", got)
	}

	boom := errors.New("cancel")
	err = litedbmodel_runtime.DBModel.Transaction(ctx, func(ctx context.Context) error {
		if _, err := repo.Update(ctx, 1, "Bob"); err != nil {
			return err
		}
		return boom
	})
	if !errors.Is(err, boom) || name() != "Anne" {
		t.Fatalf("after ROLLBACK: %v, %q", err, name())
	}

	// SQL outside a scope fails
	var outside litedbmodel_runtime.SqlOutsideScopeError
	if _, err := repo.FindUnique(ctx, "ann@example.com"); !errors.As(err, &outside) {
		t.Fatalf("outside a scope: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /users/{email}", showUser)
	server := httptest.NewServer(mux)
	defer server.Close()
	response, err := http.Get(server.URL + "/users/ann@example.com")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode != http.StatusOK || string(body) != "Anne" {
		t.Fatalf("GET = %d %q %v", response.StatusCode, body, err)
	}
}

// @verifies REL-8
func TestReadingARelation_sqlite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "app.db")
	other, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	for _, statement := range []string{
		"CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)",
		"CREATE TABLE posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT)",
		"INSERT INTO users VALUES (1, 'Alice')",
		"INSERT INTO posts VALUES (1, 1, 'First'), (2, 1, 'Second'), (3, 2, 'Other')",
	} {
		if _, err := other.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := litedbmodel_runtime.DBModel.SetConfig(litedbmodel_runtime.DBConfig{Driver: "sqlite", Database: path}, litedbmodel_runtime.DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	var titles []string
	err = litedbmodel_runtime.Middleware.Run(context.Background(), func(ctx context.Context) error {
		// #region readme-relation
		user, err := userrepo.WithPosts(ctx, 1)
		if err != nil {
			return err
		}
		if user != nil {
			posts, err := user.Posts(ctx)
			if err != nil {
				return err
			}
			for _, post := range posts {
				titles = append(titles, *post.Title)
			}
		}
		// #endregion
		return nil
	})
	if err != nil || fmt.Sprint(titles) != "[First Second]" {
		t.Fatalf("titles = %v, %v", titles, err)
	}
}
