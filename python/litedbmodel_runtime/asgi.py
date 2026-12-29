"""An ASGI middleware that makes every request a connection scope (see
:func:`litedbmodel_runtime.driver.connection_scope`): within one request, the statements on a pool share
one connection, returned when the response is over — also when the client disconnects.

Starlette, FastAPI, Flask and Django need none: ``DBModel.set_config`` does the same for them
(:mod:`litedbmodel_runtime.web`). It speaks only the ASGI interface, so it plugs into any other ASGI framework::

    app = LiteDBModelMiddleware(app)

The scope is carried by a ``contextvars`` binding, which the request's tasks and the worker threads that
ASGI frameworks run synchronous handlers in (a copy of the request's context) see.
"""

from __future__ import annotations

from typing import Any, Awaitable, Callable, MutableMapping

from .driver import connection_scope

# @implements API-1
__all__ = ["LiteDBModelMiddleware"]

# @implements REQ-1
Scope = MutableMapping[str, Any]
# @implements REQ-1
Receive = Callable[[], Awaitable[MutableMapping[str, Any]]]
# @implements REQ-1
Send = Callable[[MutableMapping[str, Any]], Awaitable[None]]


# @implements REQ-1, REQ-2
async def run_in_request_scope(
    app: Callable[[Scope, Receive, Send], Awaitable[None]], scope: Scope, receive: Receive, send: Send
) -> None:
    """Run the ASGI ``app``, a request (``http``, ``websocket``) in one connection scope."""
    if scope["type"] not in ("http", "websocket"):
        await app(scope, receive, send)
        return
    with connection_scope():
        await app(scope, receive, send)


# @implements REQ-1, REQ-2
class LiteDBModelMiddleware:
    """Run each ``http`` / ``websocket`` connection of the wrapped ASGI app inside one connection scope.
    Other scope types (``lifespan``) pass through. A statement still running after the scope ended (a client
    that went away) runs on a connection of its own, from the writer when the scope had used it."""

    # @implements REQ-1
    def __init__(self, app: Callable[[Scope, Receive, Send], Awaitable[None]]) -> None:
        self.app = app

    # @implements REQ-1, REQ-2
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await run_in_request_scope(self.app, scope, receive, send)
