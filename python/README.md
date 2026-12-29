# litedbmodel-runtime (Python)

<!--@embedoc:explanation id="DOC-59"-->
The Python runtime of litedbmodel: the package that the code `generateBehaviors` makes from your models calls.

```bash
pip install litedbmodel-runtime
```

API reference: [docs/api/python](https://github.com/foo-ogawa/litedbmodel/blob/main/docs/api/python/README.md).
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-144"-->
The Python and PHP runtimes do not depend on behavior-contracts. The Python runtime installs no other package: install the
driver of your database yourself, `psycopg` for PostgreSQL and `pymysql` for MySQL (SQLite needs none). The PHP runtime
needs the `json`, `mbstring` and `pdo` extensions, and the PDO driver of your database (`pdo_pgsql`, `pdo_mysql` or
`pdo_sqlite`).
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-146"-->
In the generated Python, the statements of a parallel stage run with a copy of the context of the caller, so they use
the same connection settings.
<!--@embedoc:end-->

## Usage

<!--@embedoc:explanation id="DOC-60"-->
Generate the module from your repository class with [`generateBehaviors`](https://github.com/foo-ogawa/litedbmodel/blob/main/docs/api/functions/generateBehaviors.md) (`lang: 'python'`).
Its functions have snake_case names and are called as they are. The examples below call the module generated from
the benchmark model (a `benchmark_users` table).
For the class in [Generate code from your models](https://github.com/foo-ogawa/litedbmodel/blob/main/README.md#generate-code-from-your-models), the function is `user_repo.with_posts(id)`.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="python/tests/test_examples.py" region="readme-imports" lang="python"-->
```python
from litedbmodel_runtime import DBModel, Middleware
from orm_bench import behaviors_sqlite as repo  # your generated module
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-82"-->
A row given to a function is an instance of its generated class, not a dict:
`create_many([NewUser(email="a@x", name="A")])`. A row that is returned is an instance too: `users[0].email`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-122"-->
The generated functions of Python and TypeScript do not check the types of their arguments as they run. Pass them values of
the declared types, and check a value from outside before you pass it. Check the calls with a type checker: mypy or pyright
in Python, `tsc` in TypeScript.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-61"-->
Configure the database once, at start-up. PostgreSQL and MySQL also take `host`, `port`, `user` and `password`
([`DBModel.set_config`](https://github.com/foo-ogawa/litedbmodel/blob/main/docs/api/python/classes/DBModel.md)). MySQL's TLS and public key settings are the `mysql` key,
and PostgreSQL's TLS is the `postgres` key, or `PGSSLMODE` without it ([TLS](https://github.com/foo-ogawa/litedbmodel/blob/main/docs/usage.md#tls-in-the-go-python-php-and-rust-runtimes)):
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="python/tests/test_examples.py" region="readme-config" lang="python"-->
```python
# once, at start-up
DBModel.set_config({"driver": "sqlite", "database": path})
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-62"-->
SQL runs inside a connection scope: one connection per pool for a unit of work. Outside one, a call fails with
`SqlOutsideScopeError`. A batch job or a queue worker opens the scope with `Middleware.run`:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="python/tests/test_examples.py" region="readme-run" lang="python"-->
```python
def add_user():
    # a write runs inside a transaction: COMMIT when the function returns, ROLLBACK when it raises
    DBModel.transaction(lambda: repo.create(email="ann@example.com", name="Ann"))
    return repo.find_unique(email="ann@example.com")

user = Middleware.run(add_user)  # one connection for the whole unit of work
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-63"-->
A write runs inside a transaction. When a statement in it fails and the database rolls
the transaction back, the call fails even if the function goes on (a failure of kind `transaction_rolled_back`):
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="python/tests/test_examples.py" region="readme-transaction" lang="python"-->
```python
def rename():
    user = repo.find_unique(email="ann@example.com")
    repo.update(id=user.id, name="Anne")

DBModel.transaction(rename)  # a transaction is a connection scope of its own
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-64"-->
In a web application of Starlette, FastAPI, Django (ASGI and WSGI) or Flask every request is a scope, with nothing to write.
`DBModel.set_config` and `DBModel.create_db_base` do it: they wrap the `__call__` of the application class of these frameworks
(`Starlette`, `ASGIHandler`, `WSGIHandler`, `Flask`), whether it is imported before them or later. Importing the package
changes nothing. The scope of a request ends when its response was sent and its background tasks are done; that of a WebSocket
ends with the connection, and holds a database connection from its first SQL to then. `django.test.Client` does not come
through the entry point: wrap its calls in `Middleware.run`. Another ASGI
framework needs one line, `app = LiteDBModelMiddleware(app)`; without it the SQL of a request fails with
`SqlOutsideScopeError`, whose message has the line:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="python/tests/test_examples.py" region="readme-web" lang="python"-->
```python
def show_user(request):
    user = repo.find_unique(email=request.path_params["email"])
    if user is None:
        return JSONResponse({}, status_code=404)
    return JSONResponse({"name": user.name})

app = Starlette(routes=[Route("/users/{email}", show_user)])
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-65"-->
To run generated calls on a connection you opened yourself, pass it with `with_leaf_transport`:
`SqliteDriver(conn)`, `PostgresDriver.from_connection(conn)` (psycopg) or `MysqlDriver.from_connection(conn)`
(PyMySQL), or an `ExecutionContext` of your own. The connection is not closed and its settings are not
changed. In a transaction you began on it, a call is part of that
transaction, and `DBModel.transaction` fails. The wrapped call is a connection scope of its own:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="python/tests/test_examples.py" region="readme-connection" lang="python"-->
```python
from litedbmodel_runtime import SqliteDriver, with_leaf_transport

conn = sqlite3.connect(path)  # a connection you opened
user = with_leaf_transport(SqliteDriver(conn), "sqlite", lambda: repo.find_unique(email="ann@example.com"))
```
<!--@embedoc:end-->
