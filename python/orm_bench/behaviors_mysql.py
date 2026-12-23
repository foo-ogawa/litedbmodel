import litedbmodel_runtime.rt as rt


BehaviorError = rt.BehaviorError


def _bc_op_failed(node, policy, e):
    # OP_FAILED: the leaf's failure under the node's 'fail' / 'retry' Kind. The leaf's message and its
    # structured detail ride through verbatim (scp-error.md "The Error Value").
    where = "operation '" + node + "' failed under '" + policy + "' policy" + (" (exhausted)" if policy == "retry" else "")
    message = getattr(e, "message", None)
    if not isinstance(message, str):
        message = str(e)
    return BehaviorError("OP_FAILED", where + ": " + message, getattr(e, "detail", None))


def find_all():
    try:
        rows = rt.query("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", (), ("id", "email", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_email, v_name in rows:
        if v_email is not None and type(v_email) is not str:
            v_email = rt.to_string(v_email, "FindAllRow", "email", "opt(string)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "FindAllRow", "id", "int")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "FindAllRow", "name", "opt(string)")
        item = {"email": v_email, "id": v_id, "name": v_name}
        result.append(item)
    return result


def filter_paginate_sort(published):
    try:
        rows = rt.query("SELECT id, title, content, published, author_id, created_at FROM benchmark_posts WHERE published = ? ORDER BY created_at DESC LIMIT 20 OFFSET 10", (published,), ("id", "title", "content", "published", "author_id", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_title, v_content, v_published, v_author_id, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "FilterPaginateSortRow", "author_id", "opt(int)")
        if v_content is not None and type(v_content) is not str:
            v_content = rt.to_string(v_content, "FilterPaginateSortRow", "content", "opt(string)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "FilterPaginateSortRow", "created_at", "opt(string)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "FilterPaginateSortRow", "id", "int")
        if v_published is not None and type(v_published) is not int:
            v_published = rt.to_int(v_published, "FilterPaginateSortRow", "published", "opt(int)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "FilterPaginateSortRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "content": v_content, "created_at": v_created_at, "id": v_id, "published": v_published, "title": v_title}
        result.append(item)
    return result


def find_first(name):
    try:
        row = rt.one_or_none(rt.query("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1", (name,), ("id", "email", "name")))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    if row is None:
        return None
    v_id, v_email, v_name = row
    if v_email is not None and type(v_email) is not str:
        v_email = rt.to_string(v_email, "FindFirstRow", "email", "opt(string)")
    if type(v_id) is not int:
        v_id = rt.to_int(v_id, "FindFirstRow", "id", "int")
    if v_name is not None and type(v_name) is not str:
        v_name = rt.to_string(v_name, "FindFirstRow", "name", "opt(string)")
    return {"email": v_email, "id": v_id, "name": v_name}


def find_unique(email):
    try:
        row = rt.one_or_none(rt.query("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1", (email,), ("id", "email", "name")))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    if row is None:
        return None
    v_id, v_email, v_name = row
    if v_email is not None and type(v_email) is not str:
        v_email = rt.to_string(v_email, "FindUniqueRow", "email", "opt(string)")
    if type(v_id) is not int:
        v_id = rt.to_int(v_id, "FindUniqueRow", "id", "int")
    if v_name is not None and type(v_name) is not str:
        v_name = rt.to_string(v_name, "FindUniqueRow", "name", "opt(string)")
    return {"email": v_email, "id": v_id, "name": v_name}


def nested_find_all():
    try:
        rows = rt.query("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", (), ("id", "email", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    benchmark_users = []
    benchmark_users_by_id = {}
    for v_id, v_email, v_name in rows:
        if v_email is not None and type(v_email) is not str:
            v_email = rt.to_string(v_email, "NestedFindAllRow", "email", "opt(string)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "NestedFindAllRow", "id", "int")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "NestedFindAllRow", "name", "opt(string)")
        item = {"email": v_email, "id": v_id, "name": v_name, "posts": []}
        benchmark_users.append(item)
        prior = benchmark_users_by_id.get(v_id)
        if prior is None:
            benchmark_users_by_id[v_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            benchmark_users_by_id[v_id] = [prior, item]
    if not benchmark_users_by_id:
        return benchmark_users
    try:
        rows = rt.query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(list(benchmark_users_by_id)),), ("id", "title", "author_id"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_title, v_author_id in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "NestedFindAllRow_posts", "author_id", "opt(int)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "NestedFindAllRow_posts", "id", "int")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "NestedFindAllRow_posts", "title", "opt(string)")
        if v_author_id is None:
            continue
        found = benchmark_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"author_id": v_author_id, "id": v_id, "title": v_title}
                owner["posts"].append(item)
        else:
            item = {"author_id": v_author_id, "id": v_id, "title": v_title}
            found["posts"].append(item)
    return benchmark_users


def nested_find_first(name):
    try:
        row = rt.one_or_none(rt.query("SELECT id, email, name FROM benchmark_users WHERE name LIKE ? ORDER BY id ASC LIMIT 1", (name,), ("id", "email", "name")))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    if row is None:
        return None
    v_id, v_email, v_name = row
    if v_email is not None and type(v_email) is not str:
        v_email = rt.to_string(v_email, "NestedFindFirstRow", "email", "opt(string)")
    if type(v_id) is not int:
        v_id = rt.to_int(v_id, "NestedFindFirstRow", "id", "int")
    if v_name is not None and type(v_name) is not str:
        v_name = rt.to_string(v_name, "NestedFindFirstRow", "name", "opt(string)")
    benchmark_users = {"email": v_email, "id": v_id, "name": v_name, "posts": []}
    benchmark_users_keys = [v_id]
    try:
        rows = rt.query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(benchmark_users_keys),), ("id", "title", "author_id"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_title, v_author_id in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "NestedFindFirstRow_posts", "author_id", "opt(int)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "NestedFindFirstRow_posts", "id", "int")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "NestedFindFirstRow_posts", "title", "opt(string)")
        if v_author_id != benchmark_users_keys[0]:
            continue
        item = {"author_id": v_author_id, "id": v_id, "title": v_title}
        benchmark_users["posts"].append(item)
    return benchmark_users


def nested_find_unique(email):
    try:
        row = rt.one_or_none(rt.query("SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1", (email,), ("id", "email", "name")))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    if row is None:
        return None
    v_id, v_email, v_name = row
    if v_email is not None and type(v_email) is not str:
        v_email = rt.to_string(v_email, "NestedFindUniqueRow", "email", "opt(string)")
    if type(v_id) is not int:
        v_id = rt.to_int(v_id, "NestedFindUniqueRow", "id", "int")
    if v_name is not None and type(v_name) is not str:
        v_name = rt.to_string(v_name, "NestedFindUniqueRow", "name", "opt(string)")
    benchmark_users = {"email": v_email, "id": v_id, "name": v_name, "posts": []}
    benchmark_users_keys = [v_id]
    try:
        rows = rt.query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(benchmark_users_keys),), ("id", "title", "author_id"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_title, v_author_id in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "NestedFindUniqueRow_posts", "author_id", "opt(int)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "NestedFindUniqueRow_posts", "id", "int")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "NestedFindUniqueRow_posts", "title", "opt(string)")
        if v_author_id != benchmark_users_keys[0]:
            continue
        item = {"author_id": v_author_id, "id": v_id, "title": v_title}
        benchmark_users["posts"].append(item)
    return benchmark_users


def nested_relations():
    try:
        rows = rt.query("SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100", (), ("id", "email", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    benchmark_users = []
    benchmark_users_by_id = {}
    for v_id, v_email, v_name in rows:
        if v_email is not None and type(v_email) is not str:
            v_email = rt.to_string(v_email, "NestedRelationsRow", "email", "opt(string)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "NestedRelationsRow", "id", "int")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "NestedRelationsRow", "name", "opt(string)")
        item = {"email": v_email, "id": v_id, "name": v_name, "posts": []}
        benchmark_users.append(item)
        prior = benchmark_users_by_id.get(v_id)
        if prior is None:
            benchmark_users_by_id[v_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            benchmark_users_by_id[v_id] = [prior, item]
    if not benchmark_users_by_id:
        return benchmark_users
    try:
        rows = rt.query("SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(list(benchmark_users_by_id)),), ("id", "title", "author_id"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    posts_by_id = {}
    for v_id, v_title, v_author_id in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "NestedRelationsRow_posts", "author_id", "opt(int)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "NestedRelationsRow_posts", "id", "int")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "NestedRelationsRow_posts", "title", "opt(string)")
        if v_author_id is None:
            continue
        found = benchmark_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"author_id": v_author_id, "id": v_id, "title": v_title, "comments": []}
                owner["posts"].append(item)
                prior = posts_by_id.get(v_id)
                if prior is None:
                    posts_by_id[v_id] = item
                elif type(prior) is list:
                    prior.append(item)
                else:
                    posts_by_id[v_id] = [prior, item]
        else:
            item = {"author_id": v_author_id, "id": v_id, "title": v_title, "comments": []}
            found["posts"].append(item)
            prior = posts_by_id.get(v_id)
            if prior is None:
                posts_by_id[v_id] = item
            elif type(prior) is list:
                prior.append(item)
            else:
                posts_by_id[v_id] = [prior, item]
    if not posts_by_id:
        return benchmark_users
    try:
        rows = rt.query("SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(list(posts_by_id)),), ("id", "body", "post_id"))
    except Exception as e:
        raise _bc_op_failed("n4", "fail", e) from e
    for v_id, v_body, v_post_id in rows:
        if v_body is not None and type(v_body) is not str:
            v_body = rt.to_string(v_body, "NestedRelationsRow_posts_comments", "body", "opt(string)")
        if type(v_id) is not int:
            v_id = rt.to_int(v_id, "NestedRelationsRow_posts_comments", "id", "int")
        if v_post_id is not None and type(v_post_id) is not int:
            v_post_id = rt.to_int(v_post_id, "NestedRelationsRow_posts_comments", "post_id", "opt(int)")
        if v_post_id is None:
            continue
        found = posts_by_id.get(v_post_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"body": v_body, "id": v_id, "post_id": v_post_id}
                owner["comments"].append(item)
        else:
            item = {"body": v_body, "id": v_id, "post_id": v_post_id}
            found["comments"].append(item)
    return benchmark_users


def composite_relations():
    try:
        rows = rt.query("SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100", (), ("tenant_id", "user_id", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    benchmark_tenant_users = []
    benchmark_tenant_users_by_tenant_id_and_user_id = {}
    for v_tenant_id, v_user_id, v_name in rows:
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "CompositeRelationsRow", "name", "opt(string)")
        if v_tenant_id is not None and type(v_tenant_id) is not int:
            v_tenant_id = rt.to_int(v_tenant_id, "CompositeRelationsRow", "tenant_id", "opt(int)")
        if v_user_id is not None and type(v_user_id) is not int:
            v_user_id = rt.to_int(v_user_id, "CompositeRelationsRow", "user_id", "opt(int)")
        item = {"name": v_name, "tenant_id": v_tenant_id, "user_id": v_user_id, "posts": []}
        benchmark_tenant_users.append(item)
        if v_tenant_id is None or v_user_id is None:
            continue
        key = (v_tenant_id, v_user_id)
        prior = benchmark_tenant_users_by_tenant_id_and_user_id.get(key)
        if prior is None:
            benchmark_tenant_users_by_tenant_id_and_user_id[key] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            benchmark_tenant_users_by_tenant_id_and_user_id[key] = [prior, item]
    if not benchmark_tenant_users_by_tenant_id_and_user_id:
        return benchmark_tenant_users
    try:
        rows = rt.query("SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY post_id ASC", (rt.json_array_numbers(list(benchmark_tenant_users_by_tenant_id_and_user_id)),), ("tenant_id", "post_id", "user_id", "title"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    posts_by_tenant_id_and_post_id = {}
    for v_tenant_id, v_post_id, v_user_id, v_title in rows:
        if v_post_id is not None and type(v_post_id) is not int:
            v_post_id = rt.to_int(v_post_id, "CompositeRelationsRow_posts", "post_id", "opt(int)")
        if v_tenant_id is not None and type(v_tenant_id) is not int:
            v_tenant_id = rt.to_int(v_tenant_id, "CompositeRelationsRow_posts", "tenant_id", "opt(int)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "CompositeRelationsRow_posts", "title", "opt(string)")
        if v_user_id is not None and type(v_user_id) is not int:
            v_user_id = rt.to_int(v_user_id, "CompositeRelationsRow_posts", "user_id", "opt(int)")
        if v_tenant_id is None or v_user_id is None:
            continue
        found = benchmark_tenant_users_by_tenant_id_and_user_id.get((v_tenant_id, v_user_id))
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"post_id": v_post_id, "tenant_id": v_tenant_id, "title": v_title, "user_id": v_user_id, "comments": []}
                owner["posts"].append(item)
                if v_tenant_id is None or v_post_id is None:
                    continue
                key = (v_tenant_id, v_post_id)
                prior = posts_by_tenant_id_and_post_id.get(key)
                if prior is None:
                    posts_by_tenant_id_and_post_id[key] = item
                elif type(prior) is list:
                    prior.append(item)
                else:
                    posts_by_tenant_id_and_post_id[key] = [prior, item]
        else:
            item = {"post_id": v_post_id, "tenant_id": v_tenant_id, "title": v_title, "user_id": v_user_id, "comments": []}
            found["posts"].append(item)
            if v_tenant_id is None or v_post_id is None:
                continue
            key = (v_tenant_id, v_post_id)
            prior = posts_by_tenant_id_and_post_id.get(key)
            if prior is None:
                posts_by_tenant_id_and_post_id[key] = item
            elif type(prior) is list:
                prior.append(item)
            else:
                posts_by_tenant_id_and_post_id[key] = [prior, item]
    if not posts_by_tenant_id_and_post_id:
        return benchmark_tenant_users
    try:
        rows = rt.query("SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY comment_id ASC", (rt.json_array_numbers(list(posts_by_tenant_id_and_post_id)),), ("tenant_id", "comment_id", "post_id", "body"))
    except Exception as e:
        raise _bc_op_failed("n4", "fail", e) from e
    for v_tenant_id, v_comment_id, v_post_id, v_body in rows:
        if v_body is not None and type(v_body) is not str:
            v_body = rt.to_string(v_body, "CompositeRelationsRow_posts_comments", "body", "opt(string)")
        if v_comment_id is not None and type(v_comment_id) is not int:
            v_comment_id = rt.to_int(v_comment_id, "CompositeRelationsRow_posts_comments", "comment_id", "opt(int)")
        if v_post_id is not None and type(v_post_id) is not int:
            v_post_id = rt.to_int(v_post_id, "CompositeRelationsRow_posts_comments", "post_id", "opt(int)")
        if v_tenant_id is not None and type(v_tenant_id) is not int:
            v_tenant_id = rt.to_int(v_tenant_id, "CompositeRelationsRow_posts_comments", "tenant_id", "opt(int)")
        if v_tenant_id is None or v_post_id is None:
            continue
        found = posts_by_tenant_id_and_post_id.get((v_tenant_id, v_post_id))
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"body": v_body, "comment_id": v_comment_id, "post_id": v_post_id, "tenant_id": v_tenant_id}
                owner["comments"].append(item)
        else:
            item = {"body": v_body, "comment_id": v_comment_id, "post_id": v_post_id, "tenant_id": v_tenant_id}
            found["comments"].append(item)
    return benchmark_tenant_users


def create(email=None, name=None):
    try:
        return rt.execute("INSERT INTO benchmark_users (email, name) VALUES (?, ?)", (email, name))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def update(name, id):
    try:
        return rt.execute("UPDATE benchmark_users SET name = ? WHERE id = ?", (name, id))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def upsert(email=None, name=None):
    try:
        return rt.execute("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", (email, name))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def create_many(rows):
    try:
        return rt.execute("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt", (rt.json_array(rows),))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def upsert_many(rows):
    try:
        return rt.execute("INSERT INTO benchmark_users (email, name) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' COLUMNS(email JSON PATH '$.email', name JSON PATH '$.name')) jt ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name)", (rt.json_array(rows),))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def update_many(rows):
    try:
        return rt.execute("UPDATE benchmark_users AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', name JSON PATH '$.name')) AS v ON u.id = v.id SET u.name = JSON_UNQUOTE(v.name)", (rt.json_array_numbers(rows),))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def create_user(email=None, name=None):
    try:
        row = rt.exactly_one(rt.query("INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id /*scp:pk=id;ai=id*/", (email, name), ("id",), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    v_id, = row
    if type(v_id) is not int:
        v_id = rt.to_int(v_id, "CreateUserRow", "id", "int")
    return {"id": v_id}


def upsert_user(email=None, name=None):
    try:
        row = rt.exactly_one(rt.query("INSERT INTO benchmark_users (email, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name) RETURNING id /*scp:pk=id;ai=id;conflict=email*/", (email, name), ("id",), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    v_id, = row
    if type(v_id) is not int:
        v_id = rt.to_int(v_id, "UpsertUserRow", "id", "int")
    return {"id": v_id}


def create_post(authorId=None, title=None):
    try:
        return rt.execute("INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)", (authorId, title))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def update_user(name, id):
    try:
        row = rt.one_or_none(rt.query("UPDATE benchmark_users SET name = ? WHERE id = ? RETURNING id /*scp:pk=id;ai=id*/", (name, id), ("id",), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    if row is None:
        return None
    v_id, = row
    if type(v_id) is not int:
        v_id = rt.to_int(v_id, "UpdateUserRow", "id", "int")
    return {"id": v_id}


def retitle_posts(title, authorId):
    try:
        return rt.execute("UPDATE benchmark_posts SET title = ? WHERE author_id = ?", (title, authorId))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def remove_user(id):
    try:
        return rt.execute("DELETE FROM benchmark_users WHERE id = ?", (id,))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
