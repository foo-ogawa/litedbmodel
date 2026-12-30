/** The TypeScript an application generates for the `@behavior` methods of a class, loaded. */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { lowerBehaviors, type LowerSpec } from '../../src';
import { generateModule } from '../../src/scp/emit/generate';
import type { leafHandlers, leafHandlersAsync } from '../../src/scp/leaves';

const ROOT = resolve(__dirname, '../..');

/** The methods of a generated module, by name. */
export type Methods = Record<string, (input?: Record<string, unknown>) => Promise<unknown>>;

/** A generated module: a method takes its arguments by name, and a number for an integer; those of `bind` take a bigint. */
export interface GeneratedModule<Async = Methods> {
  bind(leaves: ReturnType<typeof leafHandlers>): Record<string, (input?: Record<string, unknown>) => unknown>;
  bindJson(leaves: ReturnType<typeof leafHandlers>): Record<string, (input?: Record<string, unknown>) => unknown>;
  bindAsync(leaves: ReturnType<typeof leafHandlersAsync>): Async;
  bindJsonAsync(leaves: ReturnType<typeof leafHandlersAsync>): Async;
}

/** @param edit Applied to the lowered source before it is generated: what a test breaks on purpose. */
export async function generatedModule<Async = Methods>(
  spec: Omit<LowerSpec, 'leafImport'>,
  edit?: (source: string) => string,
): Promise<{ readonly source: string; readonly module: GeneratedModule<Async> }> {
  const full: LowerSpec = { ...spec, leafImport: join(ROOT, 'src/scp/leaf-transport.js') };
  const lowered = (await lowerBehaviors(full)).source;
  const source = edit?.(lowered) ?? lowered;
  // Named after its content: a changed source is another module, never the one already imported.
  const out = join(ROOT, 'conformance', '.generated', `${spec.behavior}-${spec.dialect}-${createHash('sha256').update(source).digest('hex').slice(0, 12)}.ts`);
  const { from } = await generateModule({ ...full, lang: 'typescript' }, out, { edit, byName: true });
  // The module `bc` reads is ordinary strict TypeScript.
  execFileSync(
    join(ROOT, 'node_modules/.bin/tsc'),
    ['--noEmit', '--strict', '--target', 'es2022', '--module', 'esnext', '--moduleResolution', 'bundler', '--experimentalDecorators', from],
    { cwd: ROOT, stdio: 'pipe' },
  );
  return { source, module: (await import(out)) as GeneratedModule<Async> };
}
