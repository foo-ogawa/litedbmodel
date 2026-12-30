/** An update or a delete of which every condition may be left out is not generated: it would write every row. */
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lowerBehaviors } from '../../src/scp/emit';

const source = resolve(__dirname, 'leave-out-models.ts');
const leafImport = resolve(__dirname, '../../src/scp/leaf-transport.js');
const DELETES = ['removed', 'removedByTwo', 'removedReturning', 'removedOfFiltered'];
const UPDATES = ['changed', 'changedReturning', 'changedOfFiltered'];

// @verifies(go) FR-025-04
// @verifies(python) FR-025-04
// @verifies(php) FR-025-04
// @verifies(rust) FR-025-04
describe.each(['go', 'python', 'php', 'rust'] as const)('%s: a write of which every condition may be left out', (language) => {
  it.each(['sqlite', 'postgres', 'mysql'] as const)('is not generated for %s, and the failure names each', async (dialect) => {
    const message = await lowerBehaviors({ source, behavior: 'Unconditioned', dialect, language, leafImport }).then(() => '', (e: Error) => e.message);
    const said = [...message.matchAll(/leave-out-models\.ts:\d+:\d+ Unconditioned\.(\w+): (DELETE|UPDATE) requires a condition that is never left out/g)].map(([, method, verb]) => `${verb} ${method}`);
    expect(said.sort()).toEqual([...DELETES.map((m) => `DELETE ${m}`), ...UPDATES.map((m) => `UPDATE ${m}`)].sort());
  });
});
