/** The generation, which an application that only runs does not need: its code is read when it is first called. */

import type { GenerateSpec, LowerSpec } from './scp/emit';

/**
 * Generate the `@behavior` methods of one class into a file.
 *
 * ```ts
 * await generateBehaviors({ source: 'src/user-repo.ts', behavior: 'UserRepo', dialect: 'postgres', lang: 'go', out: 'gen/userrepo/userrepo.go' });
 * ```
 */
// @implements GEN-1
export async function generateBehaviors(spec: GenerateSpec): Promise<void> {
  return (await import('./scp/emit')).generateBehaviors(spec);
}

/** The module `bc generate --from` reads, for the methods of one class. */
// @implements GEN-1
export async function lowerBehaviors(spec: LowerSpec): Promise<{ readonly source: string }> {
  return (await import('./scp/emit')).lowerBehaviors(spec);
}
