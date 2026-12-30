/**
 * What an application sees of the generated code of Go, Rust, Python and PHP — the public functions and the public types —
 * names no generic value type. A name that starts with `_` (in Go `F__`) is between the steps of a method, and is not for it.
 * What a call fails with (`BehaviorError`, `ErrorDetail`) is no value of a result.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DBModel, generateBehaviors } from '../../src';

const ROOT = resolve(__dirname, '../..');
const DIALECTS = ['sqlite', 'postgres', 'mysql'] as const;

/** Of the generated files: the signatures of the public functions and the bodies of the public types. */
const LANGUAGES = [
  ['go', 'go', /^func (?!F__)[A-Z]\w*\(.*|^type (?!F__)[A-Z]\w* struct \{[^]*?^\}/gm, /\bany\b|interface\{|wire\.(?!BehaviorError|ErrorDetail)/],
  ['rust', 'rs', /^ *pub fn (?!_)\w+[^{]*|^ *pub struct (?!_)\w+[^{]*\{[^}]*\}/gm, /\bValue\b|\bdyn\b|serde_json/],
  ['python', 'py', /^def (?!_)\w+.*|^class (?!_)\w+[^\n]*\n(?:(?: {4}.*)?\n)*/gm, /\bAny\b|\bobject\b|\bdict\b|WireRows/],
  ['php', 'php', /public static function (?!_)\w+.*|final class (?!_|BehaviorError\b)\w+[^{]*\{[^]*?^ {8}\}/gm, /\bmixed\b|stdClass|\bobject\b/],
] as const;

// @verifies(go) FR-010-01
// @verifies(rust) FR-010-01
// @verifies(python) FR-010-01
// @verifies(php) FR-010-01
describe.each(DIALECTS)('the public declarations of the generated code on %s', (dialect) => {
  it.each(LANGUAGES)('%s: name no generic value type', async (lang, extension, declarations, generic) => {
    DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });
    const out = resolve(ROOT, 'conformance/.generated', `Public-${lang}-${dialect}`, `behaviors.${extension}`);
    rmSync(dirname(out), { recursive: true, force: true });
    mkdirSync(dirname(out), { recursive: true });
    await generateBehaviors({ source: resolve(ROOT, 'conformance/declarations.ts'), behavior: 'Conformance', dialect, lang, out, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), ...(lang === 'go' ? { typesIn: 'example.com/app/public' } : {}) });
    const files = readdirSync(dirname(out), { recursive: true, encoding: 'utf8' }).filter((f) => extname(f) === `.${extension}`);
    // What a method returns is not a declaration
    const found = files.flatMap((f) => readFileSync(join(dirname(out), f), 'utf8').replace(/^ +return .*$/gm, '').match(declarations) ?? []);
    expect(found.join('\n')).toContain('ConfPost');
    expect(found.filter((d) => generic.test(d))).toEqual([]);
  }, 120_000);
});
