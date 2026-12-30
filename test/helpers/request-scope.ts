/**
 * Every test file runs as one request (`Middleware.run` with a Promise), and every test in it as a
 * request of its own: SQL runs only inside a request scope (`beforeAll` / `afterAll` SQL included). A
 * test that needs several requests opens them itself with `request` (`requests.ts`).
 */
import { aroundAll, aroundEach } from 'vitest';
import { Middleware } from '../../src/Middleware';
import { request } from './requests';

aroundAll(async (runSuite) => {
  await Middleware.run(() => runSuite());
});

aroundEach(async (runTest) => {
  await request(() => runTest());
});
