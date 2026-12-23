package benchmysql

import (
	"context"
	"errors"
	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

type BehaviorError = wire.BehaviorError
type ErrorDetail = wire.ErrorDetail

// opFailed wraps a leaf failure as the node's Failure under its Error Policy Kind, carrying the
// leaf's message and structured detail through unchanged (the runner transports the Error Value, it
// does not synthesize or re-interpret it). The leaf's *BehaviorError is found anywhere in the error
// chain, so a transport that wraps it (fmt.Errorf("…: %w", be)) still delivers its Detail.
func opFailed(node string, policy string, e error) *BehaviorError {
	// The Kind names itself in the message, and 'retry' says it gave up — the runtime owns the attempts
	// (scp-error.md: tuning is Runtime-owned), so what the plan reports is the exhausted retry.
	where := "operation '" + node + "' failed under '" + policy + "' policy"
	if policy == "retry" {
		where += " (exhausted)"
	}
	var be *BehaviorError
	if errors.As(e, &be) {
		return &BehaviorError{Code: "OP_FAILED", Message: where + ": " + be.Message, Detail: be.Detail, Cause: e}
	}
	return &BehaviorError{Code: "OP_FAILED", Message: where + ": " + e.Error(), Cause: e}
}

type FindAllRow struct {
	Email *string // "email"
	Id    int64   // "id"
	Name  *string // "name"
}

type FilterPaginateSortRow struct {
	Author_id  *int64  // "author_id"
	Content    *string // "content"
	Created_at *string // "created_at"
	Id         int64   // "id"
	Published  *int64  // "published"
	Title      *string // "title"
}

type FindFirstRow struct {
	Email *string // "email"
	Id    int64   // "id"
	Name  *string // "name"
}

type FindUniqueRow struct {
	Email *string // "email"
	Id    int64   // "id"
	Name  *string // "name"
}

type NestedFindAllRowColumns struct {
	Email *string // "email"
	Id    int64   // "id"
	Name  *string // "name"
}

type NestedFindAllRow_posts struct {
	Author_id *int64  // "author_id"
	Id        int64   // "id"
	Title     *string // "title"
}

type NestedFindAllRow struct {
	Email *string                  // "email"
	Id    int64                    // "id"
	Name  *string                  // "name"
	Posts []NestedFindAllRow_posts // "posts"
}

type NestedFindFirstRowColumns struct {
	Email *string // "email"
	Id    int64   // "id"
	Name  *string // "name"
}

type NestedFindFirstRow_posts struct {
	Author_id *int64  // "author_id"
	Id        int64   // "id"
	Title     *string // "title"
}

type NestedFindFirstRow struct {
	Email *string                    // "email"
	Id    int64                      // "id"
	Name  *string                    // "name"
	Posts []NestedFindFirstRow_posts // "posts"
}

type NestedFindUniqueRowColumns struct {
	Email *string // "email"
	Id    int64   // "id"
	Name  *string // "name"
}

type NestedFindUniqueRow_posts struct {
	Author_id *int64  // "author_id"
	Id        int64   // "id"
	Title     *string // "title"
}

type NestedFindUniqueRow struct {
	Email *string                     // "email"
	Id    int64                       // "id"
	Name  *string                     // "name"
	Posts []NestedFindUniqueRow_posts // "posts"
}

type NestedRelationsRowColumns struct {
	Email *string // "email"
	Id    int64   // "id"
	Name  *string // "name"
}

type NestedRelationsRow_postsColumns struct {
	Author_id *int64  // "author_id"
	Id        int64   // "id"
	Title     *string // "title"
}

type NestedRelationsRow_posts_comments struct {
	Body    *string // "body"
	Id      int64   // "id"
	Post_id *int64  // "post_id"
}

type NestedRelationsRow_posts struct {
	Author_id *int64                              // "author_id"
	Comments  []NestedRelationsRow_posts_comments // "comments"
	Id        int64                               // "id"
	Title     *string                             // "title"
}

type NestedRelationsRow struct {
	Email *string                    // "email"
	Id    int64                      // "id"
	Name  *string                    // "name"
	Posts []NestedRelationsRow_posts // "posts"
}

type CompositeRelationsRowColumns struct {
	Name      *string // "name"
	Tenant_id *int64  // "tenant_id"
	User_id   *int64  // "user_id"
}

type CompositeRelationsRow_postsColumns struct {
	Post_id   *int64  // "post_id"
	Tenant_id *int64  // "tenant_id"
	Title     *string // "title"
	User_id   *int64  // "user_id"
}

type CompositeRelationsRow_posts_comments struct {
	Body       *string // "body"
	Comment_id *int64  // "comment_id"
	Post_id    *int64  // "post_id"
	Tenant_id  *int64  // "tenant_id"
}

type CompositeRelationsRow_posts struct {
	Comments  []CompositeRelationsRow_posts_comments // "comments"
	Post_id   *int64                                 // "post_id"
	Tenant_id *int64                                 // "tenant_id"
	Title     *string                                // "title"
	User_id   *int64                                 // "user_id"
}

type CompositeRelationsRow struct {
	Name      *string                       // "name"
	Posts     []CompositeRelationsRow_posts // "posts"
	Tenant_id *int64                        // "tenant_id"
	User_id   *int64                        // "user_id"
}

type WriteSummary struct {
	Changes         int64 // "changes"
	LastInsertRowid int64 // "lastInsertRowid"
}

type CreateManyRecord struct {
	Email *string // "email"
	Name  *string // "name"
}

type UpsertManyRecord struct {
	Email *string // "email"
	Name  *string // "name"
}

type UpdateManyRecord struct {
	Id   int64   // "id"
	Name *string // "name"
}

type CreateUserRow struct {
	Id int64 // "id"
}

type UpsertUserRow struct {
	Id int64 // "id"
}

type UpdateUserRow struct {
	Id int64 // "id"
}

var columnsFindAll_n0 = []string{"id", "email", "name"}

var columnsFilterPaginateSort_n0 = []string{"id", "title", "content", "published", "author_id", "created_at"}

var columnsFindFirst_n0 = []string{"id", "email", "name"}

var columnsFindUnique_n0 = []string{"id", "email", "name"}

var columnsNestedFindAll_n0 = []string{"id", "email", "name"}

var columnsNestedFindAll_n2 = []string{"id", "title", "author_id"}

var columnsNestedFindFirst_n0 = []string{"id", "email", "name"}

var columnsNestedFindFirst_n2 = []string{"id", "title", "author_id"}

var columnsNestedFindUnique_n0 = []string{"id", "email", "name"}

var columnsNestedFindUnique_n2 = []string{"id", "title", "author_id"}

var columnsNestedRelations_n0 = []string{"id", "email", "name"}

var columnsNestedRelations_n2 = []string{"id", "title", "author_id"}

var columnsNestedRelations_n4 = []string{"id", "body", "post_id"}

var columnsCompositeRelations_n0 = []string{"tenant_id", "user_id", "name"}

var columnsCompositeRelations_n2 = []string{"tenant_id", "post_id", "user_id", "title"}

var columnsCompositeRelations_n4 = []string{"tenant_id", "comment_id", "post_id", "body"}

var columnsCreateUser_n0 = []string{"id"}

var columnsUpsertUser_n0 = []string{"id"}

var columnsUpdateUser_n0 = []string{"id"}

func FindAll(ctx context.Context) ([]FindAllRow, error) {
	result := []FindAllRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", columnsFindAll_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := FindAllRow{}
		if item.Email, err = row.OptText(1, "FindAllRow", "email"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "FindAllRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(2, "FindAllRow", "name"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func FilterPaginateSort(ctx context.Context, published int64) ([]FilterPaginateSortRow, error) {
	result := []FilterPaginateSortRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, title, content, published, author_id, created_at FROM benchmark_posts WHERE published = ? ORDER BY created_at DESC LIMIT 20 OFFSET 10", columnsFilterPaginateSort_n0, published) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := FilterPaginateSortRow{}
		if item.Author_id, err = row.OptInt(4, "FilterPaginateSortRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Content, err = row.OptText(2, "FilterPaginateSortRow", "content"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(5, "FilterPaginateSortRow", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "FilterPaginateSortRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Published, err = row.OptInt(3, "FilterPaginateSortRow", "published"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "FilterPaginateSortRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func FindFirst(ctx context.Context, name string) (*FindFirstRow, error) {
	row, err := rt.QueryRow(ctx, nil, "SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1", columnsFindFirst_n0, name)
	if err != nil {
		return nil, opFailed("n0", "fail", err)
	}
	if row == nil {
		return nil, nil
	}
	item := &FindFirstRow{}
	if item.Email, err = row.OptText(1, "FindFirstRow", "email"); err != nil {
		return nil, err
	}
	if item.Id, err = row.Int(0, "FindFirstRow", "id"); err != nil {
		return nil, err
	}
	if item.Name, err = row.OptText(2, "FindFirstRow", "name"); err != nil {
		return nil, err
	}
	return item, nil
}

func FindUnique(ctx context.Context, email string) (*FindUniqueRow, error) {
	row, err := rt.QueryRow(ctx, nil, "SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1", columnsFindUnique_n0, email)
	if err != nil {
		return nil, opFailed("n0", "fail", err)
	}
	if row == nil {
		return nil, nil
	}
	item := &FindUniqueRow{}
	if item.Email, err = row.OptText(1, "FindUniqueRow", "email"); err != nil {
		return nil, err
	}
	if item.Id, err = row.Int(0, "FindUniqueRow", "id"); err != nil {
		return nil, err
	}
	if item.Name, err = row.OptText(2, "FindUniqueRow", "name"); err != nil {
		return nil, err
	}
	return item, nil
}

func NestedFindAll(ctx context.Context) ([]NestedFindAllRow, error) {
	benchmark_users := []NestedFindAllRow{}
	var mismatch error
	type benchmark_usersPositions struct {
		first int
		more  []int
	}
	benchmark_usersKeys := []int64{}
	benchmark_usersByKey := map[int64]benchmark_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", columnsNestedFindAll_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := NestedFindAllRow{Posts: []NestedFindAllRow_posts{}}
		if item.Email, err = row.OptText(1, "NestedFindAllRow", "email"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "NestedFindAllRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(2, "NestedFindAllRow", "name"); err != nil {
			mismatch = err
			continue
		}
		pos := len(benchmark_users)
		benchmark_users = append(benchmark_users, item)
		if prior, ok := benchmark_usersByKey[item.Id]; ok {
			prior.more = append(prior.more, pos)
			benchmark_usersByKey[item.Id] = prior
		} else {
			benchmark_usersByKey[item.Id] = benchmark_usersPositions{first: pos}
			benchmark_usersKeys = append(benchmark_usersKeys, item.Id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(benchmark_usersKeys) == 0 {
		return benchmark_users, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsNestedFindAll_n2, benchmark_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := NestedFindAllRow_posts{}
		if item.Author_id, err = row.OptInt(2, "NestedFindAllRow_posts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "NestedFindAllRow_posts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "NestedFindAllRow_posts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := benchmark_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
			}
			benchmark_users[owner].Posts = append(benchmark_users[owner].Posts, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return benchmark_users, nil
}

func NestedFindFirst(ctx context.Context, name string) (*NestedFindFirstRow, error) {
	row, err := rt.QueryRow(ctx, nil, "SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1", columnsNestedFindFirst_n0, name)
	if err != nil {
		return nil, opFailed("n0", "fail", err)
	}
	if row == nil {
		return nil, nil
	}
	benchmark_users := &NestedFindFirstRow{Posts: []NestedFindFirstRow_posts{}}
	if benchmark_users.Email, err = row.OptText(1, "NestedFindFirstRow", "email"); err != nil {
		return nil, err
	}
	if benchmark_users.Id, err = row.Int(0, "NestedFindFirstRow", "id"); err != nil {
		return nil, err
	}
	if benchmark_users.Name, err = row.OptText(2, "NestedFindFirstRow", "name"); err != nil {
		return nil, err
	}
	benchmark_usersKeys := []int64{benchmark_users.Id}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsNestedFindFirst_n2, benchmark_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := NestedFindFirstRow_posts{}
		if item.Author_id, err = row.OptInt(2, "NestedFindFirstRow_posts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "NestedFindFirstRow_posts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "NestedFindFirstRow_posts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		if *item.Author_id != benchmark_usersKeys[0] {
			continue
		}
		benchmark_users.Posts = append(benchmark_users.Posts, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return benchmark_users, nil
}

func NestedFindUnique(ctx context.Context, email string) (*NestedFindUniqueRow, error) {
	row, err := rt.QueryRow(ctx, nil, "SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1", columnsNestedFindUnique_n0, email)
	if err != nil {
		return nil, opFailed("n0", "fail", err)
	}
	if row == nil {
		return nil, nil
	}
	benchmark_users := &NestedFindUniqueRow{Posts: []NestedFindUniqueRow_posts{}}
	if benchmark_users.Email, err = row.OptText(1, "NestedFindUniqueRow", "email"); err != nil {
		return nil, err
	}
	if benchmark_users.Id, err = row.Int(0, "NestedFindUniqueRow", "id"); err != nil {
		return nil, err
	}
	if benchmark_users.Name, err = row.OptText(2, "NestedFindUniqueRow", "name"); err != nil {
		return nil, err
	}
	benchmark_usersKeys := []int64{benchmark_users.Id}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsNestedFindUnique_n2, benchmark_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := NestedFindUniqueRow_posts{}
		if item.Author_id, err = row.OptInt(2, "NestedFindUniqueRow_posts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "NestedFindUniqueRow_posts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "NestedFindUniqueRow_posts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		if *item.Author_id != benchmark_usersKeys[0] {
			continue
		}
		benchmark_users.Posts = append(benchmark_users.Posts, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return benchmark_users, nil
}

func NestedRelations(ctx context.Context) ([]NestedRelationsRow, error) {
	benchmark_users := []NestedRelationsRow{}
	var mismatch error
	type benchmark_usersPositions struct {
		first int
		more  []int
	}
	benchmark_usersKeys := []int64{}
	benchmark_usersByKey := map[int64]benchmark_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", columnsNestedRelations_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := NestedRelationsRow{Posts: []NestedRelationsRow_posts{}}
		if item.Email, err = row.OptText(1, "NestedRelationsRow", "email"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "NestedRelationsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(2, "NestedRelationsRow", "name"); err != nil {
			mismatch = err
			continue
		}
		pos := len(benchmark_users)
		benchmark_users = append(benchmark_users, item)
		if prior, ok := benchmark_usersByKey[item.Id]; ok {
			prior.more = append(prior.more, pos)
			benchmark_usersByKey[item.Id] = prior
		} else {
			benchmark_usersByKey[item.Id] = benchmark_usersPositions{first: pos}
			benchmark_usersKeys = append(benchmark_usersKeys, item.Id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(benchmark_usersKeys) == 0 {
		return benchmark_users, nil
	}

	type postsPositions struct {
		first [2]int
		more  [][2]int
	}
	postsKeys := []int64{}
	postsByKey := map[int64]postsPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsNestedRelations_n2, benchmark_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := NestedRelationsRow_posts{Comments: []NestedRelationsRow_posts_comments{}}
		if item.Author_id, err = row.OptInt(2, "NestedRelationsRow_posts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "NestedRelationsRow_posts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "NestedRelationsRow_posts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := benchmark_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
			}
			pos := [2]int{owner, len(benchmark_users[owner].Posts)}
			benchmark_users[owner].Posts = append(benchmark_users[owner].Posts, child)
			if prior, ok := postsByKey[item.Id]; ok {
				prior.more = append(prior.more, pos)
				postsByKey[item.Id] = prior
			} else {
				postsByKey[item.Id] = postsPositions{first: pos}
				postsKeys = append(postsKeys, item.Id)
			}
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(postsKeys) == 0 {
		return benchmark_users, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsNestedRelations_n4, postsKeys) {
		if err != nil {
			return nil, opFailed("n4", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := NestedRelationsRow_posts_comments{}
		if item.Body, err = row.OptText(1, "NestedRelationsRow_posts_comments", "body"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.Int(0, "NestedRelationsRow_posts_comments", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Post_id, err = row.OptInt(2, "NestedRelationsRow_posts_comments", "post_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Post_id == nil {
			continue
		}
		found, ok := postsByKey[*item.Post_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				if child.Body != nil {
					value := *child.Body
					child.Body = &value
				}
				valuePost_id := *child.Post_id
				child.Post_id = &valuePost_id
			}
			benchmark_users[owner[0]].Posts[owner[1]].Comments = append(benchmark_users[owner[0]].Posts[owner[1]].Comments, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return benchmark_users, nil
}

func CompositeRelations(ctx context.Context) ([]CompositeRelationsRow, error) {
	benchmark_tenant_users := []CompositeRelationsRow{}
	var mismatch error
	type benchmark_tenant_usersPositions struct {
		first int
		more  []int
	}
	benchmark_tenant_usersKeys := [][]int64{}
	benchmark_tenant_usersByKey := map[[2]int64]benchmark_tenant_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100", columnsCompositeRelations_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := CompositeRelationsRow{Posts: []CompositeRelationsRow_posts{}}
		if item.Name, err = row.OptText(2, "CompositeRelationsRow", "name"); err != nil {
			mismatch = err
			continue
		}
		if item.Tenant_id, err = row.OptInt(0, "CompositeRelationsRow", "tenant_id"); err != nil {
			mismatch = err
			continue
		}
		if item.User_id, err = row.OptInt(1, "CompositeRelationsRow", "user_id"); err != nil {
			mismatch = err
			continue
		}
		pos := len(benchmark_tenant_users)
		benchmark_tenant_users = append(benchmark_tenant_users, item)
		if item.Tenant_id == nil || item.User_id == nil {
			continue
		}
		key := [2]int64{*item.Tenant_id, *item.User_id}
		if prior, ok := benchmark_tenant_usersByKey[key]; ok {
			prior.more = append(prior.more, pos)
			benchmark_tenant_usersByKey[key] = prior
		} else {
			benchmark_tenant_usersByKey[key] = benchmark_tenant_usersPositions{first: pos}
			benchmark_tenant_usersKeys = append(benchmark_tenant_usersKeys, []int64{*item.Tenant_id, *item.User_id})
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(benchmark_tenant_usersKeys) == 0 {
		return benchmark_tenant_users, nil
	}

	type postsPositions struct {
		first [2]int
		more  [][2]int
	}
	postsKeys := [][]int64{}
	postsByKey := map[[2]int64]postsPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY post_id ASC", columnsCompositeRelations_n2, benchmark_tenant_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := CompositeRelationsRow_posts{Comments: []CompositeRelationsRow_posts_comments{}}
		if item.Post_id, err = row.OptInt(1, "CompositeRelationsRow_posts", "post_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Tenant_id, err = row.OptInt(0, "CompositeRelationsRow_posts", "tenant_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(3, "CompositeRelationsRow_posts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.User_id, err = row.OptInt(2, "CompositeRelationsRow_posts", "user_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Tenant_id == nil || item.User_id == nil {
			continue
		}
		found, ok := benchmark_tenant_usersByKey[[2]int64{*item.Tenant_id, *item.User_id}]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				if child.Post_id != nil {
					value := *child.Post_id
					child.Post_id = &value
				}
				valueTenant_id := *child.Tenant_id
				child.Tenant_id = &valueTenant_id
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
				valueUser_id := *child.User_id
				child.User_id = &valueUser_id
			}
			pos := [2]int{owner, len(benchmark_tenant_users[owner].Posts)}
			benchmark_tenant_users[owner].Posts = append(benchmark_tenant_users[owner].Posts, child)
			if item.Tenant_id == nil || item.Post_id == nil {
				continue
			}
			key := [2]int64{*item.Tenant_id, *item.Post_id}
			if prior, ok := postsByKey[key]; ok {
				prior.more = append(prior.more, pos)
				postsByKey[key] = prior
			} else {
				postsByKey[key] = postsPositions{first: pos}
				postsKeys = append(postsKeys, []int64{*item.Tenant_id, *item.Post_id})
			}
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(postsKeys) == 0 {
		return benchmark_tenant_users, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY comment_id ASC", columnsCompositeRelations_n4, postsKeys) {
		if err != nil {
			return nil, opFailed("n4", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := CompositeRelationsRow_posts_comments{}
		if item.Body, err = row.OptText(3, "CompositeRelationsRow_posts_comments", "body"); err != nil {
			mismatch = err
			continue
		}
		if item.Comment_id, err = row.OptInt(1, "CompositeRelationsRow_posts_comments", "comment_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Post_id, err = row.OptInt(2, "CompositeRelationsRow_posts_comments", "post_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Tenant_id, err = row.OptInt(0, "CompositeRelationsRow_posts_comments", "tenant_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Tenant_id == nil || item.Post_id == nil {
			continue
		}
		found, ok := postsByKey[[2]int64{*item.Tenant_id, *item.Post_id}]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				if child.Body != nil {
					value := *child.Body
					child.Body = &value
				}
				if child.Comment_id != nil {
					value := *child.Comment_id
					child.Comment_id = &value
				}
				valuePost_id := *child.Post_id
				child.Post_id = &valuePost_id
				valueTenant_id := *child.Tenant_id
				child.Tenant_id = &valueTenant_id
			}
			benchmark_tenant_users[owner[0]].Posts[owner[1]].Comments = append(benchmark_tenant_users[owner[0]].Posts[owner[1]].Comments, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return benchmark_tenant_users, nil
}

func Create(ctx context.Context, email *string, name *string) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO benchmark_users (email, name) VALUES (?, ?)", email, name)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func Update(ctx context.Context, name *string, id int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "UPDATE benchmark_users SET name = ? WHERE id = ?", name, id)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func Upsert(ctx context.Context, email *string, name *string) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", email, name)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func CreateMany(ctx context.Context, rows []CreateManyRecord) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt", rt.JSONRows(rows, func(w *rt.JSONRow, r *CreateManyRecord) { w.OptText("email", r.Email); w.OptText("name", r.Name) }))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func UpsertMany(ctx context.Context, rows []UpsertManyRecord) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", rt.JSONRows(rows, func(w *rt.JSONRow, r *UpsertManyRecord) { w.OptText("email", r.Email); w.OptText("name", r.Name) }))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func UpdateMany(ctx context.Context, rows []UpdateManyRecord) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "UPDATE benchmark_users AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', name JSON PATH '$.name')) AS v ON u.id = v.id SET u.name = JSON_UNQUOTE(v.name)", rt.JSONRows(rows, func(w *rt.JSONRow, r *UpdateManyRecord) { w.Int("id", r.Id); w.OptText("name", r.Name) }))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func CreateUser(ctx context.Context, email *string, name *string) (CreateUserRow, error) {
	row, err := rt.QueryOne(ctx, &rt.Options{Write: true}, "INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id /*scp:pk=id;ai=id*/", columnsCreateUser_n0, email, name)
	if err != nil {
		return CreateUserRow{}, opFailed("n0", "fail", err)
	}
	item := CreateUserRow{}
	if item.Id, err = row.Int(0, "CreateUserRow", "id"); err != nil {
		return CreateUserRow{}, err
	}
	return item, nil
}

func UpsertUser(ctx context.Context, email *string, name *string) (UpsertUserRow, error) {
	row, err := rt.QueryOne(ctx, &rt.Options{Write: true}, "INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name) RETURNING id /*scp:pk=id;ai=id;conflict=email*/", columnsUpsertUser_n0, email, name)
	if err != nil {
		return UpsertUserRow{}, opFailed("n0", "fail", err)
	}
	item := UpsertUserRow{}
	if item.Id, err = row.Int(0, "UpsertUserRow", "id"); err != nil {
		return UpsertUserRow{}, err
	}
	return item, nil
}

func CreatePost(ctx context.Context, authorId *int64, title *string) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)", authorId, title)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func UpdateUser(ctx context.Context, name *string, id int64) (*UpdateUserRow, error) {
	row, err := rt.QueryRow(ctx, &rt.Options{Write: true}, "UPDATE benchmark_users SET name = ? WHERE id = ? RETURNING id /*scp:pk=id;ai=id*/", columnsUpdateUser_n0, name, id)
	if err != nil {
		return nil, opFailed("n0", "fail", err)
	}
	if row == nil {
		return nil, nil
	}
	item := &UpdateUserRow{}
	if item.Id, err = row.Int(0, "UpdateUserRow", "id"); err != nil {
		return nil, err
	}
	return item, nil
}

func RetitlePosts(ctx context.Context, title *string, authorId int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "UPDATE benchmark_posts SET title = ? WHERE author_id = ?", title, authorId)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func RemoveUser(ctx context.Context, id int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "DELETE FROM benchmark_users WHERE id = ?", id)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}
