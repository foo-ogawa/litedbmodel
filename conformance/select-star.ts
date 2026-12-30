/**
 * Hand-written `SELECT *` reads, generated into every language (gen-livedb.ts `generateLanguageModules`).
 *
 * A row is read by column NAME, so the order of a table's columns and a column the declared row does not
 * have change nothing. Each language's test creates both tables.
 */
import { behavior, type Int } from 'behavior-contracts';
import { Db } from '../src/scp/leaf-transport.js';

// @implements GEN-14
interface Account { id: Int; email: string | null; name: string | null }
// @implements COL-8
interface Flag { id: Int; active: boolean | null; price: string | null }

// @implements GEN-1, GEN-14
export class SelectStar {
  /** The table's columns are in the reverse order of the declared row. */
  // @implements GEN-14
  @behavior static reversed(): Account[] {
    const rows: Account[] = Db.query<Account>('SELECT * FROM accounts_reversed ORDER BY id', [], '', '', 0, 0);
    return rows;
  }
  /** The table has a column the declared row does not have. */
  // @implements GEN-14
  @behavior static extra(): Account[] {
    const rows: Account[] = Db.query<Account>('SELECT * FROM accounts_extra ORDER BY id', [], '', '', 0, 0);
    return rows;
  }
  /** SQLite stores a BOOLEAN as 0 / 1 and a DECIMAL as a number: `cast` names the columns to read as declared. */
  // @implements COL-8
  @behavior static declared(): Flag[] {
    const rows: Flag[] = Db.query<Flag>('SELECT id, active, price FROM flags ORDER BY id', [], '', '', 0, 0, {
      db: null, parts: null, guard: null, cast: { bool: ['active'], text: ['price'], passthrough: null },
    });
    return rows;
  }
}
