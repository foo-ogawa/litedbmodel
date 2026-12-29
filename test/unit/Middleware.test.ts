/**
 * Middleware Tests
 */

import { describe, it, expect, beforeEach, afterEach, aroundEach } from 'vitest';
import { Middleware, createMiddleware } from '../../src/Middleware';

// Each test is one request: middleware instances live in the Middleware.run scope around it.
aroundEach(async (runTest) => {
  await Middleware.run(() => runTest());
});
import { DBModel } from '../../src/DBModel';

// Test middleware implementation
class TestMiddleware extends Middleware {
  initCalled = false;
  hooksCalled: string[] = [];

  init(): void {
    this.initCalled = true;
  }

  async execute(
    next: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>,
    sql: string,
    params?: unknown[]
  ) {
    this.hooksCalled.push('execute');
    return next(sql, params);
  }
}

// @verifies MW-2-01, MW-2
describe('Middleware', () => {
  beforeEach(() => {
    TestMiddleware.clearContext();
  });

  afterEach(() => {
    TestMiddleware.clearContext();
  });

  describe('getCurrentContext', () => {
    it('should create new instance on first access', () => {
      const ctx = TestMiddleware.getCurrentContext();
      expect(ctx).toBeInstanceOf(TestMiddleware);
    });

    it('should return same instance on subsequent accesses', () => {
      const ctx1 = TestMiddleware.getCurrentContext();
      const ctx2 = TestMiddleware.getCurrentContext();
      expect(ctx1).toBe(ctx2);
    });

    it('should call init when the instance is created', () => {
      expect(TestMiddleware.getCurrentContext().initCalled).toBe(true);
      const Created = createMiddleware({
        state: { ready: false },
        init: function () {
          this.ready = true;
        },
      });
      expect(Created.getCurrentContext().ready).toBe(true);
    });
  });

  describe('hasContext', () => {
    it('should return false before any access (using fresh class)', () => {
      // Use a fresh middleware class to avoid test interference
      class FreshMiddleware extends Middleware {}
      expect(FreshMiddleware.hasContext()).toBe(false);
    });

    it('should return true after access', () => {
      class FreshMiddleware extends Middleware {}
      FreshMiddleware.getCurrentContext();
      expect(FreshMiddleware.hasContext()).toBe(true);
    });

    it('should return false after clearContext', () => {
      class FreshMiddleware extends Middleware {}
      FreshMiddleware.getCurrentContext();
      expect(FreshMiddleware.hasContext()).toBe(true);
      FreshMiddleware.clearContext();
      expect(FreshMiddleware.hasContext()).toBe(false);
    });
  });

  describe('clearContext', () => {
    it('should clear the current context', () => {
      TestMiddleware.getCurrentContext();
      expect(TestMiddleware.hasContext()).toBe(true);
      TestMiddleware.clearContext();
      // After clear, next access creates new instance
      const newCtx = TestMiddleware.getCurrentContext();
      expect(newCtx).toBeInstanceOf(TestMiddleware);
    });

    it('should not throw if no context exists', () => {
      expect(() => TestMiddleware.clearContext()).not.toThrow();
    });
  });

  describe('run', () => {
    it('should run function with fresh context', () => {
      let ctx1: TestMiddleware | undefined;
      let ctx2: TestMiddleware | undefined;

      TestMiddleware.run(() => {
        ctx1 = TestMiddleware.getCurrentContext();
      });

      TestMiddleware.run(() => {
        ctx2 = TestMiddleware.getCurrentContext();
      });

      expect(ctx1).not.toBe(ctx2);
    });

    it('should return function result', () => {
      const result = TestMiddleware.run(() => {
        return 'result';
      });
      expect(result).toBe('result');
    });
  });

  describe('instance isolation', () => {
    it('should have isolated state per context', async () => {
      const results: number[] = [];

      class CounterMiddleware extends Middleware {
        counter = 0;
      }

      await Promise.all([
        CounterMiddleware.run(async () => {
          const ctx = CounterMiddleware.getCurrentContext();
          ctx.counter = 1;
          await new Promise(r => setTimeout(r, 10));
          results.push(ctx.counter);
        }),
        CounterMiddleware.run(async () => {
          const ctx = CounterMiddleware.getCurrentContext();
          ctx.counter = 2;
          await new Promise(r => setTimeout(r, 5));
          results.push(ctx.counter);
        }),
      ]);

      // Each context should maintain its own count
      expect(results.sort()).toEqual([1, 2]);
      CounterMiddleware.clearContext();
    });
  });
});

