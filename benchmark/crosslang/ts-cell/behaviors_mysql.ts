import * as lib from "litedbmodel/scp";
import { ExprFailure } from "behavior-contracts/runtime";
export interface FindAllRow {
  email: (string | null);
  id: bigint;
  name: (string | null);
}

export interface FilterPaginateSortRow {
  author_id: (bigint | null);
  content: (string | null);
  created_at: (string | null);
  id: bigint;
  published: (bigint | null);
  title: (string | null);
}

export interface FindFirstRow {
  email: (string | null);
  id: bigint;
  name: (string | null);
}

export interface FindUniqueRow {
  email: (string | null);
  id: bigint;
  name: (string | null);
}

export interface NestedFindAllRowColumns {
  email: (string | null);
  id: bigint;
  name: (string | null);
}

export interface NestedFindAllRow_posts {
  author_id: (bigint | null);
  id: bigint;
  title: (string | null);
}

export interface NestedFindAllRow {
  email: (string | null);
  id: bigint;
  name: (string | null);
  posts: NestedFindAllRow_posts[];
}

export interface NestedFindFirstRowColumns {
  email: (string | null);
  id: bigint;
  name: (string | null);
}

export interface NestedFindFirstRow_posts {
  author_id: (bigint | null);
  id: bigint;
  title: (string | null);
}

export interface NestedFindFirstRow {
  email: (string | null);
  id: bigint;
  name: (string | null);
  posts: NestedFindFirstRow_posts[];
}

export interface NestedFindUniqueRowColumns {
  email: (string | null);
  id: bigint;
  name: (string | null);
}

export interface NestedFindUniqueRow_posts {
  author_id: (bigint | null);
  id: bigint;
  title: (string | null);
}

export interface NestedFindUniqueRow {
  email: (string | null);
  id: bigint;
  name: (string | null);
  posts: NestedFindUniqueRow_posts[];
}

export interface NestedRelationsRowColumns {
  email: (string | null);
  id: bigint;
  name: (string | null);
}

export interface NestedRelationsRow_postsColumns {
  author_id: (bigint | null);
  id: bigint;
  title: (string | null);
}

export interface NestedRelationsRow_posts_comments {
  body: (string | null);
  id: bigint;
  post_id: (bigint | null);
}

export interface NestedRelationsRow_posts {
  author_id: (bigint | null);
  comments: NestedRelationsRow_posts_comments[];
  id: bigint;
  title: (string | null);
}

export interface NestedRelationsRow {
  email: (string | null);
  id: bigint;
  name: (string | null);
  posts: NestedRelationsRow_posts[];
}

export interface CompositeRelationsRowColumns {
  name: (string | null);
  tenant_id: (bigint | null);
  user_id: (bigint | null);
}

export interface CompositeRelationsRow_postsColumns {
  post_id: (bigint | null);
  tenant_id: (bigint | null);
  title: (string | null);
  user_id: (bigint | null);
}

export interface CompositeRelationsRow_posts_comments {
  body: (string | null);
  comment_id: (bigint | null);
  post_id: (bigint | null);
  tenant_id: (bigint | null);
}

export interface CompositeRelationsRow_posts {
  comments: CompositeRelationsRow_posts_comments[];
  post_id: (bigint | null);
  tenant_id: (bigint | null);
  title: (string | null);
  user_id: (bigint | null);
}

export interface CompositeRelationsRow {
  name: (string | null);
  posts: CompositeRelationsRow_posts[];
  tenant_id: (bigint | null);
  user_id: (bigint | null);
}

export interface WriteSummary {
  changes: bigint;
  lastInsertRowid: bigint;
}

export interface CreateManyRecord {
  email: (string | null);
  name: (string | null);
}

export interface UpsertManyRecord {
  email: (string | null);
  name: (string | null);
}

export interface UpdateManyRecord {
  id: bigint;
  name: (string | null);
}

export interface CreateUserRow {
  id: bigint;
}

export interface UpsertUserRow {
  id: bigint;
}

