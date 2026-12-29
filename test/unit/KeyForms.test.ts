import { describe, expect, it } from 'vitest';
import { fractionKey, inForms, keyForm, keyIdentity } from '../../src/scp/grouping';

// @verifies REL-1
describe('the forms of a key', () => {
  it.each([
    ['1.50', '1.5'], ['1.00', '1'], ['100', '100'], ['0.10', '0.1'], ['1.05', '1.05'], ['-2.500', '-2.5'], ['1.', '1.'],
    ['2026-01-02 03:04:05.120000', '2026-01-02 03:04:05.12'], ['2026-01-02 03:04:05.000', '2026-01-02 03:04:05'], ['2026-01-02T03:04:05.120Z', '2026-01-02T03:04:05.12Z'],
    ['2026-01-02 03:04:10', '2026-01-02 03:04:10'], ['NaN', 'NaN'],
  ])('fractionKey(%s)', (text, key) => expect(fractionKey(text)).toBe(key));

  it.each([
    ['postgres', 'numeric', 'numeric', 'fraction'], ['mysql', 'numeric', 'DECIMAL(10,2)', 'fraction'], ['sqlite', 'numeric', 'numeric', undefined],
    ['mysql', 'timestamp', 'timestamp', 'fraction'], ['postgres', 'timestamp', 'timestamp', undefined],
    ['mysql', 'uuid', 'uuid', undefined], ['postgres', 'uuid', 'uuid', undefined],
    ['mysql', undefined, undefined, undefined], ['mysql', 'numeric', undefined, undefined], ['mysql', 'bigint', 'bigint', undefined],
  ] as const)('keyForm(%s, %s, %s)', (dialect, parent, child, form) => expect(keyForm(dialect, parent, child)).toBe(form));

  it('a text that is no number is as it is written, beside a number that is not', () => {
    expect(keyIdentity(inForms(['1.50', 'x.0'], ['fraction', undefined]))).toBe(keyIdentity(['1.5', 'x.0']));
    expect(keyIdentity(inForms([null, '1.0'], ['fraction', undefined]))).toBe(keyIdentity([null, '1.0']));
  });
});
