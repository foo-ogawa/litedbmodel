import { describe } from 'vitest';
import { boundSuite } from './bound';

// @verifies FR-017-02, FR-014-03, FR-026-04, FR-030-09, FR-035-05
describe('a method and its generated code on sqlite', () => {
  boundSuite('sqlite', { driver: 'sqlite', database: ':memory:' });
});