export interface UpdateUserRow {
  id: bigint;
}
const step_findAll_result = { node: "n0", path: "result" } as const;
const step_filterPaginateSort_result = { node: "n0", path: "result" } as const;
const step_findFirst_result = { node: "n0", path: "result" } as const;
const step_findUnique_result = { node: "n0", path: "result" } as const;
const step_nestedFindAll_benchmark_users = { node: "n0", path: "result" } as const;
const step_nestedFindAll_posts = { node: "n2", path: "result" } as const;
const step_nestedFindFirst_benchmark_users = { node: "n0", path: "result" } as const;
const step_nestedFindFirst_posts = { node: "n2", path: "result" } as const;
const step_nestedFindUnique_benchmark_users = { node: "n0", path: "result" } as const;
const step_nestedFindUnique_posts = { node: "n2", path: "result" } as const;
const step_nestedRelations_benchmark_users = { node: "n0", path: "result" } as const;
const step_nestedRelations_posts = { node: "n2", path: "result" } as const;
const step_nestedRelations_comments = { node: "n4", path: "result" } as const;
const step_compositeRelations_benchmark_tenant_users = { node: "n0", path: "result" } as const;
const step_compositeRelations_posts = { node: "n2", path: "result" } as const;
const step_compositeRelations_comments = { node: "n4", path: "result" } as const;
const step_createUser_result = { node: "n0", path: "result" } as const;
const step_upsertUser_result = { node: "n0", path: "result" } as const;
const step_updateUser_result = { node: "n0", path: "result" } as const;
export function bind(rt: lib.SqlRuntime) {
  const prepared_findAll_result = rt.statement("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100");
  const prepared_filterPaginateSort_result = rt.statement("SELECT id, title, content, published, author_id, created_at FROM benchmark_posts WHERE published = ? ORDER BY created_at DESC LIMIT 20 OFFSET 10");
  const prepared_findFirst_result = rt.statement("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1");
  const prepared_findUnique_result = rt.statement("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1");
  const prepared_nestedFindAll_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100");
  const prepared_nestedFindAll_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedFindFirst_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1");
  const prepared_nestedFindFirst_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedFindUnique_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1");
  const prepared_nestedFindUnique_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedRelations_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100");
  const prepared_nestedRelations_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedRelations_comments = rt.statement("SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_compositeRelations_benchmark_tenant_users = rt.statement("SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100");
  const prepared_compositeRelations_posts = rt.statement("SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY post_id ASC");
  const prepared_compositeRelations_comments = rt.statement("SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY comment_id ASC");
  const prepared_create_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?)", { write: true });
  const prepared_update_result = rt.statement("UPDATE benchmark_users SET name = ? WHERE id = ?", { write: true });
  const prepared_upsert_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", { write: true });
  const prepared_createMany_result = rt.statement("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt", { write: true });
  const prepared_upsertMany_result = rt.statement("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", { write: true });
  const prepared_updateMany_result = rt.statement("UPDATE benchmark_users AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', name JSON PATH '$.name')) AS v ON u.id = v.id SET u.name = JSON_UNQUOTE(v.name)", { write: true });
  const prepared_createUser_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id /*scp:pk=id;ai=id*/", { write: true });
  const prepared_upsertUser_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name) RETURNING id /*scp:pk=id;ai=id;conflict=email*/", { write: true });
  const prepared_createPost_result = rt.statement("INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)", { write: true });
  const prepared_updateUser_result = rt.statement("UPDATE benchmark_users SET name = ? WHERE id = ? RETURNING id /*scp:pk=id;ai=id*/", { write: true });
  const prepared_retitlePosts_result = rt.statement("UPDATE benchmark_posts SET title = ? WHERE author_id = ?", { write: true });
  const prepared_removeUser_result = rt.statement("DELETE FROM benchmark_users WHERE id = ?", { write: true });
  function findAll(): FindAllRow[] {
    const result: FindAllRow[] = [];
    {
      const rows = rt.query(prepared_findAll_result, []);
      for (const row of rows) {
        const item: FindAllRow = {
          email: lib.optString(step_findAll_result, row.email, "email", rows, row),
          id: lib.int64Field(step_findAll_result, row.id, "id", rows, row),
          name: lib.optString(step_findAll_result, row.name, "name", rows, row),
        };
        result.push(item);
      }
    }
    return result;
  }
  function filterPaginateSort(input: { published: bigint }): FilterPaginateSortRow[] {
    if (!Object.hasOwn(input, "published")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: published");
    const result: FilterPaginateSortRow[] = [];
    {
      const rows = rt.query(prepared_filterPaginateSort_result, [input.published]);
      for (const row of rows) {
        const item: FilterPaginateSortRow = {
          author_id: lib.optInt64(step_filterPaginateSort_result, row.author_id, "author_id", rows, row),
          content: lib.optString(step_filterPaginateSort_result, row.content, "content", rows, row),
          created_at: lib.optString(step_filterPaginateSort_result, row.created_at, "created_at", rows, row),
          id: lib.int64Field(step_filterPaginateSort_result, row.id, "id", rows, row),
          published: lib.optInt64(step_filterPaginateSort_result, row.published, "published", rows, row),
          title: lib.optString(step_filterPaginateSort_result, row.title, "title", rows, row),
        };
        result.push(item);
      }
    }
    return result;
  }
  function findFirst(input: { name: string }): (FindFirstRow | null) {
    if (!Object.hasOwn(input, "name")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: name");
    const row = lib.atMostOneRow(step_findFirst_result, rt.query(prepared_findFirst_result, [input.name]));
    if (row === null) return null;
    return {
      email: lib.optString(step_findFirst_result, row.email, "email"),
      id: lib.int64Field(step_findFirst_result, row.id, "id"),
      name: lib.optString(step_findFirst_result, row.name, "name"),
    };
  }
  function findUnique(input: { email: string }): (FindUniqueRow | null) {
    if (!Object.hasOwn(input, "email")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: email");
    const row = lib.atMostOneRow(step_findUnique_result, rt.query(prepared_findUnique_result, [input.email]));
    if (row === null) return null;
    return {
      email: lib.optString(step_findUnique_result, row.email, "email"),
      id: lib.int64Field(step_findUnique_result, row.id, "id"),
      name: lib.optString(step_findUnique_result, row.name, "name"),
    };
  }
  function nestedFindAll(): NestedFindAllRow[] {
    const benchmark_users: NestedFindAllRow[] = [];
    const benchmark_usersById = new Map<NonNullable<NestedFindAllRow["id"]>, NestedFindAllRow | NestedFindAllRow[]>();
    {
      const rows = rt.query(prepared_nestedFindAll_benchmark_users, []);
      for (const row of rows) {
        const item: NestedFindAllRow = {
          email: lib.optString(step_nestedFindAll_benchmark_users, row.email, "email", rows, row),
          id: lib.int64Field(step_nestedFindAll_benchmark_users, row.id, "id", rows, row),
          name: lib.optString(step_nestedFindAll_benchmark_users, row.name, "name", rows, row),
          posts: [],
        };
        benchmark_users.push(item);
        const prior = benchmark_usersById.get(item.id);
        if (!prior) {
          benchmark_usersById.set(item.id, item);
        } else if (Array.isArray(prior)) prior.push(item);
        else benchmark_usersById.set(item.id, [prior, item]);
      }
    }
    if (benchmark_usersById.size === 0) return benchmark_users;
    {
      const rows = rt.query(prepared_nestedFindAll_posts, [[...benchmark_usersById.keys()]]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedFindAll_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedFindAll_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedFindAll_posts, row.title, "title", rows, row);
        if (v_author_id === null) continue;
        const found = benchmark_usersById.get(v_author_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: NestedFindAllRow_posts = { author_id: v_author_id, id: v_id, title: v_title };
          owner.posts.push(item);
        }
      }
    }
    return benchmark_users;
  }
  function nestedFindFirst(input: { name: string }): (NestedFindFirstRow | null) {
    if (!Object.hasOwn(input, "name")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: name");
    const row = lib.atMostOneRow(step_nestedFindFirst_benchmark_users, rt.query(prepared_nestedFindFirst_benchmark_users, [input.name]));
    if (row === null) return null;
    const benchmark_users: NestedFindFirstRow = {
      email: lib.optString(step_nestedFindFirst_benchmark_users, row.email, "email"),
      id: lib.int64Field(step_nestedFindFirst_benchmark_users, row.id, "id"),
      name: lib.optString(step_nestedFindFirst_benchmark_users, row.name, "name"),
      posts: [],
    };
    const benchmark_usersKeys = [benchmark_users.id];
    {
      const rows = rt.query(prepared_nestedFindFirst_posts, [benchmark_usersKeys]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedFindFirst_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedFindFirst_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedFindFirst_posts, row.title, "title", rows, row);
        if (v_author_id !== benchmark_users.id) continue;
        const item: NestedFindFirstRow_posts = { author_id: v_author_id, id: v_id, title: v_title };
        benchmark_users.posts.push(item);
      }
    }
    return benchmark_users;
  }
  function nestedFindUnique(input: { email: string }): (NestedFindUniqueRow | null) {
    if (!Object.hasOwn(input, "email")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: email");
    const row = lib.atMostOneRow(step_nestedFindUnique_benchmark_users, rt.query(prepared_nestedFindUnique_benchmark_users, [input.email]));
    if (row === null) return null;
    const benchmark_users: NestedFindUniqueRow = {
      email: lib.optString(step_nestedFindUnique_benchmark_users, row.email, "email"),
      id: lib.int64Field(step_nestedFindUnique_benchmark_users, row.id, "id"),
      name: lib.optString(step_nestedFindUnique_benchmark_users, row.name, "name"),
      posts: [],
    };
    const benchmark_usersKeys = [benchmark_users.id];
    {
      const rows = rt.query(prepared_nestedFindUnique_posts, [benchmark_usersKeys]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedFindUnique_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedFindUnique_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedFindUnique_posts, row.title, "title", rows, row);
        if (v_author_id !== benchmark_users.id) continue;
        const item: NestedFindUniqueRow_posts = { author_id: v_author_id, id: v_id, title: v_title };
        benchmark_users.posts.push(item);
      }
    }
    return benchmark_users;
  }
  function nestedRelations(): NestedRelationsRow[] {
    const benchmark_users: NestedRelationsRow[] = [];
    const benchmark_usersById = new Map<NonNullable<NestedRelationsRow["id"]>, NestedRelationsRow | NestedRelationsRow[]>();
    {
      const rows = rt.query(prepared_nestedRelations_benchmark_users, []);
      for (const row of rows) {
        const item: NestedRelationsRow = {
          email: lib.optString(step_nestedRelations_benchmark_users, row.email, "email", rows, row),
          id: lib.int64Field(step_nestedRelations_benchmark_users, row.id, "id", rows, row),
          name: lib.optString(step_nestedRelations_benchmark_users, row.name, "name", rows, row),
          posts: [],
        };
        benchmark_users.push(item);
        const prior = benchmark_usersById.get(item.id);
        if (!prior) {
          benchmark_usersById.set(item.id, item);
        } else if (Array.isArray(prior)) prior.push(item);
        else benchmark_usersById.set(item.id, [prior, item]);
      }
    }
    if (benchmark_usersById.size === 0) return benchmark_users;
    const postsById = new Map<NonNullable<NestedRelationsRow_posts["id"]>, NestedRelationsRow_posts | NestedRelationsRow_posts[]>();
    {
      const rows = rt.query(prepared_nestedRelations_posts, [[...benchmark_usersById.keys()]]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedRelations_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedRelations_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedRelations_posts, row.title, "title", rows, row);
        if (v_author_id === null) continue;
        const found = benchmark_usersById.get(v_author_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: NestedRelationsRow_posts = { author_id: v_author_id, id: v_id, title: v_title, comments: [] };
          owner.posts.push(item);
          const prior = postsById.get(item.id);
          if (!prior) {
            postsById.set(item.id, item);
          } else if (Array.isArray(prior)) prior.push(item);
          else postsById.set(item.id, [prior, item]);
        }
      }
    }
    if (postsById.size === 0) return benchmark_users;
    {
      const rows = rt.query(prepared_nestedRelations_comments, [[...postsById.keys()]]);
      for (const row of rows) {
        const v_body = lib.optString(step_nestedRelations_comments, row.body, "body", rows, row);
        const v_id2 = lib.int64Field(step_nestedRelations_comments, row.id, "id", rows, row);
        const v_post_id = lib.optInt64(step_nestedRelations_comments, row.post_id, "post_id", rows, row);
        if (v_post_id === null) continue;
        const found = postsById.get(v_post_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: NestedRelationsRow_posts_comments = { body: v_body, id: v_id2, post_id: v_post_id };
          owner.comments.push(item);
        }
      }
    }
    return benchmark_users;
  }
  function compositeRelations(): CompositeRelationsRow[] {
    const benchmark_tenant_users: CompositeRelationsRow[] = [];
    const benchmark_tenant_usersByTenant_idAndUser_id = new Map<NonNullable<CompositeRelationsRow["tenant_id"]>, Map<NonNullable<CompositeRelationsRow["user_id"]>, CompositeRelationsRow | CompositeRelationsRow[]>>();
    const benchmark_tenant_usersByTenant_idAndUser_idKeys: [NonNullable<CompositeRelationsRow["tenant_id"]>, NonNullable<CompositeRelationsRow["user_id"]>][] = [];
    {
      const rows = rt.query(prepared_compositeRelations_benchmark_tenant_users, []);
      for (const row of rows) {
        const item: CompositeRelationsRow = {
          name: lib.optString(step_compositeRelations_benchmark_tenant_users, row.name, "name", rows, row),
          tenant_id: lib.optInt64(step_compositeRelations_benchmark_tenant_users, row.tenant_id, "tenant_id", rows, row),
          user_id: lib.optInt64(step_compositeRelations_benchmark_tenant_users, row.user_id, "user_id", rows, row),
          posts: [],
        };
        benchmark_tenant_users.push(item);
        if (item.tenant_id === null || item.user_id === null) continue;
        let level0 = benchmark_tenant_usersByTenant_idAndUser_id.get(item.tenant_id);
        if (!level0) {
          level0 = new Map<NonNullable<CompositeRelationsRow["user_id"]>, CompositeRelationsRow | CompositeRelationsRow[]>();
          benchmark_tenant_usersByTenant_idAndUser_id.set(item.tenant_id, level0);
        }
        const prior = level0.get(item.user_id);
        if (!prior) {
          level0.set(item.user_id, item);
          benchmark_tenant_usersByTenant_idAndUser_idKeys.push([item.tenant_id, item.user_id]);
        } else if (Array.isArray(prior)) prior.push(item);
        else level0.set(item.user_id, [prior, item]);
      }
    }
    if (benchmark_tenant_usersByTenant_idAndUser_id.size === 0) return benchmark_tenant_users;
    const postsByTenant_idAndPost_id = new Map<NonNullable<CompositeRelationsRow_posts["tenant_id"]>, Map<NonNullable<CompositeRelationsRow_posts["post_id"]>, CompositeRelationsRow_posts | CompositeRelationsRow_posts[]>>();
    const postsByTenant_idAndPost_idKeys: [NonNullable<CompositeRelationsRow_posts["tenant_id"]>, NonNullable<CompositeRelationsRow_posts["post_id"]>][] = [];
    {
      const rows = rt.query(prepared_compositeRelations_posts, [benchmark_tenant_usersByTenant_idAndUser_idKeys]);
      for (const row of rows) {
        const v_post_id = lib.optInt64(step_compositeRelations_posts, row.post_id, "post_id", rows, row);
        const v_tenant_id = lib.optInt64(step_compositeRelations_posts, row.tenant_id, "tenant_id", rows, row);
        const v_title = lib.optString(step_compositeRelations_posts, row.title, "title", rows, row);
        const v_user_id = lib.optInt64(step_compositeRelations_posts, row.user_id, "user_id", rows, row);
        if (v_tenant_id === null || v_user_id === null) continue;
        const found = benchmark_tenant_usersByTenant_idAndUser_id.get(v_tenant_id)?.get(v_user_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: CompositeRelationsRow_posts = { post_id: v_post_id, tenant_id: v_tenant_id, title: v_title, user_id: v_user_id, comments: [] };
          owner.posts.push(item);
          if (item.tenant_id === null || item.post_id === null) continue;
          let level0 = postsByTenant_idAndPost_id.get(item.tenant_id);
          if (!level0) {
            level0 = new Map<NonNullable<CompositeRelationsRow_posts["post_id"]>, CompositeRelationsRow_posts | CompositeRelationsRow_posts[]>();
            postsByTenant_idAndPost_id.set(item.tenant_id, level0);
          }
          const prior = level0.get(item.post_id);
          if (!prior) {
            level0.set(item.post_id, item);
            postsByTenant_idAndPost_idKeys.push([item.tenant_id, item.post_id]);
          } else if (Array.isArray(prior)) prior.push(item);
          else level0.set(item.post_id, [prior, item]);
        }
      }
    }
    if (postsByTenant_idAndPost_id.size === 0) return benchmark_tenant_users;
    {
      const rows = rt.query(prepared_compositeRelations_comments, [postsByTenant_idAndPost_idKeys]);
      for (const row of rows) {
        const v_body = lib.optString(step_compositeRelations_comments, row.body, "body", rows, row);
        const v_comment_id = lib.optInt64(step_compositeRelations_comments, row.comment_id, "comment_id", rows, row);
        const v_post_id2 = lib.optInt64(step_compositeRelations_comments, row.post_id, "post_id", rows, row);
        const v_tenant_id2 = lib.optInt64(step_compositeRelations_comments, row.tenant_id, "tenant_id", rows, row);
        if (v_tenant_id2 === null || v_post_id2 === null) continue;
        const found = postsByTenant_idAndPost_id.get(v_tenant_id2)?.get(v_post_id2);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: CompositeRelationsRow_posts_comments = { body: v_body, comment_id: v_comment_id, post_id: v_post_id2, tenant_id: v_tenant_id2 };
          owner.comments.push(item);
        }
      }
    }
    return benchmark_tenant_users;
  }
  function create(input: { email?: (string | null); name?: (string | null) }): WriteSummary {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    return rt.run(prepared_create_result, [arg_email, arg_name]);
  }
  function update(input: { id: bigint; name?: (string | null) }): WriteSummary {
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    if (!Object.hasOwn(input, "id")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: id");
    return rt.run(prepared_update_result, [arg_name, input.id]);
  }
  function upsert(input: { email?: (string | null); name?: (string | null) }): WriteSummary {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    return rt.run(prepared_upsert_result, [arg_email, arg_name]);
  }
  function createMany(input: { rows: CreateManyRecord[] }): WriteSummary {
    if (!Object.hasOwn(input, "rows")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: rows");
    return rt.run(prepared_createMany_result, [input.rows]);
  }
  function upsertMany(input: { rows: UpsertManyRecord[] }): WriteSummary {
    if (!Object.hasOwn(input, "rows")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: rows");
    return rt.run(prepared_upsertMany_result, [input.rows]);
  }
  function updateMany(input: { rows: UpdateManyRecord[] }): WriteSummary {
    if (!Object.hasOwn(input, "rows")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: rows");
    return rt.run(prepared_updateMany_result, [input.rows]);
  }
  function createUser(input: { email?: (string | null); name?: (string | null) }): CreateUserRow {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    const row = lib.exactlyOneRow(step_createUser_result, rt.query(prepared_createUser_result, [arg_email, arg_name]));
    return {
      id: lib.int64Field(step_createUser_result, row.id, "id"),
    };
  }
  function upsertUser(input: { email?: (string | null); name?: (string | null) }): UpsertUserRow {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    const row = lib.exactlyOneRow(step_upsertUser_result, rt.query(prepared_upsertUser_result, [arg_email, arg_name]));
    return {
      id: lib.int64Field(step_upsertUser_result, row.id, "id"),
    };
  }
  function createPost(input: { authorId?: (bigint | null); title?: (string | null) }): WriteSummary {
    const arg_authorId = Object.hasOwn(input, "authorId") ? input.authorId ?? null : null;
    const arg_title = Object.hasOwn(input, "title") ? input.title ?? null : null;
    return rt.run(prepared_createPost_result, [arg_authorId, arg_title]);
  }
  function updateUser(input: { id: bigint; name?: (string | null) }): (UpdateUserRow | null) {
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    if (!Object.hasOwn(input, "id")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: id");
    const row = lib.atMostOneRow(step_updateUser_result, rt.query(prepared_updateUser_result, [arg_name, input.id]));
    if (row === null) return null;
    return {
      id: lib.int64Field(step_updateUser_result, row.id, "id"),
    };
  }
  function retitlePosts(input: { authorId: bigint; title?: (string | null) }): WriteSummary {
    const arg_title = Object.hasOwn(input, "title") ? input.title ?? null : null;
    if (!Object.hasOwn(input, "authorId")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: authorId");
    return rt.run(prepared_retitlePosts_result, [arg_title, input.authorId]);
  }
  function removeUser(input: { id: bigint }): WriteSummary {
    if (!Object.hasOwn(input, "id")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: id");
    return rt.run(prepared_removeUser_result, [input.id]);
  }
  return { findAll, filterPaginateSort, findFirst, findUnique, nestedFindAll, nestedFindFirst, nestedFindUnique, nestedRelations, compositeRelations, create, update, upsert, createMany, upsertMany, updateMany, createUser, upsertUser, createPost, updateUser, retitlePosts, removeUser };
}
export function bindAsync(rt: lib.AsyncSqlRuntime) {
  const prepared_findAll_result = rt.statement("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100");
  const prepared_filterPaginateSort_result = rt.statement("SELECT id, title, content, published, author_id, created_at FROM benchmark_posts WHERE published = ? ORDER BY created_at DESC LIMIT 20 OFFSET 10");
  const prepared_findFirst_result = rt.statement("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1");
  const prepared_findUnique_result = rt.statement("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1");
  const prepared_nestedFindAll_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100");
  const prepared_nestedFindAll_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedFindFirst_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1");
  const prepared_nestedFindFirst_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedFindUnique_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1");
  const prepared_nestedFindUnique_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedRelations_benchmark_users = rt.statement("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100");
  const prepared_nestedRelations_posts = rt.statement("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_nestedRelations_comments = rt.statement("SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC");
  const prepared_compositeRelations_benchmark_tenant_users = rt.statement("SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100");
  const prepared_compositeRelations_posts = rt.statement("SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY post_id ASC");
  const prepared_compositeRelations_comments = rt.statement("SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY comment_id ASC");
  const prepared_create_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?)", { write: true });
  const prepared_update_result = rt.statement("UPDATE benchmark_users SET name = ? WHERE id = ?", { write: true });
  const prepared_upsert_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", { write: true });
  const prepared_createMany_result = rt.statement("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt", { write: true });
  const prepared_upsertMany_result = rt.statement("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", { write: true });
  const prepared_updateMany_result = rt.statement("UPDATE benchmark_users AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', name JSON PATH '$.name')) AS v ON u.id = v.id SET u.name = JSON_UNQUOTE(v.name)", { write: true });
  const prepared_createUser_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id /*scp:pk=id;ai=id*/", { write: true });
  const prepared_upsertUser_result = rt.statement("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name) RETURNING id /*scp:pk=id;ai=id;conflict=email*/", { write: true });
  const prepared_createPost_result = rt.statement("INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)", { write: true });
  const prepared_updateUser_result = rt.statement("UPDATE benchmark_users SET name = ? WHERE id = ? RETURNING id /*scp:pk=id;ai=id*/", { write: true });
  const prepared_retitlePosts_result = rt.statement("UPDATE benchmark_posts SET title = ? WHERE author_id = ?", { write: true });
  const prepared_removeUser_result = rt.statement("DELETE FROM benchmark_users WHERE id = ?", { write: true });
  async function findAll(): Promise<FindAllRow[]> {
    const result: FindAllRow[] = [];
    {
      const rows = await rt.query(prepared_findAll_result, []);
      for (const row of rows) {
        const item: FindAllRow = {
          email: lib.optString(step_findAll_result, row.email, "email", rows, row),
          id: lib.int64Field(step_findAll_result, row.id, "id", rows, row),
          name: lib.optString(step_findAll_result, row.name, "name", rows, row),
        };
        result.push(item);
      }
    }
    return result;
  }
  async function filterPaginateSort(input: { published: bigint }): Promise<FilterPaginateSortRow[]> {
    if (!Object.hasOwn(input, "published")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: published");
    const result: FilterPaginateSortRow[] = [];
    {
      const rows = await rt.query(prepared_filterPaginateSort_result, [input.published]);
      for (const row of rows) {
        const item: FilterPaginateSortRow = {
          author_id: lib.optInt64(step_filterPaginateSort_result, row.author_id, "author_id", rows, row),
          content: lib.optString(step_filterPaginateSort_result, row.content, "content", rows, row),
          created_at: lib.optString(step_filterPaginateSort_result, row.created_at, "created_at", rows, row),
          id: lib.int64Field(step_filterPaginateSort_result, row.id, "id", rows, row),
          published: lib.optInt64(step_filterPaginateSort_result, row.published, "published", rows, row),
          title: lib.optString(step_filterPaginateSort_result, row.title, "title", rows, row),
        };
        result.push(item);
      }
    }
    return result;
  }
  async function findFirst(input: { name: string }): Promise<(FindFirstRow | null)> {
    if (!Object.hasOwn(input, "name")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: name");
    const row = lib.atMostOneRow(step_findFirst_result, await rt.query(prepared_findFirst_result, [input.name]));
    if (row === null) return null;
    return {
      email: lib.optString(step_findFirst_result, row.email, "email"),
      id: lib.int64Field(step_findFirst_result, row.id, "id"),
      name: lib.optString(step_findFirst_result, row.name, "name"),
    };
  }
  async function findUnique(input: { email: string }): Promise<(FindUniqueRow | null)> {
    if (!Object.hasOwn(input, "email")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: email");
    const row = lib.atMostOneRow(step_findUnique_result, await rt.query(prepared_findUnique_result, [input.email]));
    if (row === null) return null;
    return {
      email: lib.optString(step_findUnique_result, row.email, "email"),
      id: lib.int64Field(step_findUnique_result, row.id, "id"),
      name: lib.optString(step_findUnique_result, row.name, "name"),
    };
  }
  async function nestedFindAll(): Promise<NestedFindAllRow[]> {
    const benchmark_users: NestedFindAllRow[] = [];
    const benchmark_usersById = new Map<NonNullable<NestedFindAllRow["id"]>, NestedFindAllRow | NestedFindAllRow[]>();
    {
      const rows = await rt.query(prepared_nestedFindAll_benchmark_users, []);
      for (const row of rows) {
        const item: NestedFindAllRow = {
          email: lib.optString(step_nestedFindAll_benchmark_users, row.email, "email", rows, row),
          id: lib.int64Field(step_nestedFindAll_benchmark_users, row.id, "id", rows, row),
          name: lib.optString(step_nestedFindAll_benchmark_users, row.name, "name", rows, row),
          posts: [],
        };
        benchmark_users.push(item);
        const prior = benchmark_usersById.get(item.id);
        if (!prior) {
          benchmark_usersById.set(item.id, item);
        } else if (Array.isArray(prior)) prior.push(item);
        else benchmark_usersById.set(item.id, [prior, item]);
      }
    }
    if (benchmark_usersById.size === 0) return benchmark_users;
    {
      const rows = await rt.query(prepared_nestedFindAll_posts, [[...benchmark_usersById.keys()]]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedFindAll_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedFindAll_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedFindAll_posts, row.title, "title", rows, row);
        if (v_author_id === null) continue;
        const found = benchmark_usersById.get(v_author_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: NestedFindAllRow_posts = { author_id: v_author_id, id: v_id, title: v_title };
          owner.posts.push(item);
        }
      }
    }
    return benchmark_users;
  }
  async function nestedFindFirst(input: { name: string }): Promise<(NestedFindFirstRow | null)> {
    if (!Object.hasOwn(input, "name")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: name");
    const row = lib.atMostOneRow(step_nestedFindFirst_benchmark_users, await rt.query(prepared_nestedFindFirst_benchmark_users, [input.name]));
    if (row === null) return null;
    const benchmark_users: NestedFindFirstRow = {
      email: lib.optString(step_nestedFindFirst_benchmark_users, row.email, "email"),
      id: lib.int64Field(step_nestedFindFirst_benchmark_users, row.id, "id"),
      name: lib.optString(step_nestedFindFirst_benchmark_users, row.name, "name"),
      posts: [],
    };
    const benchmark_usersKeys = [benchmark_users.id];
    {
      const rows = await rt.query(prepared_nestedFindFirst_posts, [benchmark_usersKeys]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedFindFirst_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedFindFirst_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedFindFirst_posts, row.title, "title", rows, row);
        if (v_author_id !== benchmark_users.id) continue;
        const item: NestedFindFirstRow_posts = { author_id: v_author_id, id: v_id, title: v_title };
        benchmark_users.posts.push(item);
      }
    }
    return benchmark_users;
  }
  async function nestedFindUnique(input: { email: string }): Promise<(NestedFindUniqueRow | null)> {
    if (!Object.hasOwn(input, "email")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: email");
    const row = lib.atMostOneRow(step_nestedFindUnique_benchmark_users, await rt.query(prepared_nestedFindUnique_benchmark_users, [input.email]));
    if (row === null) return null;
    const benchmark_users: NestedFindUniqueRow = {
      email: lib.optString(step_nestedFindUnique_benchmark_users, row.email, "email"),
      id: lib.int64Field(step_nestedFindUnique_benchmark_users, row.id, "id"),
      name: lib.optString(step_nestedFindUnique_benchmark_users, row.name, "name"),
      posts: [],
    };
    const benchmark_usersKeys = [benchmark_users.id];
    {
      const rows = await rt.query(prepared_nestedFindUnique_posts, [benchmark_usersKeys]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedFindUnique_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedFindUnique_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedFindUnique_posts, row.title, "title", rows, row);
        if (v_author_id !== benchmark_users.id) continue;
        const item: NestedFindUniqueRow_posts = { author_id: v_author_id, id: v_id, title: v_title };
        benchmark_users.posts.push(item);
      }
    }
    return benchmark_users;
  }
  async function nestedRelations(): Promise<NestedRelationsRow[]> {
    const benchmark_users: NestedRelationsRow[] = [];
    const benchmark_usersById = new Map<NonNullable<NestedRelationsRow["id"]>, NestedRelationsRow | NestedRelationsRow[]>();
    {
      const rows = await rt.query(prepared_nestedRelations_benchmark_users, []);
      for (const row of rows) {
        const item: NestedRelationsRow = {
          email: lib.optString(step_nestedRelations_benchmark_users, row.email, "email", rows, row),
          id: lib.int64Field(step_nestedRelations_benchmark_users, row.id, "id", rows, row),
          name: lib.optString(step_nestedRelations_benchmark_users, row.name, "name", rows, row),
          posts: [],
        };
        benchmark_users.push(item);
        const prior = benchmark_usersById.get(item.id);
        if (!prior) {
          benchmark_usersById.set(item.id, item);
        } else if (Array.isArray(prior)) prior.push(item);
        else benchmark_usersById.set(item.id, [prior, item]);
      }
    }
    if (benchmark_usersById.size === 0) return benchmark_users;
    const postsById = new Map<NonNullable<NestedRelationsRow_posts["id"]>, NestedRelationsRow_posts | NestedRelationsRow_posts[]>();
    {
      const rows = await rt.query(prepared_nestedRelations_posts, [[...benchmark_usersById.keys()]]);
      for (const row of rows) {
        const v_author_id = lib.optInt64(step_nestedRelations_posts, row.author_id, "author_id", rows, row);
        const v_id = lib.int64Field(step_nestedRelations_posts, row.id, "id", rows, row);
        const v_title = lib.optString(step_nestedRelations_posts, row.title, "title", rows, row);
        if (v_author_id === null) continue;
        const found = benchmark_usersById.get(v_author_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: NestedRelationsRow_posts = { author_id: v_author_id, id: v_id, title: v_title, comments: [] };
          owner.posts.push(item);
          const prior = postsById.get(item.id);
          if (!prior) {
            postsById.set(item.id, item);
          } else if (Array.isArray(prior)) prior.push(item);
          else postsById.set(item.id, [prior, item]);
        }
      }
    }
    if (postsById.size === 0) return benchmark_users;
    {
      const rows = await rt.query(prepared_nestedRelations_comments, [[...postsById.keys()]]);
      for (const row of rows) {
        const v_body = lib.optString(step_nestedRelations_comments, row.body, "body", rows, row);
        const v_id2 = lib.int64Field(step_nestedRelations_comments, row.id, "id", rows, row);
        const v_post_id = lib.optInt64(step_nestedRelations_comments, row.post_id, "post_id", rows, row);
        if (v_post_id === null) continue;
        const found = postsById.get(v_post_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: NestedRelationsRow_posts_comments = { body: v_body, id: v_id2, post_id: v_post_id };
          owner.comments.push(item);
        }
      }
    }
    return benchmark_users;
  }
  async function compositeRelations(): Promise<CompositeRelationsRow[]> {
    const benchmark_tenant_users: CompositeRelationsRow[] = [];
    const benchmark_tenant_usersByTenant_idAndUser_id = new Map<NonNullable<CompositeRelationsRow["tenant_id"]>, Map<NonNullable<CompositeRelationsRow["user_id"]>, CompositeRelationsRow | CompositeRelationsRow[]>>();
    const benchmark_tenant_usersByTenant_idAndUser_idKeys: [NonNullable<CompositeRelationsRow["tenant_id"]>, NonNullable<CompositeRelationsRow["user_id"]>][] = [];
    {
      const rows = await rt.query(prepared_compositeRelations_benchmark_tenant_users, []);
      for (const row of rows) {
        const item: CompositeRelationsRow = {
          name: lib.optString(step_compositeRelations_benchmark_tenant_users, row.name, "name", rows, row),
          tenant_id: lib.optInt64(step_compositeRelations_benchmark_tenant_users, row.tenant_id, "tenant_id", rows, row),
          user_id: lib.optInt64(step_compositeRelations_benchmark_tenant_users, row.user_id, "user_id", rows, row),
          posts: [],
        };
        benchmark_tenant_users.push(item);
        if (item.tenant_id === null || item.user_id === null) continue;
        let level0 = benchmark_tenant_usersByTenant_idAndUser_id.get(item.tenant_id);
        if (!level0) {
          level0 = new Map<NonNullable<CompositeRelationsRow["user_id"]>, CompositeRelationsRow | CompositeRelationsRow[]>();
          benchmark_tenant_usersByTenant_idAndUser_id.set(item.tenant_id, level0);
        }
        const prior = level0.get(item.user_id);
        if (!prior) {
          level0.set(item.user_id, item);
          benchmark_tenant_usersByTenant_idAndUser_idKeys.push([item.tenant_id, item.user_id]);
        } else if (Array.isArray(prior)) prior.push(item);
        else level0.set(item.user_id, [prior, item]);
      }
    }
    if (benchmark_tenant_usersByTenant_idAndUser_id.size === 0) return benchmark_tenant_users;
    const postsByTenant_idAndPost_id = new Map<NonNullable<CompositeRelationsRow_posts["tenant_id"]>, Map<NonNullable<CompositeRelationsRow_posts["post_id"]>, CompositeRelationsRow_posts | CompositeRelationsRow_posts[]>>();
    const postsByTenant_idAndPost_idKeys: [NonNullable<CompositeRelationsRow_posts["tenant_id"]>, NonNullable<CompositeRelationsRow_posts["post_id"]>][] = [];
    {
      const rows = await rt.query(prepared_compositeRelations_posts, [benchmark_tenant_usersByTenant_idAndUser_idKeys]);
      for (const row of rows) {
        const v_post_id = lib.optInt64(step_compositeRelations_posts, row.post_id, "post_id", rows, row);
        const v_tenant_id = lib.optInt64(step_compositeRelations_posts, row.tenant_id, "tenant_id", rows, row);
        const v_title = lib.optString(step_compositeRelations_posts, row.title, "title", rows, row);
        const v_user_id = lib.optInt64(step_compositeRelations_posts, row.user_id, "user_id", rows, row);
        if (v_tenant_id === null || v_user_id === null) continue;
        const found = benchmark_tenant_usersByTenant_idAndUser_id.get(v_tenant_id)?.get(v_user_id);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: CompositeRelationsRow_posts = { post_id: v_post_id, tenant_id: v_tenant_id, title: v_title, user_id: v_user_id, comments: [] };
          owner.posts.push(item);
          if (item.tenant_id === null || item.post_id === null) continue;
          let level0 = postsByTenant_idAndPost_id.get(item.tenant_id);
          if (!level0) {
            level0 = new Map<NonNullable<CompositeRelationsRow_posts["post_id"]>, CompositeRelationsRow_posts | CompositeRelationsRow_posts[]>();
            postsByTenant_idAndPost_id.set(item.tenant_id, level0);
          }
          const prior = level0.get(item.post_id);
          if (!prior) {
            level0.set(item.post_id, item);
            postsByTenant_idAndPost_idKeys.push([item.tenant_id, item.post_id]);
          } else if (Array.isArray(prior)) prior.push(item);
          else level0.set(item.post_id, [prior, item]);
        }
      }
    }
    if (postsByTenant_idAndPost_id.size === 0) return benchmark_tenant_users;
    {
      const rows = await rt.query(prepared_compositeRelations_comments, [postsByTenant_idAndPost_idKeys]);
      for (const row of rows) {
        const v_body = lib.optString(step_compositeRelations_comments, row.body, "body", rows, row);
        const v_comment_id = lib.optInt64(step_compositeRelations_comments, row.comment_id, "comment_id", rows, row);
        const v_post_id2 = lib.optInt64(step_compositeRelations_comments, row.post_id, "post_id", rows, row);
        const v_tenant_id2 = lib.optInt64(step_compositeRelations_comments, row.tenant_id, "tenant_id", rows, row);
        if (v_tenant_id2 === null || v_post_id2 === null) continue;
        const found = postsByTenant_idAndPost_id.get(v_tenant_id2)?.get(v_post_id2);
        if (!found) continue;
        const multiple = Array.isArray(found);
        const last = multiple ? found.length - 1 : 0;
        for (let i = 0; i <= last; i++) {
          const owner = multiple ? found[i]! : found;
          const item: CompositeRelationsRow_posts_comments = { body: v_body, comment_id: v_comment_id, post_id: v_post_id2, tenant_id: v_tenant_id2 };
          owner.comments.push(item);
        }
      }
    }
    return benchmark_tenant_users;
  }
  async function create(input: { email?: (string | null); name?: (string | null) }): Promise<WriteSummary> {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    return await rt.run(prepared_create_result, [arg_email, arg_name]);
  }
  async function update(input: { id: bigint; name?: (string | null) }): Promise<WriteSummary> {
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    if (!Object.hasOwn(input, "id")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: id");
    return await rt.run(prepared_update_result, [arg_name, input.id]);
  }
  async function upsert(input: { email?: (string | null); name?: (string | null) }): Promise<WriteSummary> {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    return await rt.run(prepared_upsert_result, [arg_email, arg_name]);
  }
  async function createMany(input: { rows: CreateManyRecord[] }): Promise<WriteSummary> {
    if (!Object.hasOwn(input, "rows")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: rows");
    return await rt.run(prepared_createMany_result, [input.rows]);
  }
  async function upsertMany(input: { rows: UpsertManyRecord[] }): Promise<WriteSummary> {
    if (!Object.hasOwn(input, "rows")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: rows");
    return await rt.run(prepared_upsertMany_result, [input.rows]);
  }
  async function updateMany(input: { rows: UpdateManyRecord[] }): Promise<WriteSummary> {
    if (!Object.hasOwn(input, "rows")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: rows");
    return await rt.run(prepared_updateMany_result, [input.rows]);
  }
  async function createUser(input: { email?: (string | null); name?: (string | null) }): Promise<CreateUserRow> {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    const row = lib.exactlyOneRow(step_createUser_result, await rt.query(prepared_createUser_result, [arg_email, arg_name]));
    return {
      id: lib.int64Field(step_createUser_result, row.id, "id"),
    };
  }
  async function upsertUser(input: { email?: (string | null); name?: (string | null) }): Promise<UpsertUserRow> {
    const arg_email = Object.hasOwn(input, "email") ? input.email ?? null : null;
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    const row = lib.exactlyOneRow(step_upsertUser_result, await rt.query(prepared_upsertUser_result, [arg_email, arg_name]));
    return {
      id: lib.int64Field(step_upsertUser_result, row.id, "id"),
    };
  }
  async function createPost(input: { authorId?: (bigint | null); title?: (string | null) }): Promise<WriteSummary> {
    const arg_authorId = Object.hasOwn(input, "authorId") ? input.authorId ?? null : null;
    const arg_title = Object.hasOwn(input, "title") ? input.title ?? null : null;
    return await rt.run(prepared_createPost_result, [arg_authorId, arg_title]);
  }
  async function updateUser(input: { id: bigint; name?: (string | null) }): Promise<(UpdateUserRow | null)> {
    const arg_name = Object.hasOwn(input, "name") ? input.name ?? null : null;
    if (!Object.hasOwn(input, "id")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: id");
    const row = lib.atMostOneRow(step_updateUser_result, await rt.query(prepared_updateUser_result, [arg_name, input.id]));
    if (row === null) return null;
    return {
      id: lib.int64Field(step_updateUser_result, row.id, "id"),
    };
  }
  async function retitlePosts(input: { authorId: bigint; title?: (string | null) }): Promise<WriteSummary> {
    const arg_title = Object.hasOwn(input, "title") ? input.title ?? null : null;
    if (!Object.hasOwn(input, "authorId")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: authorId");
    return await rt.run(prepared_retitlePosts_result, [arg_title, input.authorId]);
  }
  async function removeUser(input: { id: bigint }): Promise<WriteSummary> {
    if (!Object.hasOwn(input, "id")) throw new ExprFailure("UNKNOWN_BINDING", "unknown binding: id");
    return await rt.run(prepared_removeUser_result, [input.id]);
  }
  return { findAll, filterPaginateSort, findFirst, findUnique, nestedFindAll, nestedFindFirst, nestedFindUnique, nestedRelations, compositeRelations, create, update, upsert, createMany, upsertMany, updateMany, createUser, upsertUser, createPost, updateUser, retitlePosts, removeUser };
}
