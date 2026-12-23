/**
 * 文の行き先を確かめるための 4 つの DB と、利用者が手で書いた入口。
 *
 * 4 つの DB に同じ名前の表を置き、どこに行が入ったかを数える。名前の印（`dr` など）は、どこから読んだかを示す。
 */
import type { Dialect, Expect, Step, Value } from './model';
import { query, sql, value } from './model';

/** 既定の読み取り用・書き込み用、main の読み取り用・書き込み用。 */
export const SITES = ['dr', 'dw', 'mr', 'mw'] as const;
export type Site = (typeof SITES)[number];
/** DB の名前: PostgreSQL は schema、MySQL は database、SQLite は attach した時の名前。 */
export const siteName = (d: Dialect, s: Site): string => (d === 'mysql' ? `scp_confm_${s}` : `confm_${s}`);

const TABLE = 'confm_routes';
const COLUMNS = '(id INT PRIMARY KEY, name VARCHAR(40))';
export const createSites = (d: Dialect): string[] => (d === 'sqlite' ? [] : SITES.flatMap((s) => [`CREATE ${d === 'mysql' ? 'DATABASE' : 'SCHEMA'} ${siteName(d, s)}`, `CREATE TABLE ${siteName(d, s)}.${TABLE} ${COLUMNS}`]));
export const dropSites = (d: Dialect): string[] => (d === 'sqlite' ? [] : SITES.map((s) => (d === 'mysql' ? `DROP DATABASE IF EXISTS ${siteName(d, s)}` : `DROP SCHEMA IF EXISTS ${siteName(d, s)} CASCADE`)));
/** SQLite の 1 つの DB のファイルに作る表。 */
export const SQLITE_SITE = `CREATE TABLE IF NOT EXISTS ${TABLE} ${COLUMNS}`;

/** 4 つの DB を、印の 1 行だけに戻す。 */
export const resetSites = (d: Dialect): Step[] => SITES.flatMap((s) => [sql(`DELETE FROM ${siteName(d, s)}.${TABLE}`), sql(`INSERT INTO ${siteName(d, s)}.${TABLE} (id, name) VALUES (0, '${s}')`)]);
/** それぞれの DB の行の数（印の 1 行を除く）と、印の行の名前。 */
export function landed(d: Dialect, rows: Partial<Record<Site, number>>, names: Partial<Record<Site, string>> = {}): Step {
  const text = (e: string): string => `CAST(${e} AS ${d === 'mysql' ? 'CHAR' : 'TEXT'})`;
  const cells = SITES.flatMap((s) => [`(SELECT ${text('COUNT(*) - 1')} FROM ${siteName(d, s)}.${TABLE}) AS n_${s}`, `(SELECT ${text('name')} FROM ${siteName(d, s)}.${TABLE} WHERE id = 0) AS at_${s}`]);
  return query(`SELECT ${cells.join(', ')}`, [Object.fromEntries(SITES.flatMap((s): [string, Value][] => [[`n_${s}`, String(rows[s] ?? 0)], [`at_${s}`, names[s] ?? s]]))]);
}

// ── 手で書いた入口 ──
interface Hand { readonly name: string; readonly params: readonly { name: string; type: string }[]; readonly returnType: string; readonly body: string }
/** `write` を書いた文は書き込み用へ、書かない文は読み取り用へ行く。`db` は、名前付きの DB。 */
const options = (write: boolean | null, db: string | null): string =>
  `{ db: ${JSON.stringify(db)}, write: ${write === null ? 'null' : `{ returning: ${write} }`}, whereDynamic: null, guard: null }`;
const ID_NAME = [{ name: 'id', type: 'Int' }, { name: 'name', type: 'string' }];
const ID_GRP = [{ name: 'id', type: 'Int' }, { name: 'grp', type: 'Int' }];
const hand = (name: string, row: 'HandRow' | 'HandSummary', text: string, params: Hand['params'], order: readonly string[], opts?: string): Hand => ({
  name, params, returnType: `${row}[]`,
  body: `const rows: ${row}[] = Db.executeSQL(${JSON.stringify(text)}, [${order.join(', ')}]${opts === undefined ? '' : `, ${opts}`}) as ${row}[];\n    return rows;`,
});

