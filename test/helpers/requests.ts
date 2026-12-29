/**
 * Requests in the tests. Every test runs inside a request of its own (`request-scope.ts`), and a
 * `Middleware.run` inside it uses that request's connections; a test that needs requests of their own
 * opens them with {@link request}.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Middleware } from '../../src/Middleware';

/** Run `fn` in the async context of the module load: outside any request scope. */
export const outsideAnyScope: <R>(fn: () => R) => R = AsyncLocalStorage.snapshot();

/** Open a request of its own, outside the request the caller runs in. */
export function request<R>(fn: () => R): R {
  return outsideAnyScope(() => Middleware.run(fn));
}
