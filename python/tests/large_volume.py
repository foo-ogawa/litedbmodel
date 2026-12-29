"""What the large-volume tests of SQLite and of the database servers share: reads of no row to 50,000, lists of 20,000 values, and
writes of 20,000 rows, with the generated entries (``test/fixtures/large-volume.sql``)."""

from __future__ import annotations

from pathlib import Path

from conformance.livedb_runner import _seed
from litedbmodel_runtime import context_for_driver, transaction
from litedbmodel_runtime.leaves import with_leaf_transport

LIST = 20_000
FIXTURE = Path(__file__).resolve().parents[2] / "test" / "fixtures" / "large-volume.sql"
SCHEMA = [line for line in FIXTURE.read_text(encoding="utf-8").splitlines() if line and not line.startswith("--")]


def check_large_volume(dialect, entries, driver):
    try:
        _seed(driver, SCHEMA)
        ctx = context_for_driver(driver)

        def on(fn, *args):
            return with_leaf_transport(ctx, dialect, lambda: fn(*args))

        def ids(rows):
            return [r.id for r in rows]

        first = {20_001: (0, 0), 5: (53_001, 1), 2: (50_001, 999), 3: (51_000, 1_000), 4: (52_000, 1_001), 1: (1, 50_000)}
        for author, (start, n) in first.items():
            assert ids(on(entries.posts, author)) == list(range(start, start + n))

        named = list(range(40_001, 40_001 + LIST))
        assert ids(on(entries.posts_by_ids, named)) == named

        users = on(entries.users_with_posts)
        assert ids(users) == list(range(1, LIST + 1))
        for user in users:
            start, n = first.get(user.id, (52_996 + user.id, 1))
            assert ids(user.posts) == list(range(start, start + n))

        def writes():
            entries.create_tags([entries.TagRow(id=i, post_id=i, label=f"tag {i}") for i in range(1, LIST + 1)])
            return entries.relabel_tags_returning([entries.TagLabel(id=i, label=f"new {i}") for i in range(1, LIST + 1)])

        keys = with_leaf_transport(ctx, dialect, lambda: transaction(ctx, writes, None, dialect))
        assert sorted(k[0] for k in keys.values) == list(range(1, LIST + 1))
        [[count]] = [list(row.values()) for row in driver.prepare("SELECT COUNT(*) AS n FROM conf_tags WHERE label LIKE 'new %'").all([])]
        assert count == LIST
        _seed(driver, SCHEMA[:4])
    finally:
        driver.close()
