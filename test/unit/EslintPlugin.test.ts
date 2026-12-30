/** `litedbmodel/eslint-plugin` reports the relation declaration that does not fit the decorator protocol. */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { Linter, type ESLint } from 'eslint';
import tseslint from 'typescript-eslint';

const plugin = createRequire(import.meta.url)('../../eslint-plugin') as ESLint.Plugin;

/** A model with a relation of each kind, on lines 3 to 5, declared with `declare` or with `!`. */
const source = (form: 'declare' | '!'): string => {
  const field = (name: string, type: string): string => (form === 'declare' ? `declare ${name}: Promise<${type}>;` : `${name}!: Promise<${type}>;`);
  return [
    "@model('users')",
    'class UserModel extends DBModel {',
    `  @hasMany(() => [User.id, Post.author_id]) ${field('posts', 'Post[]')}`,
    `  @hasOne(() => [User.id, UserProfile.user_id]) ${field('profile', 'UserProfile | null')}`,
    `  @belongsTo(() => [User.team_id, Team.id]) ${field('team', 'Team | null')}`,
    '  @column.text() name?: string;',
    '}',
  ].join('\n');
};

/** The line and the rule of what is reported, with the option of README.md@a93f47ca line 872. */
const reported = (decorators: 'legacy' | 'standard', code: string): [number, string | null][] =>
  new Linter().verify(code, [{
    files: ['**/*.ts'],
    languageOptions: { parser: tseslint.parser as Linter.Parser },
    plugins: { litedbmodel: plugin },
    rules: { 'litedbmodel/require-declare-for-relations': ['error', { decorators }] },
  }], 'user.ts').map((m) => [m.line, m.ruleId]);

// @verifies REL-4-01
describe('the relation declaration of each decorator protocol', () => {
  const RULE = 'litedbmodel/require-declare-for-relations';

  // README.md@a93f47ca lines 865-868 (the form of each protocol) and 870 (the plugin "enforces whichever applies")
  it.each([
    ['legacy', 'declare', '!'],
    ['standard', '!', 'declare'],
  ] as const)('%s decorators: `%s` is taken, and `%s` is reported', (decorators, right, wrong) => {
    expect(reported(decorators, source(right))).toEqual([]);
    expect(reported(decorators, source(wrong))).toEqual([[3, RULE], [4, RULE], [5, RULE]]);
  });
});
