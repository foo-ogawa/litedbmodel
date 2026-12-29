"""A request of a web application is a request scope without code of the application.

Python has no server of its own that says when a request begins and ends, so the entry point of the frameworks is wrapped:
the ``__call__`` of the application class, which ASGI and WSGI (PEP 3333) define. :meth:`DBModel.set_config` does it, for the
frameworks that are imported by then and for those imported later; importing this package alone changes nothing, and no
framework is imported for it. An application of another framework adds :class:`LiteDBModelMiddleware` itself; without it its
SQL fails with :class:`SqlOutsideScopeError`.
"""

from __future__ import annotations

import functools
import sys
from importlib.abc import MetaPathFinder
from types import ModuleType
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

from .asgi import run_in_request_scope
from .driver import connection_scope

# @implements REQ-1
Call = Callable[..., Any]


# @implements REQ-1, REQ-2
def _asgi(call: Call) -> Call:
    """``call``, an ASGI application, with each request in a scope."""

    # @implements REQ-1
    @functools.wraps(call)
    async def __call__(self: Any, scope: Any, receive: Any, send: Any) -> None:
        await run_in_request_scope(functools.partial(call, self), scope, receive, send)

    return __call__


# @implements REQ-1, REQ-2
class _Body:
    """The body of a WSGI response, whose scope ends when the server closes it: it may be made as it is sent."""

    # @implements REQ-2
    def __init__(self, body: Iterable[bytes], scope: connection_scope) -> None:
        self._body = body
        self._scope: Optional[connection_scope] = scope

    # @implements REQ-2
    def __iter__(self) -> Iterator[bytes]:
        return iter(self._body)

    # @implements REQ-2
    def close(self) -> None:
        try:
            close = getattr(self._body, "close", None)
            if close is not None:
                close()
        finally:
            scope, self._scope = self._scope, None
            if scope is not None:
                scope.__exit__()


# @implements REQ-1, REQ-2
def _wsgi(call: Call) -> Call:
    """``call``, a WSGI application, with each request in a scope."""

    # @implements REQ-1, REQ-2
    @functools.wraps(call)
    def __call__(self: Any, environ: Dict[str, Any], start_response: Any) -> Any:
        # The server sends a file it made the wrapper of by itself, and knows it by the object: it is returned as it is. A server
        # looks at the entry of `environ` again after the call, for the class it put there.
        files: List[Any] = []
        make = environ.get("wsgi.file_wrapper")
        is_function = make is not None and not isinstance(make, type)

        def made(*args: Any) -> Any:
            files.append(make(*args))
            return files[-1]

        scope = connection_scope()
        scope.__enter__()
        try:
            if is_function:
                environ["wsgi.file_wrapper"] = made
            body = call(self, environ, start_response)
        except BaseException:
            scope.__exit__()
            raise
        finally:
            if is_function:
                environ["wsgi.file_wrapper"] = make
        if any(body is file for file in files) or (isinstance(make, type) and isinstance(body, make)):
            scope.__exit__()
            return body
        return _Body(body, scope)

    return __call__


#: The application class of each framework, by its module, and how it is called. FastAPI is a Starlette.
# @implements REQ-1
_FRAMEWORKS: Dict[str, Tuple[str, Callable[[Call], Call]]] = {
    "starlette.applications": ("Starlette", _asgi),
    "django.core.handlers.asgi": ("ASGIHandler", _asgi),
    "django.core.handlers.wsgi": ("WSGIHandler", _wsgi),
    "flask.app": ("Flask", _wsgi),
}


# @implements REQ-1
def _wrap(module: ModuleType) -> None:
    name, wrap = _FRAMEWORKS[module.__name__]
    application = getattr(module, name, None)
    if application is not None:  # else it is a framework this package does not know, whose SQL fails outside a scope
        application.__call__ = wrap(application.__call__)


# @implements REQ-1
class _Later(MetaPathFinder):
    """Finds nothing of its own: a framework imported later is wrapped when its module has run."""

    # @implements REQ-1
    def find_spec(self, fullname: str, path: Optional[Sequence[str]], target: Optional[ModuleType] = None) -> Any:
        if fullname not in _FRAMEWORKS:
            return None
        for finder in list(sys.meta_path):
            spec = None if finder is self else finder.find_spec(fullname, path, target)
            if spec is not None:
                break
        else:
            return None
        if spec.loader is not None:
            run = spec.loader.exec_module

            # A loader may be that of other modules too, as the one of a zip file is.
            # @implements REQ-1
            def exec_module(module: ModuleType) -> None:
                run(module)
                if module.__name__ == fullname:
                    _wrap(module)

            setattr(spec.loader, "exec_module", exec_module)
        return spec


# @implements REQ-1
_later = _Later()


# @implements REQ-1
def open_request_scopes() -> None:
    """Make each request of a web application of :data:`_FRAMEWORKS` a request scope, from now on. Once in a process."""
    if _later in sys.meta_path:
        return
    for name in _FRAMEWORKS:
        if name in sys.modules:
            _wrap(sys.modules[name])
    sys.meta_path.insert(0, _later)