// @verifies MW-1, MW-2
describe('createMiddleware', () => {
  describe('basic functionality', () => {
    it('should create a middleware class', () => {
      const TestMW = createMiddleware({});
      expect(typeof TestMW).toBe('function');
      expect(TestMW.getCurrentContext).toBeDefined();
    });

    it('should create instance with initial state', () => {
      const TestMW = createMiddleware({
        state: { count: 0, name: 'test' }
      });
      const ctx = TestMW.getCurrentContext();
      expect(ctx.count).toBe(0);
      expect(ctx.name).toBe('test');
      TestMW.clearContext();
    });

    it('should deep clone state for each context', () => {
      const TestMW = createMiddleware({
        state: { items: [1, 2, 3], nested: { value: 1 } }
      });
      
      let ctx1Items: number[] = [];
      let ctx2Items: number[] = [];
      
      TestMW.run(() => {
        const ctx = TestMW.getCurrentContext();
        ctx.items.push(4);
        ctx.nested.value = 99;
        ctx1Items = [...ctx.items];
      });
      
      TestMW.run(() => {
        const ctx = TestMW.getCurrentContext();
        ctx2Items = [...ctx.items];
        expect(ctx.nested.value).toBe(1); // Fresh copy
      });
      
      expect(ctx1Items).toEqual([1, 2, 3, 4]);
      expect(ctx2Items).toEqual([1, 2, 3]); // Fresh copy without push
      TestMW.clearContext();
    });
  });

  describe('hooks', () => {
    it('should create middleware with execute hook', () => {
      const calls: string[] = [];
      
      const LoggerMW = createMiddleware({
        execute: async function(next, sql, params) {
          calls.push(sql);
          return next(sql, params);
        }
      });
      
      // Verify middleware was created and can get context
      const ctx = LoggerMW.getCurrentContext();
      expect(ctx).toBeDefined();
      LoggerMW.clearContext();
    });

    it('should bind this to state in hooks', () => {
      const LoggerMW = createMiddleware({
        state: { queries: [] as string[] },
        execute: async function(next, sql, params) {
          this.queries.push(sql);
          return next(sql, params);
        }
      });
      
      // State should be accessible via getCurrentContext
      const ctx = LoggerMW.getCurrentContext();
      expect(ctx.queries).toEqual([]);
      
      // State should be modifiable
      ctx.queries.push('test');
      expect(ctx.queries).toEqual(['test']);
      
      LoggerMW.clearContext();
    });
  });

  describe('static methods', () => {
    it('should support run() for isolated contexts', async () => {
      const CounterMW = createMiddleware({
        state: { count: 0 }
      });
      
      const results: number[] = [];
      
      await Promise.all([
        CounterMW.run(async () => {
          CounterMW.getCurrentContext().count = 10;
          await new Promise(r => setTimeout(r, 5));
          results.push(CounterMW.getCurrentContext().count);
        }),
        CounterMW.run(async () => {
          CounterMW.getCurrentContext().count = 20;
          results.push(CounterMW.getCurrentContext().count);
        })
      ]);
      
      expect(results.sort()).toEqual([10, 20]);
      CounterMW.clearContext();
    });

    it('should support hasContext()', () => {
      const TestMW = createMiddleware({ state: { x: 1 } });
      expect(TestMW.hasContext()).toBe(false);
      TestMW.getCurrentContext();
      expect(TestMW.hasContext()).toBe(true);
      TestMW.clearContext();
      expect(TestMW.hasContext()).toBe(false);
    });
  });

  describe('DBModel.createMiddleware', () => {
    it('should be accessible via DBModel.createMiddleware', () => {
      const TestMW = DBModel.createMiddleware({
        state: { tenantId: 0 }
      });
      
      const ctx = TestMW.getCurrentContext();
      expect(ctx.tenantId).toBe(0);
      ctx.tenantId = 123;
      expect(TestMW.getCurrentContext().tenantId).toBe(123);
      TestMW.clearContext();
    });
  });
});

