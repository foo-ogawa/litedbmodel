/** Which `?` of a SQL text is a placeholder: the vectors every runtime agrees on. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { splitAtPlaceholders } from '../../src/DBValues';
import { renderPlaceholders } from '../../src/scp/makesql/handler';
import { assembleMakeSQL } from '../../src/scp/makesql/makesql';

// One vector per line: the text, a tab, its PostgreSQL render. U+2424 stands for a newline.
const vectors = readFileSync(new URL('../../conformance/vectors/placeholders.tsv', import.meta.url), 'utf8')
  .split('\n').filter((line) => line !== '')
  .map((line) => line.replace(/␤/g, '\n').split('\t') as [string, string]);

// @verifies SQL-1
describe('placeholders.tsv', () => {
  it.each(vectors)('[SQL-1] %s', (text, rendered) => {
    expect(renderPlaceholders(text, 'postgres')).toBe(rendered);
    expect(renderPlaceholders(text, 'mysql')).toBe(text);
    const pieces = splitAtPlaceholders(text);
    expect(pieces.join('?')).toBe(text);
    // Assembling a statement counts and keeps the same placeholders
    const params = pieces.slice(1).map((_, i) => i);
    expect(assembleMakeSQL({ sql: text, params })).toEqual({ sql: text, params });
    expect(() => assembleMakeSQL({ sql: text, params: [...params, 0] })).toThrow(/mismatch/);
  });
});
