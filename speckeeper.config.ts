import { join } from 'node:path';
import { defineConfig, loadYamlSpecs, mergeSpecs } from 'speckeeper';
import { ruleModel } from './spec/model.ts';

// @implements DOCS-1
const design = mergeSpecs(
  loadYamlSpecs(join(import.meta.dirname, 'spec/rules.yaml'), [ruleModel]),
);

// @implements DOCS-1
export default defineConfig({
  projectName: 'litedbmodel',
  designDir: 'spec',
  models: design.models,
  specs: design.specs,
  sources: [
    {
      // A rule is covered by a test that runs: `it('[TX-1] …')`, `test('[TX-1] …')` or
      // `it.each(…)('[TX-1] …')`. A skipped or deleted test covers nothing.
      type: 'annotation',
      paths: ['test/**/*.test.ts'],
      relation: 'verifiedBy',
      contentPatterns: [/^\s*(?:(?:it|test)(?:\.each\(.*?\))?|\]\))\(\s*['"`]\[([A-Z]+-\d+)\] /g],
    },
  ],
});
