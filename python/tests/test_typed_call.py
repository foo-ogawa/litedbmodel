"""A generated function declares the types of its arguments and of the columns it gives: the type checker refuses another."""

from pathlib import Path

import pytest
from mypy import api

PYTHON = Path(__file__).resolve().parent.parent


# @verifies FR-023-02
@pytest.mark.parametrize("dialect", ["sqlite", "postgres", "mysql"])
def test_a_call_with_another_type_fails_the_type_check(dialect, tmp_path, monkeypatch):
    out = refused(f'from behaviors_{dialect} import page\n\npage("1", 0)\n', tmp_path, monkeypatch)
    assert 'Argument 1 to "page" has incompatible type "str"; expected "int"' in out


# @verifies FR-019-01
@pytest.mark.parametrize("dialect", ["sqlite", "postgres", "mysql"])
def test_a_null_in_a_column_that_holds_none_fails_the_type_check(dialect, tmp_path, monkeypatch):
    out = refused(f"from behaviors_{dialect} import names_of\n\nnames_of(1)[0].name = None\n", tmp_path, monkeypatch)
    assert '(expression has type "None", variable has type "str")' in out


def refused(source, tmp_path, monkeypatch):
    """What the type checker says of a module with this source, which it refuses."""
    wrong = tmp_path / "wrong.py"
    wrong.write_text(source)
    monkeypatch.setenv("MYPYPATH", f"{PYTHON / 'conformance'}:{PYTHON}")

    out, err, status = api.run([str(wrong), "--follow-imports=silent", "--cache-dir", str(tmp_path / "cache")])

    assert status == 1, out + err
    return out
