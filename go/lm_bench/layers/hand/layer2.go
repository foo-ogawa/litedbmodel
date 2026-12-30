package hand

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/layers/replay"
)

// queryAll makes a T of each row a statement reads; Scan checks the type of an integer, and [text] that of a text.
// @implements BENCH-2
func queryAll[T any](ctx context.Context, db *sql.DB, query string, scan func(*sql.Rows, *T) error, args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, query, args...)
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

// text reads a text: a number is none, as in the generated code. Scan by itself writes it as one.
// @implements BENCH-2
type text struct{ to **string }

// @implements BENCH-2
func (t text) Scan(v any) error {
	switch v := v.(type) {
	case nil:
	case string:
		*t.to = &v
	case []byte:
		s := string(v)
		*t.to = &s
	default:
		return fmt.Errorf("a text as %T", v)
	}
	return nil
}

// @implements BENCH-2
func scanUser(r *sql.Rows, u *User) error { return r.Scan(&u.ID, text{&u.Email}, text{&u.Name}) }

// @implements BENCH-2
func scanUserWithPosts(r *sql.Rows, u *UserWithPosts) error {
	return scanUser(r, &u.User)
}

// @implements BENCH-2
func scanPost(r *sql.Rows, p *Post) error {
	var at sql.NullTime
	if err := r.Scan(&p.ID, text{&p.Title}, text{&p.Content}, &p.Published, &p.AuthorID, &at); err != nil || !at.Valid {
		return err
	}
	text := at.Time.Format(time.DateTime)
	p.CreatedAt = &text
	return nil
}

// @implements BENCH-2
func scanComment(r *sql.Rows, c *Comment) error { return r.Scan(&c.ID, text{&c.Body}, &c.PostID) }

// @implements BENCH-2
func scanTenantUser(r *sql.Rows, u *TenantUser) error {
	return r.Scan(&u.TenantID, &u.UserID, text{&u.Name})
}

// @implements BENCH-2
func scanTenantPost(r *sql.Rows, p *TenantPost) error {
	return r.Scan(&p.TenantID, &p.PostID, &p.UserID, text{&p.Title})
}

// @implements BENCH-2
func scanTenantComment(r *sql.Rows, c *TenantComment) error {
	return r.Scan(&c.TenantID, &c.CommentID, &c.PostID, text{&c.Body})
}

// @implements BENCH-2
var quote = strings.NewReplacer(`\`, `\\`, `"`, `\"`)

// textArray is a PostgreSQL array of texts.
// @implements BENCH-2
func textArray(texts []string) string {
	quoted := make([]string, len(texts))
	for i, t := range texts {
		quoted[i] = `"` + quote.Replace(t) + `"`
	}
	return "{" + strings.Join(quoted, ",") + "}"
}

// @implements BENCH-2
func inTransaction(ctx context.Context, db *sql.DB, query string, args ...any) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck // after the commit it does nothing
	if _, err := tx.ExecContext(ctx, query, args...); err != nil {
		return err
	}
	return tx.Commit()
}

// Layer2 are the operations over a driver that answers from memory.
// @implements BENCH-2
func Layer2() map[string]func(context.Context) (any, error) {
	db, mysql := replay.OpenDB(), replay.OpenMysql()
	sql := map[string][]string{}
	for _, op := range replay.Ops {
		for _, s := range replay.Statements(op) {
			sql[op] = append(sql[op], s.Dollar)
		}
	}
	findUnique, findAll, nested, composite := sql["findUnique"][0], sql["findAll"][0], sql["nestedRelations"], sql["compositeRelations"]
	create, createMany := sql["create"][0], sql["createMany"][0]
	email, created, newUsers := replay.InputOf("findUnique").Email, replay.InputOf("create"), replay.InputOf("createMany").Rows
	written, inserts := replay.InputOf("nestedCreate"), replay.Statements("nestedCreate")
	return map[string]func(context.Context) (any, error){
		"findUnique": func(ctx context.Context) (any, error) {
			users, err := queryAll(ctx, db, findUnique, scanUser, email)
			if err != nil || len(users) == 0 {
				return (*User)(nil), err
			}
			return &users[0], nil
		},
		"findAll": func(ctx context.Context) (any, error) { return queryAll(ctx, db, findAll, scanUser) },
		"nestedRelations": func(ctx context.Context) (any, error) {
			users, err := queryAll(ctx, db, nested[0], scanUserWithPosts, 100)
			if err != nil {
				return nil, err
			}
			userIDs := make([]int64, len(users))
			for i := range users {
				userIDs[i] = users[i].ID
			}
			posts, err := queryAll(ctx, db, nested[1], scanPost, userIDs)
			if err != nil {
				return nil, err
			}
			postIDs := make([]int64, len(posts))
			for i := range posts {
				postIDs[i] = posts[i].ID
			}
			comments, err := queryAll(ctx, db, nested[2], scanComment, postIDs)
			if err != nil {
				return nil, err
			}
			return nest(users, posts, comments), nil
		},
		"compositeRelations": func(ctx context.Context) (any, error) {
			users, err := queryAll(ctx, db, composite[0], scanTenantUser, 100)
			if err != nil {
				return nil, err
			}
			tenants, ids := make([]int64, len(users)), make([]int64, len(users))
			for i, u := range users {
				tenants[i], ids[i] = u.TenantID, u.UserID
			}
			posts, err := queryAll(ctx, db, composite[1], scanTenantPost, tenants, ids)
			if err != nil {
				return nil, err
			}
			tenants, ids = make([]int64, len(posts)), make([]int64, len(posts))
			for i, p := range posts {
				tenants[i], ids[i] = p.TenantID, p.PostID
			}
			comments, err := queryAll(ctx, db, composite[2], scanTenantComment, tenants, ids)
			if err != nil {
				return nil, err
			}
			return nestTenants(users, posts, comments), nil
		},
		"create": func(ctx context.Context) (any, error) {
			return nil, inTransaction(ctx, db, create, created.Email, created.Name)
		},
		"createMany": func(ctx context.Context) (any, error) {
			emails, names := make([]string, len(newUsers)), make([]string, len(newUsers))
			for i, u := range newUsers {
				emails[i], names[i] = u.Email, u.Name
			}
			return nil, inTransaction(ctx, db, createMany, textArray(emails), textArray(names))
		},
		"nestedCreate": func(ctx context.Context) (any, error) {
			tx, err := mysql.BeginTx(ctx, nil)
			if err != nil {
				return nil, err
			}
			defer tx.Rollback() //nolint:errcheck // after the commit it does nothing
			user, err := tx.ExecContext(ctx, inserts[0].Text, written.Email, written.Name)
			if err != nil {
				return nil, err
			}
			id, err := user.LastInsertId()
			if err != nil {
				return nil, err
			}
			if _, err := tx.ExecContext(ctx, inserts[1].Text, id, written.Title); err != nil {
				return nil, err
			}
			return Written{Key: []string{"id"}, Values: [][]int64{{id}}}, tx.Commit()
		},
	}
}
