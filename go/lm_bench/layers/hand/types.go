// Package hand is the hand-written side of the layered bench: the same statements, results and checks as the generated
// functions, written over the rows of a leaf (layer 1) and over database/sql (layer 2).
package hand

// @implements BENCH-2
type User struct {
	ID    int64   `json:"Id"`
	Email *string `json:"Email"`
	Name  *string `json:"Name"`
}

// @implements BENCH-2
type UserWithPosts struct {
	User
	Posts []Post `json:"Posts"`
}

// @implements BENCH-2
type Post struct {
	ID        int64     `json:"Id"`
	Title     *string   `json:"Title"`
	Content   *string   `json:"Content"`
	Published *int64    `json:"Published"`
	AuthorID  *int64    `json:"Author_id"`
	CreatedAt *string   `json:"Created_at"`
	Comments  []Comment `json:"Comments"`
}

// @implements BENCH-2
type Comment struct {
	ID     int64   `json:"Id"`
	Body   *string `json:"Body"`
	PostID *int64  `json:"Post_id"`
}

// @implements BENCH-2
type TenantUser struct {
	TenantID int64        `json:"Tenant_id"`
	UserID   int64        `json:"User_id"`
	Name     *string      `json:"Name"`
	Posts    []TenantPost `json:"Posts"`
}

// @implements BENCH-2
type TenantPost struct {
	TenantID int64           `json:"Tenant_id"`
	PostID   int64           `json:"Post_id"`
	UserID   *int64          `json:"User_id"`
	Title    *string         `json:"Title"`
	Comments []TenantComment `json:"Comments"`
}

// @implements BENCH-2
type TenantComment struct {
	TenantID  int64   `json:"Tenant_id"`
	CommentID int64   `json:"Comment_id"`
	PostID    *int64  `json:"Post_id"`
	Body      *string `json:"Body"`
}

// Written is the primary keys of the rows a write wrote.
// @implements BENCH-2
type Written struct {
	Key    []string
	Values [][]int64
}

// tenantKey is a composite key.
// @implements BENCH-2
type tenantKey [2]int64

// nest puts the comments under their posts and the posts under their users.
// @implements BENCH-2
func nest(users []UserWithPosts, posts []Post, comments []Comment) []UserWithPosts {
	byPost := make(map[int64][]Comment, len(posts))
	for _, c := range comments {
		if c.PostID != nil {
			byPost[*c.PostID] = append(byPost[*c.PostID], c)
		}
	}
	byUser := make(map[int64][]Post, len(users))
	for _, p := range posts {
		p.Comments = byPost[p.ID]
		if p.AuthorID != nil {
			byUser[*p.AuthorID] = append(byUser[*p.AuthorID], p)
		}
	}
	for i := range users {
		users[i].Posts = byUser[users[i].ID]
	}
	return users
}

// @implements BENCH-2
func nestTenants(users []TenantUser, posts []TenantPost, comments []TenantComment) []TenantUser {
	byPost := make(map[tenantKey][]TenantComment, len(posts))
	for _, c := range comments {
		if c.PostID != nil {
			key := tenantKey{c.TenantID, *c.PostID}
			byPost[key] = append(byPost[key], c)
		}
	}
	byUser := make(map[tenantKey][]TenantPost, len(users))
	for _, p := range posts {
		p.Comments = byPost[tenantKey{p.TenantID, p.PostID}]
		if p.UserID != nil {
			key := tenantKey{p.TenantID, *p.UserID}
			byUser[key] = append(byUser[key], p)
		}
	}
	for i := range users {
		users[i].Posts = byUser[tenantKey{users[i].TenantID, users[i].UserID}]
	}
	return users
}
