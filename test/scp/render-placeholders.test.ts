import { describe, it, expect } from 'vitest';
import { renderPlaceholders } from '../../src/scp/makesql/handler';
import { mysqlStatement } from '../../src/scp/makesql/pool-executor';

/**
 * #42 — the PG `?`→`$N` pass must be QUOTE-AWARE: a `?` inside a single-quoted SQL
 * string literal is not a placeholder. Byte-identical to the old naive form for SQL with
 * no literal `?` (all compiled forms today), and correct where a literal `?` appears
 * (e.g. a Raw-SQL escape hatch) — where the naive form would mis-number.
 */
// @verifies SQL-1
describe('renderPlaceholders (#42 quote-aware ?→$N)', () => {
  it('numbers real placeholders left-to-right (no literal ?) — byte-identical to naive', () => {
    expect(renderPlaceholders('WHERE a = ? AND b = ?', 'postgres')).toBe('WHERE a = $1 AND b = $2');
  });

  it('does NOT renumber (12 placeholders → $1..$12)', () => {
    const q = Array(12).fill('?').join(', ');
    expect(renderPlaceholders(q, 'postgres')).toBe(Array.from({ length: 12 }, (_, i) => `$${i + 1}`).join(', '));
  });

  // #region spec-SQL-1
  it('[SQL-1] DECISIVE — a `?` inside a string literal is NOT converted', () => {
    // the naive `replace(/\?/g)` would wrongly emit `note = '$1' AND x = $2`
    expect(renderPlaceholders("WHERE note = 'what?' AND x = ?", 'postgres')).toBe(
      "WHERE note = 'what?' AND x = $1",
    );
  });
  // #endregion

  it('mixed literal and real placeholders keep correct numbering', () => {
    expect(renderPlaceholders("SELECT '?', ?, 'a?b', ?", 'postgres')).toBe("SELECT '?', $1, 'a?b', $2");
  });

  it('MySQL / SQLite leave `?` unchanged (incl. literal)', () => {
    expect(renderPlaceholders("WHERE note = 'what?' AND x = ?", 'mysql')).toBe("WHERE note = 'what?' AND x = ?");
    expect(renderPlaceholders("WHERE note = 'what?' AND x = ?", 'sqlite')).toBe("WHERE note = 'what?' AND x = ?");
  });
});

/** How often `run` puts `text` to a regular expression, which is how a text is read. */
async function readsOf(text: string, run: () => unknown): Promise<number> {
  const { exec } = RegExp.prototype;
  let reads = 0;
  RegExp.prototype.exec = function (this: RegExp, given: string) {
    if (given === text) reads++;
    return exec.call(this, given);
  };
  try {
    await run();
  } finally {
    RegExp.prototype.exec = exec;
  }
  return reads;
}

// @verifies PERF-3
describe('what a statement derives from its text', () => {
  // PERF-3: once for each SQL text, not each time the statement runs
  it('the PostgreSQL text is derived at the first run only', async () => {
    const text = 'SELECT id FROM derived_once WHERE a = ? AND b = ?';
    const run = () => expect(renderPlaceholders(text, 'postgres')).toBe('SELECT id FROM derived_once WHERE a = $1 AND b = $2');
    expect(await readsOf(text, run)).toBeGreaterThan(0);
    expect(await readsOf(text, run)).toBe(0);
  });

  it('how a MySQL write reads its rows back is derived at the first run only', async () => {
    const text = 'DELETE FROM derived_once WHERE a = ? RETURNING id';
    const conn = {
      query: async (sql: string): Promise<[unknown, unknown]> => [
        sql === 'DO 0' ? { serverStatus: 1 } : sql.startsWith('SELECT') ? [{ id: 7 }] : { affectedRows: 1, insertId: 0 },
        undefined,
      ],
      destroy: () => {},
    };
    const run = async () => expect(await mysqlStatement(text, [1], undefined, conn)).toEqual({ rows: [{ id: 7 }] });
    expect(await readsOf(text, run)).toBeGreaterThan(0);
    expect(await readsOf(text, run)).toBe(0);
  });
});
