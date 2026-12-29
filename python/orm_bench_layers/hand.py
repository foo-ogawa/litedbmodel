"""The hand-written side: the same statements, results and checks, over the rows of a leaf (layer 1) and over ``psycopg``
or ``pymysql`` (layer 2). Both give rows as tuples, which ``users_of`` reads for either; the other functions are of layer 2."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Sequence

from . import replay


# @implements BENCH-2
@dataclass(slots=True)
class User:
    id: int
    email: Optional[str]
    name: Optional[str]


# @implements BENCH-2
@dataclass(slots=True)
class UserWithPosts:
    id: int
    email: Optional[str]
    name: Optional[str]
    posts: List["Post"] = field(default_factory=list)


# @implements BENCH-2
@dataclass(slots=True)
class Post:
    id: int
    title: Optional[str]
    content: Optional[str]
    published: Optional[int]
    author_id: Optional[int]
    created_at: Optional[str]
    comments: List["Comment"] = field(default_factory=list)


# @implements BENCH-2
@dataclass(slots=True)
class Comment:
    id: int
    body: Optional[str]
    post_id: Optional[int]


# @implements BENCH-2
@dataclass(slots=True)
class TenantUser:
    tenant_id: int
    user_id: int
    name: Optional[str]
    posts: List["TenantPost"] = field(default_factory=list)


# @implements BENCH-2
@dataclass(slots=True)
class TenantPost:
    tenant_id: int
    post_id: int
    user_id: Optional[int]
    title: Optional[str]
    comments: List["TenantComment"] = field(default_factory=list)


# @implements BENCH-2
@dataclass(slots=True)
class TenantComment:
    tenant_id: int
    comment_id: int
    post_id: Optional[int]
    body: Optional[str]


# @implements BENCH-2
@dataclass(slots=True)
class Written:
    key: List[str]
    values: List[List[int]]


# @implements BENCH-2
_USER = (int, str, str)
# @implements BENCH-2
_POST = (int, str, str, int, int, str)
# @implements BENCH-2
_COMMENT = (int, str, int)
# @implements BENCH-2
_TENANT_USER = (int, int, str)
# @implements BENCH-2
_TENANT_POST = (int, int, int, str)
# @implements BENCH-2
_TENANT_COMMENT = (int, int, int, str)


# @implements BENCH-2
def _checked(rows: Sequence[tuple], types: Sequence[type]) -> Sequence[tuple]:
    """``rows``, whose columns are of ``types``: a column of a statement has one type, which its first value has."""
    for i, want in enumerate(types):
        first = next((row[i] for row in rows if row[i] is not None), None)
        if first is not None and type(first) is not want:
            raise TypeError(f"column {i}: expected {want.__name__}, got {type(first).__name__}")
    return rows


# @implements BENCH-2
def _null(what: str) -> TypeError:
    return TypeError(f"{what}: the key is null")


# @implements BENCH-2
def users_of(rows: Sequence[tuple], cls: Any = User) -> List[Any]:
    out = []
    for id, email, name in rows:
        if id is None:
            raise _null("user")
        out.append(cls(id, email, name))
    return out


# @implements BENCH-2
def posts_of(rows: Sequence[tuple]) -> List[Post]:
    out = []
    for id, title, content, published, author_id, created_at in rows:
        if id is None:
            raise _null("post")
        out.append(Post(id, title, content, published, author_id, created_at))
    return out


# @implements BENCH-2
def comments_of(rows: Sequence[tuple]) -> List[Comment]:
    out = []
    for id, body, post_id in rows:
        if id is None:
            raise _null("comment")
        out.append(Comment(id, body, post_id))
    return out


# @implements BENCH-2
def tenant_users_of(rows: Sequence[tuple]) -> List[TenantUser]:
    out = []
    for tenant_id, user_id, name in rows:
        if tenant_id is None or user_id is None:
            raise _null("tenant user")
        out.append(TenantUser(tenant_id, user_id, name))
    return out


# @implements BENCH-2
def tenant_posts_of(rows: Sequence[tuple]) -> List[TenantPost]:
    out = []
    for tenant_id, post_id, user_id, title in rows:
        if tenant_id is None or post_id is None:
            raise _null("tenant post")
        out.append(TenantPost(tenant_id, post_id, user_id, title))
    return out


# @implements BENCH-2
def tenant_comments_of(rows: Sequence[tuple]) -> List[TenantComment]:
    out = []
    for tenant_id, comment_id, post_id, body in rows:
        if tenant_id is None or comment_id is None:
            raise _null("tenant comment")
        out.append(TenantComment(tenant_id, comment_id, post_id, body))
    return out


# @implements BENCH-2
def _operations(
    read: Callable[[str, List[Any], Sequence[type]], Sequence[tuple]],
    write: Callable[[str, List[Any]], None],
    sql: Dict[str, List[str]],
) -> Dict[str, Callable[[], Any]]:
    email = replay.input_of("findUnique")["email"]
    created = replay.input_of("create")
    new_users = replay.input_of("createMany")["rows"]

    def find_unique() -> Optional[User]:
        users = users_of(read(sql["findUnique"][0], [email], _USER))
        return users[0] if users else None

    def nested_relations() -> List[UserWithPosts]:
        q = sql["nestedRelations"]
        users = users_of(read(q[0], [100], _USER), UserWithPosts)
        posts = posts_of(read(q[1], [[u.id for u in users]], _POST))
        comments = defaultdict(list)
        for c in comments_of(read(q[2], [[p.id for p in posts]], _COMMENT)):
            comments[c.post_id].append(c)
        by_user = defaultdict(list)
        for p in posts:
            p.comments = comments[p.id]
            by_user[p.author_id].append(p)
        for u in users:
            u.posts = by_user[u.id]
        return users

    def composite_relations() -> List[TenantUser]:
        q = sql["compositeRelations"]
        users = tenant_users_of(read(q[0], [100], _TENANT_USER))
        posts = tenant_posts_of(read(q[1], [[u.tenant_id for u in users], [u.user_id for u in users]], _TENANT_POST))
        comments = defaultdict(list)
        for c in tenant_comments_of(read(q[2], [[p.tenant_id for p in posts], [p.post_id for p in posts]], _TENANT_COMMENT)):
            comments[c.tenant_id, c.post_id].append(c)
        by_user = defaultdict(list)
        for p in posts:
            p.comments = comments[p.tenant_id, p.post_id]
            by_user[p.tenant_id, p.user_id].append(p)
        for u in users:
            u.posts = by_user[u.tenant_id, u.user_id]
        return users

    return {
        "findUnique": find_unique,
        "findAll": lambda: users_of(read(sql["findAll"][0], [], _USER)),
        "nestedRelations": nested_relations,
        "compositeRelations": composite_relations,
        "create": lambda: write(sql["create"][0], [created["email"], created["name"]]),
        "createMany": lambda: write(sql["createMany"][0], [[u["email"] for u in new_users], [u["name"] for u in new_users]]),
    }


# @implements BENCH-2
def layer1() -> Dict[str, Callable[[], Any]]:
    [find_unique_sql], [find_all_sql], [create_sql], [create_many_sql] = map(replay.texts, ("findUnique", "findAll", "create", "createMany"))
    email = replay.input_of("findUnique")["email"]
    created = replay.input_of("create")
    new_users = replay.input_of("createMany")["rows"]

    def find_unique() -> Optional[User]:
        users = users_of(replay.read(find_unique_sql, [email]))
        return users[0] if users else None

    def create() -> None:
        replay.write(create_sql, [created["email"], created["name"]])

    def create_many() -> None:
        replay.write(create_many_sql, [[u["email"] for u in new_users], [u["name"] for u in new_users]])

    return {"findUnique": find_unique, "findAll": lambda: users_of(replay.read(find_all_sql, [])), "create": create, "createMany": create_many}


# @implements BENCH-2
def layer2() -> Dict[str, Callable[[], Any]]:
    conn = replay.connect(autocommit=True)

    def write(sql: str, params: List[Any]) -> None:
        conn.execute("BEGIN")
        try:
            conn.execute(sql, params)
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        conn.execute("COMMIT")

    return _operations(
        lambda sql, params, types: _checked(conn.execute(sql, params).fetchall(), types),
        write,
        {op: [replay.pyformat(sql) for sql in replay.texts(op)] for op in replay.OPS},
    )


# @implements BENCH-2
def mysql() -> Dict[str, Callable[[], Any]]:
    conn = replay.connect_mysql(autocommit=True)
    created = replay.input_of("nestedCreate")
    insert_user, insert_post = map(replay.pyformat, replay.texts("nestedCreate"))

    def nested_create() -> Written:
        cur = conn.cursor()
        cur.execute("BEGIN")
        try:
            cur.execute(insert_user, [created["email"], created["name"]])
            user_id = cur.lastrowid
            cur.execute(insert_post, [user_id, created["title"]])
        except BaseException:
            cur.execute("ROLLBACK")
            raise
        cur.execute("COMMIT")
        cur.close()
        return Written(["id"], [[user_id]])

    return {"nestedCreate": nested_create}
