/** A model that is defined by SQL takes no write: none is generated, in any language, and each is named. */

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateBehaviors } from '../../src';

const ROOT = resolve(__dirname, '../..');
const DIALECTS = ['sqlite', 'postgres', 'mysql'] as const;
const LANGUAGES = ['typescript', 'go', 'rust', 'python', 'php'] as const;
const WRITES = ['createOne', 'createRows', 'updateOne', 'updateRows', 'deleteOne'];

// @verifies(ts) FR-035-04
// @verifies(go) FR-035-04
// @verifies(rust) FR-035-04
// @verifies(python) FR-035-04
// @verifies(php) FR-035-04
describe.each(DIALECTS)('writes to a query-based model on %s', (dialect) => {
  it.each(LANGUAGES)(`are not generated for %s`, async (lang) => {
    const out = resolve(ROOT, 'conformance/.generated', `ReadOnly-${dialect}-${lang}`, 'refused');
    const message = await generateBehaviors({ source: resolve(ROOT, 'test/scp/read-only-model-repo.ts'), behavior: 'ReadOnly', dialect, lang, out, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js') })
      .then(() => '', (e: Error) => e.message);
    for (const name of WRITES) expect(message, name).toMatch(new RegExp(`ReadOnly\\.${name}: .*is read by its QUERY, and is not written to: write to the model of the table`));
  }, 120_000);
});
