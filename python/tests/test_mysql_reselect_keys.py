"""The MySQL re-select of a batch write is narrowed only where the write's own comparison can name other rows."""

from __future__ import annotations

import json

import pytest

from litedbmodel_runtime.driver import _build_mysql_reselect, _narrowed_select

SQL = ("INSERT INTO t (id, name) SELECT JSON_UNQUOTE(jt.id), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' "
       "COLUMNS(id JSON PATH '$.id', name JSON PATH '$.name')) jt RETURNING id /*scp:pk=id;ai=*/")


@pytest.mark.parametrize(
    "ids,narrowed",
    [
        ("1,2,-3,9007199254740991", False),
        ("9007199254740992", True),
        ("9007199254740993", True),
        ("-1234567890123456781", True),
        ('1,"2"', True),
        ('"12345678901234567.81"', True),
        ("1,1.5", True),
    ],
)
def test_reselect_is_narrowed_by_the_kind_of_the_key_values(ids, narrowed):
    rs = _build_mysql_reselect(SQL)
    payload = "[" + ",".join(f'{{"id":{i},"name":"n"}}' for i in ids.split(",")) + "]"
    sql, values = _narrowed_select(rs, [payload])
    assert (sql != rs.select_sql) is narrowed
    if not narrowed:
        assert values == [payload]


@pytest.mark.parametrize("key,narrowed", [(1, False), ("1", True), (2 ** 60, True)])
def test_a_key_name_inside_another_value_is_not_a_key(key, narrowed):
    rs = _build_mysql_reselect(SQL)
    payload = json.dumps([{"name": 'say "id":"9", "id":1.5', "id": key}], separators=(",", ":"))
    assert (_narrowed_select(rs, [payload])[0] != rs.select_sql) is narrowed