export function handWritten(d: Dialect): readonly Hand[] {
  // MySQL の RETURNING は、主キーを文の終わりの注記で伝える。
  const back = ` RETURNING id, name${d === 'mysql' ? ' /*scp:pk=id;ai=*/' : ''}`;
  const insert = `INSERT INTO ${TABLE} (id, name) VALUES (?, ?)`;
  const withFirst = d === 'mysql'
    ? `WITH picked AS (SELECT 0 AS id) UPDATE ${TABLE} JOIN picked ON ${TABLE}.id = picked.id SET ${TABLE}.name = ?`
    : `WITH given AS (SELECT ${d === 'postgres' ? 'CAST(? AS INT) AS id, CAST(? AS TEXT) AS name' : '? AS id, ? AS name'}) INSERT INTO ${TABLE} (id, name) SELECT id, name FROM given WHERE true`;
  const both = ['id', 'name'];
  return [
    hand('handRead', 'HandRow', `SELECT id, name FROM ${TABLE} WHERE id = ?`, [ID_NAME[0]], ['id']),
    hand('handReadMain', 'HandRow', `SELECT id, name FROM ${TABLE} WHERE id = ?`, [ID_NAME[0]], ['id'], options(null, 'main')),
    hand('handInsert', 'HandSummary', insert, ID_NAME, both, options(false, null)),
    hand('handInsertBack', 'HandRow', insert + back, ID_NAME, both, options(true, null)),
    hand('handUpdate', 'HandSummary', `UPDATE ${TABLE} SET name = ? WHERE id = ?`, ID_NAME, ['name', 'id'], options(false, null)),
    hand('handUpdateBack', 'HandRow', `UPDATE ${TABLE} SET name = ? WHERE id = ?${back}`, ID_NAME, ['name', 'id'], options(true, null)),
    hand('handDelete', 'HandSummary', `DELETE FROM ${TABLE} WHERE id = ?`, [ID_NAME[0]], ['id'], options(false, null)),
    hand('handDeleteBack', 'HandRow', `DELETE FROM ${TABLE} WHERE id = ?${back}`, [ID_NAME[0]], ['id'], options(true, null)),
    hand('handWith', 'HandSummary', withFirst, d === 'mysql' ? [ID_NAME[1]] : ID_NAME, d === 'mysql' ? ['name'] : both, options(false, null)),
    hand('handInsertMain', 'HandSummary', insert, ID_NAME, both, options(false, 'main')),
    hand('handInsertMainBack', 'HandRow', insert + back, ID_NAME, both, options(true, 'main')),
    // 番号が順でない引数。2 つとも整数なので、取り違えてもエラーにならない。
    ...(d !== 'postgres' ? [] : [
      hand('handNumbered', 'HandRow', 'SELECT id, name FROM confm_items WHERE grp = $2 AND id = $1', ID_GRP, ['id', 'grp']),
      hand('handNumberedSet', 'HandSummary', 'UPDATE confm_items SET grp = $2 WHERE id = $1 AND qty > $1', ID_GRP, ['id', 'grp'], options(false, null)),
    ]),
    hand('handInsertUnmarked', 'HandRow', `${insert}${d === 'mysql' ? '' : ' RETURNING id, name'}`, ID_NAME, both),
  ];
}
/** 生成器が作った源に、手で書いた入口を足す。 */
export function withHandWritten(source: string, d: Dialect): string {
  const at = source.lastIndexOf('}');
  const methods = handWritten(d).map((h) => `  @behavior static ${h.name}(${h.params.map((p) => `${p.name}: ${p.type}`).join(', ')}): ${h.returnType} {\n    ${h.body}\n  }\n`).join('');
  return `${source.slice(0, at)}${methods}}\ninterface HandRow { id: Int; name: string | null }\ninterface HandSummary { changes: Int; lastInsertRowid: Int }\n`;
}

/** 手で書いた入口が返す物。件数で形が変わらず、いつも一覧。 */
export const summary = (changes: number): Expect => value([{ changes: BigInt(changes) }]);
