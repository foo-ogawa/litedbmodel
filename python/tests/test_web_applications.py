"""A request of a web application is a request scope without a line for it (``litedbmodel_runtime.web``)."""

import json
import os
import pathlib
import subprocess
import sys
import types
import zipfile

import pytest

from litedbmodel_runtime import web
from litedbmodel_runtime.driver import current_connection_scope

APPLICATION = pathlib.Path(__file__).with_name("web_application.py")


# @verifies REQ-1, REQ-2-01, FR-006-01, FR-006-02, FR-005-01, FR-005-05
@pytest.mark.parametrize("order", ["configured first", "imported first"])
@pytest.mark.parametrize("framework", ["starlette", "starlette with the line", "django-asgi", "django-wsgi", "flask"])
def test_a_request_of_a_web_application_is_a_scope_without_a_line_for_it_sqlite(framework, order):
    env = {**os.environ, "PYTHONPATH": str(APPLICATION.parents[1])}  # the package need not be installed
    ran = subprocess.run([sys.executable, APPLICATION, framework, order], capture_output=True, text=True, env=env)
    assert ran.returncode == 0, ran.stderr
    answers = json.loads(ran.stdout.splitlines()[-1])
    assert "LiteDBModelMiddleware(app)" in answers.pop("outside")
    # One connection is open and none free while a request runs; it is free after the response.
    assert answers == {
        "a request": [[1, 1, 0], [1, 1]],
        "a body made as it is sent": [[[2, 1, 0], [3, 1, 0]], [1, 1]],
        "a request that fails": [1, 1],
    }


class _File:
    """What a server makes the wrapper of a file with: a class, or a function that calls one."""

    def __init__(self, file):
        self.file = file


# @verifies REQ-2
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("make", [_File, lambda file: _File(file)], ids=["a class", "a function"])
def test_a_file_the_server_sends_by_itself_is_returned_as_it_is(make):
    class Application:
        def __call__(self, environ, start_response):
            assert current_connection_scope() is not None
            return environ["wsgi.file_wrapper"](environ["file"]) if "file" in environ else [b"no file"]

    Application.__call__ = web._wsgi(Application.__call__)
    for request in ({"file": "f"}, {}):
        environ = {"wsgi.file_wrapper": make, **request}
        body = Application()(environ, None)
        assert environ["wsgi.file_wrapper"] is make  # a server looks at it again: isinstance(body, ...)
        assert isinstance(body, _File) == bool(request)
        if not request:
            assert list(body) == [b"no file"]
            body.close()
            body.close()
        assert current_connection_scope() is None


# @verifies REQ-1
def test_a_framework_is_wrapped_wherever_it_is_loaded_from_and_one_without_the_class_is_left_alone(tmp_path, monkeypatch):
    with zipfile.ZipFile(tmp_path / "all.zip", "w") as all_of_them:
        all_of_them.writestr("zipped_framework.py", "import zipped_other\nclass App:\n    def __call__(self): pass\n")
        all_of_them.writestr("zipped_other.py", "class App:\n    def __call__(self): pass\n")
        all_of_them.writestr("zipped_renamed.py", "class Renamed: pass\n")
    monkeypatch.syspath_prepend(str(tmp_path / "all.zip"))
    monkeypatch.setitem(web._FRAMEWORKS, "zipped_framework", ("App", web._wsgi))
    monkeypatch.setitem(web._FRAMEWORKS, "zipped_renamed", ("App", web._wsgi))
    monkeypatch.setattr(sys, "meta_path", [web._Later(), *(f for f in sys.meta_path if not isinstance(f, web._Later))])
    import zipped_framework
    import zipped_other
    import zipped_renamed

    assert hasattr(zipped_framework.App.__call__, "__wrapped__")
    assert isinstance(zipped_other.App.__call__, types.FunctionType) and not hasattr(zipped_other.App.__call__, "__wrapped__")
    assert zipped_renamed.Renamed is not None
