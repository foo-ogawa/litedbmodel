import { defineConfig, mergeConfig } from 'vitest/config';
import base from '../../../vitest.config';

/** The runs that need the servers, which the run of all tests leaves out; and what `published.sh` and `languages.sh` run. */
const run = process.env.PUBLISHED_VERSION !== undefined ? 'published' : process.env.SPEC_MATRIX_LANGUAGES !== undefined ? 'languages' : 'servers';
const { test, ...rest } = base as { test: Record<string, unknown> };
export default mergeConfig(rest, defineConfig({ test: { ...test, include: [`test/spec-matrix/full/${run}.run.ts`] } }));
