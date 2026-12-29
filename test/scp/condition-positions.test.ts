/**
 * Where a middleware's condition joins a generated statement: a number written when the code is generated, counted as the
 * strings of the language are.
 */
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { lowerBehaviors, type LowerSpec } from '../../src';

/** What comes before the place: in it 'é' is 2 bytes, 1 character and 1 code unit, '😀' 4 bytes, 1 character and 2 code units. */
const BEFORE = "SELECT * FROM positions WHERE name <> 'é😀' AND name = ?";
const AFTER = ' ORDER BY id ASC LIMIT 5';
const BYTES = 59;
const CHARACTERS = 55;
const CODE_UNITS = 56;

// @verifies(ts) GEN-13-1
// @verifies(go) GEN-13-1
// @verifies(python) GEN-13-1
// @verifies(php) GEN-13-1
// @verifies(rust) GEN-13-1
it.each([
  ['typescript', CODE_UNITS],
  ['python', CHARACTERS],
  ['go', BYTES],
  ['php', BYTES],
  ['rust', BYTES],
] as const)('%s counts the place a condition is added at in its own unit', async (language, at) => {
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    const spec: LowerSpec = { source: fileURLToPath(new URL('./positions-repo.ts', import.meta.url)), behavior: 'PositionsRepo', dialect, language, leafImport: '../../src/scp/leaf-transport.js' };
    const { source } = await lowerBehaviors(spec);
    // The statement, its one parameter, the kind of the call with its columns, how the condition is joined, its place, and that of its parameters
    expect(source, dialect).toContain(`Db.query<Position>(${JSON.stringify(BEFORE + AFTER)}, [name], "Position.find:id,name", " AND ", ${at}, 1)`);
  }
});
