"""One web application in a process of its own, for test_web_applications.py: ``web_application.py <framework> <order>``.

It has no line for the request scope, but where its name says so. Each request writes in a transaction and reads, on a pool of
connections that says how many are open and free. The answers go to the output as JSON.
"""

import importlib
import json
import sys
import tempfile

from litedbmodel_runtime import DBModel, LiteDBModelMiddleware, SqlOutsideScopeError, leaves, web

APPLICATIONS = {
    "starlette": ("starlette.applications", "Starlette"),
    "starlette with the line": ("starlette.applications", "Starlette"),
    "django-asgi": ("django.core.handlers.asgi", "ASGIHandler"),
    "django-wsgi": ("django.core.handlers.wsgi", "WSGIHandler"),
    "flask": ("flask.app", "Flask"),
}


def configure():
    DBModel.set_config({"driver": "sqlite", "database": f"{tempfile.mkdtemp()}/web.db"})
    DBModel.transaction(lambda: DBModel.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)"))


def connections():
    pool = leaves._process_binding[0].routing.registry.pair_for(None).reader._pool
    return [pool._opened, len(pool._free)]


def used():
    """What a request does: a write, a read of it, and the connections open and free by then."""
    DBModel.transaction(lambda: DBModel.execute("INSERT INTO t DEFAULT VALUES"))
    return [DBModel.query("SELECT COUNT(*) AS n FROM t")[0]["n"], *connections()]


def parts():
    for _ in range(2):
        yield json.dumps(used()) + "\n"


def fails():
    used()
    raise RuntimeError("of the handler")


def starlette_client(line=False):
    from starlette.applications import Starlette
    from starlette.responses import JSONResponse, StreamingResponse
    from starlette.routing import Route
    from starlette.testclient import TestClient

    routes = {"/": lambda _: JSONResponse(used()), "/parts": lambda _: StreamingResponse(parts()), "/fails": lambda _: fails()}
    application = Starlette(routes=[Route(p, h) for p, h in routes.items()])
    if line:
        application.add_middleware(LiteDBModelMiddleware)
    client = TestClient(application, raise_server_exceptions=False)
    return lambda path: client.get(path).text


def django_client(kind):
    from django.conf import settings

    settings.configure(ALLOWED_HOSTS=["*"], ROOT_URLCONF=__name__, SECRET_KEY="of a test", MIDDLEWARE=[], LOGGING_CONFIG=None)
    import django

    django.setup()
    import asyncio

    import httpx
    from django.http import HttpResponse, StreamingHttpResponse
    from django.urls import path

    global urlpatterns
    urlpatterns = [
        path("", lambda _: HttpResponse(json.dumps(used()))),
        path("parts", lambda _: StreamingHttpResponse(parts())),
        path("fails", lambda _: fails()),
    ]
    if kind == "wsgi":
        from django.core.wsgi import get_wsgi_application

        client = httpx.Client(transport=httpx.WSGITransport(get_wsgi_application()), base_url="http://t")
        return lambda path: client.get(path).text
    from django.core.asgi import get_asgi_application

    application = get_asgi_application()

    async def get(path):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(application), base_url="http://t") as client:
            return (await client.get(path)).text

    return lambda path: asyncio.run(get(path))


def flask_client():
    from flask import Flask, Response

    app = Flask("web")
    app.add_url_rule("/", "used", lambda: json.dumps(used()))
    app.add_url_rule("/parts", "parts", lambda: Response(parts()))
    app.add_url_rule("/fails", "fails", fails)

    def get(path):
        response = app.test_client().get(path)
        try:
            return response.get_data(as_text=True)
        finally:
            response.close()

    return get


def main(framework, order):
    module, name = APPLICATIONS[framework]
    if order == "configured first":
        configure()
    application = getattr(importlib.import_module(module), name)
    if order == "imported first":
        assert application.__call__.__code__.co_filename != web.__file__, "importing the package wrapped the framework"
        configure()
    configure()  # a second time, which wraps nothing twice
    assert application.__call__.__code__.co_filename == web.__file__
    assert application.__call__.__wrapped__.__code__.co_filename != web.__file__

    clients = {"starlette": starlette_client, "starlette with the line": lambda: starlette_client(line=True), "flask": flask_client}
    get = clients.get(framework, lambda: django_client(framework[7:]))()
    answers = {"a request": [json.loads(get("/")), connections()]}
    answers["a body made as it is sent"] = [[json.loads(line) for line in get("/parts").splitlines()], connections()]
    get("/fails")
    answers["a request that fails"] = connections()
    try:
        DBModel.query("SELECT 1 AS one")
    except SqlOutsideScopeError as failure:
        answers["outside"] = str(failure)
    print(json.dumps(answers))


if __name__ == "__main__":
    main(*sys.argv[1:])
