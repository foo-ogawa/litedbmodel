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


def posts(authorId):
    try:
        rows = rt.query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id = ? ORDER BY id ASC", (authorId,), ("id", "author_id", "title", "status", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "PostsRow", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "PostsRow", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "PostsRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "PostsRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "PostsRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
        result.append(item)
    return result


def posts_top():
    try:
        rows = rt.query("SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id ASC LIMIT 2", (), ("id", "author_id", "title", "status", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "PostsTopRow", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "PostsTopRow", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "PostsTopRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "PostsTopRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "PostsTopRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
        result.append(item)
    return result


def page(limit, offset):
    try:
        rows = rt.query("SELECT id, title FROM conf_posts ORDER BY id ASC LIMIT ? OFFSET ?", (limit, offset), ("id", "title"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_title in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "PageRow", "id", "opt(int)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "PageRow", "title", "opt(string)")
        item = {"id": v_id, "title": v_title}
        result.append(item)
    return result


def posts_by_ids(ids):
    try:
        rows = rt.query("SELECT id, title FROM conf_posts WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(ids),), ("id", "title"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_title in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "PostsByIdsRow", "id", "opt(int)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "PostsByIdsRow", "title", "opt(string)")
        item = {"id": v_id, "title": v_title}
        result.append(item)
    return result


def feed(authorId, status=None, since=None):
    try:
        text_n0, params_n0 = rt.dynamic_where("SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ?", (authorId,), [((status is None), "status = ?", (status,)), ((since is None), "created_at >= ?", (since,))], "AND", " ORDER BY id ASC", ())
        rows = rt.query(text_n0, params_n0, ("id", "author_id", "title", "status"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_title, v_status in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "FeedRow", "author_id", "opt(int)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "FeedRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "FeedRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "FeedRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "id": v_id, "status": v_status, "title": v_title}
        result.append(item)
    return result


def paged_feed(authorId, minId, status, limit, offset):
    try:
        text_n0, params_n0 = rt.dynamic_where("SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ?", (authorId,), [((minId is None), "id >= ?", (minId,)), ((status is None), "status = ?", (status,))], "AND", " ORDER BY id ASC LIMIT ? OFFSET ?", (limit, offset))
        rows = rt.query(text_n0, params_n0, ("id", "author_id", "title", "status"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_title, v_status in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "PagedFeedRow", "author_id", "opt(int)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "PagedFeedRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "PagedFeedRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "PagedFeedRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "id": v_id, "status": v_status, "title": v_title}
        result.append(item)
    return result


def optional_only_feed(authorId=None, status=None):
    try:
        text_n0, params_n0 = rt.dynamic_where("SELECT id, author_id, status FROM conf_posts", (), [((authorId is None), "author_id = ?", (authorId,)), ((status is None), "status = ?", (status,))], "WHERE", " ORDER BY id ASC", ())
        rows = rt.query(text_n0, params_n0, ("id", "author_id", "status"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_status in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "OptionalOnlyFeedRow", "author_id", "opt(int)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "OptionalOnlyFeedRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "OptionalOnlyFeedRow", "status", "opt(string)")
        item = {"author_id": v_author_id, "id": v_id, "status": v_status}
        result.append(item)
    return result


def quoted_order_feed(authorId, minId, limit):
    try:
        text_n0, params_n0 = rt.dynamic_where("SELECT id, author_id, status, title FROM conf_posts WHERE author_id = ?", (authorId,), [((minId is None), "id >= ?", (minId,))], "AND", " ORDER BY CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC LIMIT ?", (limit,))
        rows = rt.query(text_n0, params_n0, ("id", "author_id", "status", "title"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_status, v_title in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "QuotedOrderFeedRow", "author_id", "opt(int)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "QuotedOrderFeedRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "QuotedOrderFeedRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "QuotedOrderFeedRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "id": v_id, "status": v_status, "title": v_title}
        result.append(item)
    return result


def quoted_where_order_feed(status=None):
    try:
        text_n0, params_n0 = rt.dynamic_where("SELECT id, status, title FROM conf_posts", (), [((status is None), "status = ?", (status,))], "WHERE", " ORDER BY CASE WHEN title = ' WHERE ' THEN 0 ELSE 1 END, id ASC", ())
        rows = rt.query(text_n0, params_n0, ("id", "status", "title"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_status, v_title in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "QuotedWhereOrderFeedRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "QuotedWhereOrderFeedRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "QuotedWhereOrderFeedRow", "title", "opt(string)")
        item = {"id": v_id, "status": v_status, "title": v_title}
        result.append(item)
    return result


def view_feed(status=None):
    try:
        text_n0, params_n0 = rt.dynamic_where("WITH derived AS (SELECT id, author_id, title, status, created_at FROM conf_posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 2) SELECT id, author_id, status, title FROM derived", (), [((status is None), "status = ?", (status,))], "WHERE", " ORDER BY id ASC", ())
        rows = rt.query(text_n0, params_n0, ("id", "author_id", "status", "title"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_status, v_title in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "ViewFeedRow", "author_id", "opt(int)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "ViewFeedRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "ViewFeedRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "ViewFeedRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "id": v_id, "status": v_status, "title": v_title}
        result.append(item)
    return result


def users_with_posts():
    try:
        rows = rt.query("SELECT id, name FROM conf_users ORDER BY id ASC", (), ("id", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    conf_users = []
    conf_users_by_id = {}
    for v_id, v_name in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithPostsRow", "id", "opt(int)")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "UsersWithPostsRow", "name", "opt(string)")
        item = {"id": v_id, "name": v_name, "posts": []}
        conf_users.append(item)
        if v_id is None:
            continue
        prior = conf_users_by_id.get(v_id)
        if prior is None:
            conf_users_by_id[v_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            conf_users_by_id[v_id] = [prior, item]
    if not conf_users_by_id:
        return conf_users
    try:
        rows = rt.query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(list(conf_users_by_id)),), ("id", "author_id", "title", "status", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    posts_by_id = {}
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "UsersWithPostsRow_posts", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "UsersWithPostsRow_posts", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithPostsRow_posts", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "UsersWithPostsRow_posts", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "UsersWithPostsRow_posts", "title", "opt(string)")
        if v_author_id is None:
            continue
        found = conf_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title, "tags": []}
                owner["posts"].append(item)
                if v_id is None:
                    continue
                prior = posts_by_id.get(v_id)
                if prior is None:
                    posts_by_id[v_id] = item
                elif type(prior) is list:
                    prior.append(item)
                else:
                    posts_by_id[v_id] = [prior, item]
        else:
            item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title, "tags": []}
            found["posts"].append(item)
            if v_id is None:
                continue
            prior = posts_by_id.get(v_id)
            if prior is None:
                posts_by_id[v_id] = item
            elif type(prior) is list:
                prior.append(item)
            else:
                posts_by_id[v_id] = [prior, item]
    if not posts_by_id:
        return conf_users
    try:
        rows = rt.query("SELECT id, post_id, label FROM conf_tags WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(list(posts_by_id)),), ("id", "post_id", "label"))
    except Exception as e:
        raise _bc_op_failed("n4", "fail", e) from e
    for v_id, v_post_id, v_label in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithPostsRow_posts_tags", "id", "opt(int)")
        if v_label is not None and type(v_label) is not str:
            v_label = rt.to_string(v_label, "UsersWithPostsRow_posts_tags", "label", "opt(string)")
        if v_post_id is not None and type(v_post_id) is not int:
            v_post_id = rt.to_int(v_post_id, "UsersWithPostsRow_posts_tags", "post_id", "opt(int)")
        if v_post_id is None:
            continue
        found = posts_by_id.get(v_post_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"id": v_id, "label": v_label, "post_id": v_post_id}
                owner["tags"].append(item)
        else:
            item = {"id": v_id, "label": v_label, "post_id": v_post_id}
            found["tags"].append(item)
    return conf_users


def racks_with_bins(siteId):
    try:
        rows = rt.query("SELECT site_id, rack_no FROM conf_racks WHERE site_id = ? ORDER BY rack_no ASC", (siteId,), ("site_id", "rack_no"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    conf_racks = []
    conf_racks_by_site_id_and_rack_no = {}
    for v_site_id, v_rack_no in rows:
        if v_rack_no is not None and type(v_rack_no) is not int:
            v_rack_no = rt.to_int(v_rack_no, "RacksWithBinsRow", "rack_no", "opt(int)")
        if v_site_id is not None and type(v_site_id) is not int:
            v_site_id = rt.to_int(v_site_id, "RacksWithBinsRow", "site_id", "opt(int)")
        item = {"rack_no": v_rack_no, "site_id": v_site_id, "bins": []}
        conf_racks.append(item)
        if v_site_id is None or v_rack_no is None:
            continue
        key = (v_site_id, v_rack_no)
        prior = conf_racks_by_site_id_and_rack_no.get(key)
        if prior is None:
            conf_racks_by_site_id_and_rack_no[key] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            conf_racks_by_site_id_and_rack_no[key] = [prior, item]
    if not conf_racks_by_site_id_and_rack_no:
        return conf_racks
    try:
        rows = rt.query("SELECT site_id, bin_no, rack_no FROM conf_bins WHERE (conf_bins.site_id, conf_bins.rack_no) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY bin_no ASC", (rt.json_array_numbers(list(conf_racks_by_site_id_and_rack_no)),), ("site_id", "bin_no", "rack_no"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    bins_by_site_id_and_bin_no = {}
    for v_site_id, v_bin_no, v_rack_no in rows:
        if v_bin_no is not None and type(v_bin_no) is not int:
            v_bin_no = rt.to_int(v_bin_no, "RacksWithBinsRow_bins", "bin_no", "opt(int)")
        if v_rack_no is not None and type(v_rack_no) is not int:
            v_rack_no = rt.to_int(v_rack_no, "RacksWithBinsRow_bins", "rack_no", "opt(int)")
        if v_site_id is not None and type(v_site_id) is not int:
            v_site_id = rt.to_int(v_site_id, "RacksWithBinsRow_bins", "site_id", "opt(int)")
        if v_site_id is None or v_rack_no is None:
            continue
        found = conf_racks_by_site_id_and_rack_no.get((v_site_id, v_rack_no))
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"bin_no": v_bin_no, "rack_no": v_rack_no, "site_id": v_site_id, "items": []}
                owner["bins"].append(item)
                if v_site_id is None or v_bin_no is None:
                    continue
                key = (v_site_id, v_bin_no)
                prior = bins_by_site_id_and_bin_no.get(key)
                if prior is None:
                    bins_by_site_id_and_bin_no[key] = item
                elif type(prior) is list:
                    prior.append(item)
                else:
                    bins_by_site_id_and_bin_no[key] = [prior, item]
        else:
            item = {"bin_no": v_bin_no, "rack_no": v_rack_no, "site_id": v_site_id, "items": []}
            found["bins"].append(item)
            if v_site_id is None or v_bin_no is None:
                continue
            key = (v_site_id, v_bin_no)
            prior = bins_by_site_id_and_bin_no.get(key)
            if prior is None:
                bins_by_site_id_and_bin_no[key] = item
            elif type(prior) is list:
                prior.append(item)
            else:
                bins_by_site_id_and_bin_no[key] = [prior, item]
    if not bins_by_site_id_and_bin_no:
        return conf_racks
    try:
        rows = rt.query("SELECT site_id, item_no, bin_no FROM conf_items WHERE (conf_items.site_id, conf_items.bin_no) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY item_no ASC", (rt.json_array_numbers(list(bins_by_site_id_and_bin_no)),), ("site_id", "item_no", "bin_no"))
    except Exception as e:
        raise _bc_op_failed("n4", "fail", e) from e
    for v_site_id, v_item_no, v_bin_no in rows:
        if v_bin_no is not None and type(v_bin_no) is not int:
            v_bin_no = rt.to_int(v_bin_no, "RacksWithBinsRow_bins_items", "bin_no", "opt(int)")
        if v_item_no is not None and type(v_item_no) is not int:
            v_item_no = rt.to_int(v_item_no, "RacksWithBinsRow_bins_items", "item_no", "opt(int)")
        if v_site_id is not None and type(v_site_id) is not int:
            v_site_id = rt.to_int(v_site_id, "RacksWithBinsRow_bins_items", "site_id", "opt(int)")
        if v_site_id is None or v_bin_no is None:
            continue
        found = bins_by_site_id_and_bin_no.get((v_site_id, v_bin_no))
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"bin_no": v_bin_no, "item_no": v_item_no, "site_id": v_site_id}
                owner["items"].append(item)
        else:
            item = {"bin_no": v_bin_no, "item_no": v_item_no, "site_id": v_site_id}
            found["items"].append(item)
    return conf_racks


def posts_with_author():
    try:
        rows = rt.query("SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id ASC", (), ("id", "author_id", "title", "status", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    conf_posts = []
    conf_posts_by_author_id = {}
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "PostsWithAuthorRow", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "PostsWithAuthorRow", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "PostsWithAuthorRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "PostsWithAuthorRow", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "PostsWithAuthorRow", "title", "opt(string)")
        item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title, "author": None}
        conf_posts.append(item)
        if v_author_id is None:
            continue
        prior = conf_posts_by_author_id.get(v_author_id)
        if prior is None:
            conf_posts_by_author_id[v_author_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            conf_posts_by_author_id[v_author_id] = [prior, item]
    if not conf_posts_by_author_id:
        return conf_posts
    try:
        rows = rt.query("SELECT id, name, post_count FROM conf_users WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)", (rt.json_array_numbers(list(conf_posts_by_author_id)),), ("id", "name", "post_count"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_name, v_post_count in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "PostsWithAuthorRow_author", "id", "opt(int)")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "PostsWithAuthorRow_author", "name", "opt(string)")
        if v_post_count is not None and type(v_post_count) is not int:
            v_post_count = rt.to_int(v_post_count, "PostsWithAuthorRow_author", "post_count", "opt(int)")
        if v_id is None:
            continue
        found = conf_posts_by_author_id.get(v_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                if owner["author"] is not None:
                    continue
                item = {"id": v_id, "name": v_name, "post_count": v_post_count}
                owner["author"] = item
        else:
            if found["author"] is not None:
                continue
            item = {"id": v_id, "name": v_name, "post_count": v_post_count}
            found["author"] = item
    return conf_posts


def notes():
    try:
        rows = rt.query("SELECT id, author_id, body, archived FROM conf_notes WHERE (archived = ?) ORDER BY id ASC", (0,), ("id", "author_id", "body", "archived"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_body, v_archived in rows:
        if v_archived is not None and type(v_archived) is not int:
            v_archived = rt.to_int(v_archived, "NotesRow", "archived", "opt(int)")
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "NotesRow", "author_id", "opt(int)")
        if v_body is not None and type(v_body) is not str:
            v_body = rt.to_string(v_body, "NotesRow", "body", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "NotesRow", "id", "opt(int)")
        item = {"archived": v_archived, "author_id": v_author_id, "body": v_body, "id": v_id}
        result.append(item)
    return result


def notes_by_author(authorId):
    try:
        rows = rt.query("SELECT id, author_id, body, archived FROM conf_notes WHERE author_id = ? AND (archived = ?) ORDER BY id ASC", (authorId, 0), ("id", "author_id", "body", "archived"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_author_id, v_body, v_archived in rows:
        if v_archived is not None and type(v_archived) is not int:
            v_archived = rt.to_int(v_archived, "NotesByAuthorRow", "archived", "opt(int)")
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "NotesByAuthorRow", "author_id", "opt(int)")
        if v_body is not None and type(v_body) is not str:
            v_body = rt.to_string(v_body, "NotesByAuthorRow", "body", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "NotesByAuthorRow", "id", "opt(int)")
        item = {"archived": v_archived, "author_id": v_author_id, "body": v_body, "id": v_id}
        result.append(item)
    return result


def users_with_filtered_relations():
    try:
        rows = rt.query("SELECT id, name FROM conf_users ORDER BY id ASC", (), ("id", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    conf_users = []
    conf_users_by_id = {}
    for v_id, v_name in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithFilteredRelationsRow", "id", "opt(int)")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "UsersWithFilteredRelationsRow", "name", "opt(string)")
        item = {"id": v_id, "name": v_name, "livePosts": [], "notes": [], "latestNote": []}
        conf_users.append(item)
        if v_id is None:
            continue
        prior = conf_users_by_id.get(v_id)
        if prior is None:
            conf_users_by_id[v_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            conf_users_by_id[v_id] = [prior, item]
    conf_users_by_id_keys = list(conf_users_by_id)
    if not conf_users_by_id:
        return conf_users
    try:
        rows = rt.query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND status = ? ORDER BY id ASC", (rt.json_array_numbers(conf_users_by_id_keys), "live"), ("id", "author_id", "title", "status", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "UsersWithFilteredRelationsRow_livePosts", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "UsersWithFilteredRelationsRow_livePosts", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithFilteredRelationsRow_livePosts", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "UsersWithFilteredRelationsRow_livePosts", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "UsersWithFilteredRelationsRow_livePosts", "title", "opt(string)")
        if v_author_id is None:
            continue
        found = conf_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
                owner["livePosts"].append(item)
        else:
            item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
            found["livePosts"].append(item)
    try:
        rows = rt.query("SELECT id, author_id, body, archived FROM conf_notes WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?) ORDER BY id ASC", (rt.json_array_numbers(conf_users_by_id_keys), 0), ("id", "author_id", "body", "archived"))
    except Exception as e:
        raise _bc_op_failed("n5", "fail", e) from e
    for v_id, v_author_id, v_body, v_archived in rows:
        if v_archived is not None and type(v_archived) is not int:
            v_archived = rt.to_int(v_archived, "UsersWithFilteredRelationsRow_notes", "archived", "opt(int)")
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "UsersWithFilteredRelationsRow_notes", "author_id", "opt(int)")
        if v_body is not None and type(v_body) is not str:
            v_body = rt.to_string(v_body, "UsersWithFilteredRelationsRow_notes", "body", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithFilteredRelationsRow_notes", "id", "opt(int)")
        if v_author_id is None:
            continue
        found = conf_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"archived": v_archived, "author_id": v_author_id, "body": v_body, "id": v_id}
                owner["notes"].append(item)
        else:
            item = {"archived": v_archived, "author_id": v_author_id, "body": v_body, "id": v_id}
            found["notes"].append(item)
    try:
        rows = rt.query("WITH ranked AS (SELECT id, author_id, body, archived, ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY id DESC) AS _rn FROM conf_notes WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?)) SELECT id, author_id, body, archived FROM ranked WHERE _rn <= 1", (rt.json_array_numbers(conf_users_by_id_keys), 0), ("id", "author_id", "body", "archived"))
    except Exception as e:
        raise _bc_op_failed("n8", "fail", e) from e
    for v_id, v_author_id, v_body, v_archived in rows:
        if v_archived is not None and type(v_archived) is not int:
            v_archived = rt.to_int(v_archived, "UsersWithFilteredRelationsRow_latestNote", "archived", "opt(int)")
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "UsersWithFilteredRelationsRow_latestNote", "author_id", "opt(int)")
        if v_body is not None and type(v_body) is not str:
            v_body = rt.to_string(v_body, "UsersWithFilteredRelationsRow_latestNote", "body", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithFilteredRelationsRow_latestNote", "id", "opt(int)")
        if v_author_id is None:
            continue
        found = conf_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"archived": v_archived, "author_id": v_author_id, "body": v_body, "id": v_id}
                owner["latestNote"].append(item)
        else:
            item = {"archived": v_archived, "author_id": v_author_id, "body": v_body, "id": v_id}
            found["latestNote"].append(item)
    return conf_users


def users_with_capped_posts():
    try:
        rows = rt.query("SELECT id, name FROM conf_users ORDER BY id ASC", (), ("id", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    conf_users = []
    conf_users_by_id = {}
    for v_id, v_name in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithCappedPostsRow", "id", "opt(int)")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "UsersWithCappedPostsRow", "name", "opt(string)")
        item = {"id": v_id, "name": v_name, "cappedPosts": []}
        conf_users.append(item)
        if v_id is None:
            continue
        prior = conf_users_by_id.get(v_id)
        if prior is None:
            conf_users_by_id[v_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            conf_users_by_id[v_id] = [prior, item]
    if not conf_users_by_id:
        return conf_users
    try:
        rows = rt.query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(list(conf_users_by_id)),), ("id", "author_id", "title", "status", "created_at"))
        rt.check_limit(rows, 2, "conf_posts", "cappedPosts")
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "UsersWithCappedPostsRow_cappedPosts", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "UsersWithCappedPostsRow_cappedPosts", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithCappedPostsRow_cappedPosts", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "UsersWithCappedPostsRow_cappedPosts", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "UsersWithCappedPostsRow_cappedPosts", "title", "opt(string)")
        if v_author_id is None:
            continue
        found = conf_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
                owner["cappedPosts"].append(item)
        else:
            item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
            found["cappedPosts"].append(item)
    return conf_users


def users_with_uncapped_posts():
    try:
        rows = rt.query("SELECT id, name FROM conf_users ORDER BY id ASC", (), ("id", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    conf_users = []
    conf_users_by_id = {}
    for v_id, v_name in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithUncappedPostsRow", "id", "opt(int)")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "UsersWithUncappedPostsRow", "name", "opt(string)")
        item = {"id": v_id, "name": v_name, "uncappedPosts": []}
        conf_users.append(item)
        if v_id is None:
            continue
        prior = conf_users_by_id.get(v_id)
        if prior is None:
            conf_users_by_id[v_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            conf_users_by_id[v_id] = [prior, item]
    if not conf_users_by_id:
        return conf_users
    try:
        rows = rt.query("SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", (rt.json_array_numbers(list(conf_users_by_id)),), ("id", "author_id", "title", "status", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "UsersWithUncappedPostsRow_uncappedPosts", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "UsersWithUncappedPostsRow_uncappedPosts", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithUncappedPostsRow_uncappedPosts", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "UsersWithUncappedPostsRow_uncappedPosts", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "UsersWithUncappedPostsRow_uncappedPosts", "title", "opt(string)")
        if v_author_id is None:
            continue
        found = conf_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
                owner["uncappedPosts"].append(item)
        else:
            item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
            found["uncappedPosts"].append(item)
    return conf_users


def users_with_top_posts():
    try:
        rows = rt.query("SELECT id, name FROM conf_users ORDER BY id ASC", (), ("id", "name"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    conf_users = []
    conf_users_by_id = {}
    for v_id, v_name in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithTopPostsRow", "id", "opt(int)")
        if v_name is not None and type(v_name) is not str:
            v_name = rt.to_string(v_name, "UsersWithTopPostsRow", "name", "opt(string)")
        item = {"id": v_id, "name": v_name, "topPosts": []}
        conf_users.append(item)
        if v_id is None:
            continue
        prior = conf_users_by_id.get(v_id)
        if prior is None:
            conf_users_by_id[v_id] = item
        elif type(prior) is list:
            prior.append(item)
        else:
            conf_users_by_id[v_id] = [prior, item]
    if not conf_users_by_id:
        return conf_users
    try:
        rows = rt.query("WITH ranked AS (SELECT id, author_id, title, status, created_at, ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY id ASC) AS _rn FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)) SELECT id, author_id, title, status, created_at FROM ranked WHERE _rn <= 1", (rt.json_array_numbers(list(conf_users_by_id)),), ("id", "author_id", "title", "status", "created_at"))
    except Exception as e:
        raise _bc_op_failed("n2", "fail", e) from e
    for v_id, v_author_id, v_title, v_status, v_created_at in rows:
        if v_author_id is not None and type(v_author_id) is not int:
            v_author_id = rt.to_int(v_author_id, "UsersWithTopPostsRow_topPosts", "author_id", "opt(int)")
        if v_created_at is not None and type(v_created_at) is not str:
            v_created_at = rt.to_string(v_created_at, "UsersWithTopPostsRow_topPosts", "created_at", "opt(string)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "UsersWithTopPostsRow_topPosts", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "UsersWithTopPostsRow_topPosts", "status", "opt(string)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "UsersWithTopPostsRow_topPosts", "title", "opt(string)")
        if v_author_id is None:
            continue
        found = conf_users_by_id.get(v_author_id)
        if found is None:
            continue
        if type(found) is list:
            for owner in found:
                item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
                owner["topPosts"].append(item)
        else:
            item = {"author_id": v_author_id, "created_at": v_created_at, "id": v_id, "status": v_status, "title": v_title}
            found["topPosts"].append(item)
    return conf_users


def create_post(id=None, authorId=None, title=None, status=None, createdAt=None):
    try:
        return rt.execute("INSERT INTO conf_posts (author_id, created_at, id, status, title) VALUES (?, ?, ?, ?, ?)", (authorId, createdAt, id, status, title))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def rename_post(title, id):
    try:
        return rt.execute("UPDATE conf_posts SET title = ? WHERE id = ?", (title, id))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def remove_post(id):
    try:
        return rt.execute("DELETE FROM conf_posts WHERE id = ?", (id,))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def create_post_returning(id=None, authorId=None, title=None, status=None, createdAt=None):
    try:
        row = rt.exactly_one(rt.query("INSERT INTO conf_posts (author_id, created_at, id, status, title) VALUES (?, ?, ?, ?, ?) RETURNING id, title /*scp:pk=id;ai=*/", (authorId, createdAt, id, status, title), ("id", "title"), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    v_id, v_title = row
    if v_id is not None and type(v_id) is not int:
        v_id = rt.to_int(v_id, "CreatePostReturningRow", "id", "opt(int)")
    if v_title is not None and type(v_title) is not str:
        v_title = rt.to_string(v_title, "CreatePostReturningRow", "title", "opt(string)")
    return {"id": v_id, "title": v_title}


def rename_post_returning(title, id):
    try:
        row = rt.one_or_none(rt.query("UPDATE conf_posts SET title = ? WHERE id = ? RETURNING id, title /*scp:pk=id;ai=*/", (title, id), ("id", "title"), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    if row is None:
        return None
    v_id, v_title = row
    if v_id is not None and type(v_id) is not int:
        v_id = rt.to_int(v_id, "RenamePostReturningRow", "id", "opt(int)")
    if v_title is not None and type(v_title) is not str:
        v_title = rt.to_string(v_title, "RenamePostReturningRow", "title", "opt(string)")
    return {"id": v_id, "title": v_title}


def remove_post_returning(id):
    try:
        row = rt.one_or_none(rt.query("DELETE FROM conf_posts WHERE id = ? RETURNING id, title /*scp:pk=id;ai=*/", (id,), ("id", "title"), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    if row is None:
        return None
    v_id, v_title = row
    if v_id is not None and type(v_id) is not int:
        v_id = rt.to_int(v_id, "RemovePostReturningRow", "id", "opt(int)")
    if v_title is not None and type(v_title) is not str:
        v_title = rt.to_string(v_title, "RemovePostReturningRow", "title", "opt(string)")
    return {"id": v_id, "title": v_title}


def restatus_posts_returning(status, authorId):
    try:
        rows = rt.query("UPDATE conf_posts SET status = ? WHERE author_id = ? RETURNING id, status /*scp:pk=id;ai=*/", (status, authorId), ("id", "status"), write=True)
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_status in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "RestatusPostsReturningRow", "id", "opt(int)")
        if v_status is not None and type(v_status) is not str:
            v_status = rt.to_string(v_status, "RestatusPostsReturningRow", "status", "opt(string)")
        item = {"id": v_id, "status": v_status}
        result.append(item)
    return result


def remove_posts_by_author_returning(authorId):
    try:
        rows = rt.query("DELETE FROM conf_posts WHERE author_id = ? RETURNING id, title /*scp:pk=id;ai=*/", (authorId,), ("id", "title"), write=True)
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_title in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "RemovePostsByAuthorReturningRow", "id", "opt(int)")
        if v_title is not None and type(v_title) is not str:
            v_title = rt.to_string(v_title, "RemovePostsByAuthorReturningRow", "title", "opt(string)")
        item = {"id": v_id, "title": v_title}
        result.append(item)
    return result


def typed_rows():
    try:
        rows = rt.query("SELECT id, ts, flag, label FROM conf_typed ORDER BY id ASC", (), ("id", "ts", "flag", "label"))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_ts, v_flag, v_label in rows:
        if v_flag is not None and type(v_flag) is not int:
            v_flag = rt.to_int(v_flag, "TypedRowsRow", "flag", "opt(int)")
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "TypedRowsRow", "id", "opt(int)")
        if v_label is not None and type(v_label) is not str:
            v_label = rt.to_string(v_label, "TypedRowsRow", "label", "opt(string)")
        if v_ts is not None and type(v_ts) is not str:
            v_ts = rt.to_string(v_ts, "TypedRowsRow", "ts", "opt(string)")
        item = {"flag": v_flag, "id": v_id, "label": v_label, "ts": v_ts}
        result.append(item)
    return result


def create_tags(rows):
    try:
        return rt.execute("INSERT INTO conf_tags (id, label, post_id) SELECT CAST(jt.id AS DECIMAL(65,30)), JSON_UNQUOTE(jt.label), CAST(jt.post_id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(id JSON PATH '$.id', label JSON PATH '$.label', post_id JSON PATH '$.post_id')) jt", (rt.json_array_numbers(rows),))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def remove_tags(ids):
    try:
        return rt.execute("DELETE FROM conf_tags WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)", (rt.json_array_numbers(ids),))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def create_doc(docId=None, title=None):
    try:
        row = rt.exactly_one(rt.query("INSERT INTO conf_docs (doc_id, title) VALUES (?, ?) RETURNING doc_id, title /*scp:pk=doc_id;ai=*/", (docId, title), ("doc_id", "title"), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    v_doc_id, v_title = row
    if v_doc_id is not None and type(v_doc_id) is not str:
        v_doc_id = rt.to_string(v_doc_id, "CreateDocRow", "doc_id", "opt(string)")
    if v_title is not None and type(v_title) is not str:
        v_title = rt.to_string(v_title, "CreateDocRow", "title", "opt(string)")
    return {"doc_id": v_doc_id, "title": v_title}


def create_line(orderId=None, lineNo=None, sku=None):
    try:
        row = rt.exactly_one(rt.query("INSERT INTO conf_lines (line_no, order_id, sku) VALUES (?, ?, ?) RETURNING order_id, line_no, sku /*scp:pk=order_id,line_no;ai=*/", (lineNo, orderId, sku), ("order_id", "line_no", "sku"), write=True))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    v_order_id, v_line_no, v_sku = row
    if v_line_no is not None and type(v_line_no) is not int:
        v_line_no = rt.to_int(v_line_no, "CreateLineRow", "line_no", "opt(int)")
    if v_order_id is not None and type(v_order_id) is not int:
        v_order_id = rt.to_int(v_order_id, "CreateLineRow", "order_id", "opt(int)")
    if v_sku is not None and type(v_sku) is not str:
        v_sku = rt.to_string(v_sku, "CreateLineRow", "sku", "opt(string)")
    return {"line_no": v_line_no, "order_id": v_order_id, "sku": v_sku}


def create_tags_returning(rows):
    try:
        rows = rt.query("INSERT INTO conf_tags (id, label, post_id) SELECT CAST(jt.id AS DECIMAL(65,30)), JSON_UNQUOTE(jt.label), CAST(jt.post_id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(id JSON PATH '$.id', label JSON PATH '$.label', post_id JSON PATH '$.post_id')) jt RETURNING id, label /*scp:pk=id;ai=*/", (rt.json_array_numbers(rows),), ("id", "label"), write=True)
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_label in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "CreateTagsReturningRow", "id", "opt(int)")
        if v_label is not None and type(v_label) is not str:
            v_label = rt.to_string(v_label, "CreateTagsReturningRow", "label", "opt(string)")
        item = {"id": v_id, "label": v_label}
        result.append(item)
    return result


def relabel_tags_returning(rows):
    try:
        rows = rt.query("UPDATE conf_tags AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', label JSON PATH '$.label')) AS v ON u.id = v.id SET u.label = JSON_UNQUOTE(v.label) RETURNING id, label /*scp:pk=id;ai=*/", (rt.json_array_numbers(rows),), ("id", "label"), write=True)
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_label in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "RelabelTagsReturningRow", "id", "opt(int)")
        if v_label is not None and type(v_label) is not str:
            v_label = rt.to_string(v_label, "RelabelTagsReturningRow", "label", "opt(string)")
        item = {"id": v_id, "label": v_label}
        result.append(item)
    return result


def remove_tags_returning(ids):
    try:
        rows = rt.query("DELETE FROM conf_tags WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) RETURNING id, label /*scp:pk=id;ai=*/", (rt.json_array_numbers(ids),), ("id", "label"), write=True)
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, v_label in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "RemoveTagsReturningRow", "id", "opt(int)")
        if v_label is not None and type(v_label) is not str:
            v_label = rt.to_string(v_label, "RemoveTagsReturningRow", "label", "opt(string)")
        item = {"id": v_id, "label": v_label}
        result.append(item)
    return result


def rename_note(body, id):
    try:
        return rt.execute("UPDATE conf_notes SET body = ? WHERE id = ? AND (archived = ?)", (body, id, 0))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def remove_note(id):
    try:
        return rt.execute("DELETE FROM conf_notes WHERE id = ? AND (archived = ?)", (id, 0))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def remove_notes(ids):
    try:
        return rt.execute("DELETE FROM conf_notes WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?)", (rt.json_array_numbers(ids), 0))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def rename_notes(rows):
    try:
        return rt.execute("UPDATE conf_notes AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', body JSON PATH '$.body')) AS v ON u.id = v.id SET u.body = JSON_UNQUOTE(v.body) WHERE (u.archived = ?)", (rt.json_array_numbers(rows), 0))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def create_stamps(rows):
    try:
        return rt.execute("INSERT INTO conf_stamps (at, id) SELECT JSON_UNQUOTE(jt.at), CAST(jt.id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(at JSON PATH '$.at', id JSON PATH '$.id')) jt", (rt.json_array_numbers(rows),))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def move_stamps(rows):
    try:
        return rt.execute("UPDATE conf_stamps AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', at JSON PATH '$.at')) AS v ON u.id = v.id SET u.at = JSON_UNQUOTE(v.at)", (rt.json_array_numbers(rows),))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e


def stamps_at(at):
    try:
        rows = rt.query("SELECT id FROM conf_stamps WHERE at = ? ORDER BY id ASC", (at,), ("id",))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "StampsAtRow", "id", "opt(int)")
        item = {"id": v_id}
        result.append(item)
    return result


def stamps_in(times):
    try:
        rows = rt.query("SELECT id FROM conf_stamps WHERE at IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(?, '$[*]' COLUMNS(v JSON PATH '$')) jt) ORDER BY id ASC", (rt.json_array(times),), ("id",))
    except Exception as e:
        raise _bc_op_failed("n0", "fail", e) from e
    result = []
    for v_id, in rows:
        if v_id is not None and type(v_id) is not int:
            v_id = rt.to_int(v_id, "StampsInRow", "id", "opt(int)")
        item = {"id": v_id}
        result.append(item)
    return result
