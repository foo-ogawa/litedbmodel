import { Model } from 'speckeeper';
import { z } from 'zod';

/**
 * One rule litedbmodel guarantees. A test names it in its title: `it('[TX-1] …')`; the example is a
 * `// #region` of one of those test files.
 */
// @implements DOCS-1
const RuleSchema = z.strictObject({
  id: z.string().regex(/^[A-Z]+-\d+$/),
  area: z.string(),
  rule: z.string(),
  example: z.string().regex(/^test\/\S+\.test\.ts#\S+$/),
});

// @implements DOCS-1
export type Rule = z.input<typeof RuleSchema>;

// @implements DOCS-1
class RuleModel extends Model<typeof RuleSchema> {
  // @implements DOCS-1
  readonly id = 'rule';
  // @implements DOCS-1
  readonly name = 'Rule';
  // @implements DOCS-1
  readonly idPrefix = 'RULE';
  // @implements DOCS-1
  readonly schema = RuleSchema;
}

// @implements DOCS-1
export const ruleModel = new RuleModel();
