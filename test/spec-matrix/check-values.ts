/** Compares the outcome of every pair of `values.ts` with what is right, and with the published version. */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { legal } from './legal';
import { CHANGED, NEW } from './published/changed';
import { OTHERS, outcome, told, WAYS, type Dialect, type Outcome, type Way } from './run-values';
import { EXPECTED, KINDS, PLACES, type Expected, type Kind, type PlaceName } from './values';

export type Published = { readonly version: string; readonly cells: Readonly<Record<string, string>> };
/** An outcome in one text: of a failure only that it is one, as the messages of two versions differ. */
export const short = (o: Outcome): string => (o.how === 'seen' ? o.seen : 'fails');
export const fileOf = (dialect: Dialect): string => resolve(__dirname, 'published', `${dialect}.json`);
/** The name of a pair in the lists; a run without a middleware has a name of its own where the two differ in the published version. */
export const cells = (): { name: string; place: PlaceName; kind: Kind }[] =>
  (Object.keys(PLACES) as PlaceName[]).flatMap((place) => (Object.keys(KINDS) as Kind[]).map((kind) => ({ name: `${place} / ${kind}`, place, kind })));
export const publishedOf = (cells: Published['cells'], name: string, way: Way): string | undefined => (way === 'without' ? cells[`${name} / ${way}`] : undefined) ?? cells[name];

const right = (e: Expected, place: PlaceName, o: Outcome, way: Way): boolean =>
  e === 'refused' && way !== 'without' ? o.how === 'refused' : e === 'refused' || e === 'fails' ? o.how !== 'seen' : o.how === 'seen' && o.seen === told(e === 'left out' ? PLACES[place].without : e.seen);

export async function checkValues(dialect: Dialect): Promise<{ readonly wrong: string[]; readonly told: string }> {
  if (!existsSync(fileOf(dialect))) throw new Error(`${fileOf(dialect)}: run the published version first`);
  const published = JSON.parse(readFileSync(fileOf(dialect), 'utf8')) as Published;
  const typed = legal();
  const changed = new Map(CHANGED.filter((c) => c.on.includes(dialect)).flatMap((c) => Object.entries(c.cells)));
  const wrong: string[] = [];
  const n = { joined: 0, new: 0, all: 0, said: 0, asPublished: 0, untyped: 0, refused: 0, changed: 0 };
  const differs = new Set<string>();
  for (const { name: pair, place, kind } of cells()) for (const way of WAYS) {
    n.all++;
    const o = await outcome(dialect, place, kind, way);
    const [now, was, typedPair] = [short(o), publishedOf(published.cells, pair, way), typed.has(pair)];
    const name = way === 'without' ? `${pair} / ${way}` : pair;
    const said = EXPECTED[place][kind];
    if (was === undefined) wrong.push(`${name}: the published version was not run with it`);
    // Whatever is given, and whatever the published version did: a call writes the rows it names.
    if (now.includes(OTHERS)) {
      wrong.push(`${name}: rows the call does not name were written: ${now}`);
      continue;
    }
    if (said !== undefined) {
      n.said++;
      if (!right(said, place, o, way)) wrong.push(`${name}: expected ${typeof said === 'string' ? said : told(said.seen)}, got ${o.how} ${o.seen}`);
      continue; // what is right is what the specification says, whatever the published version did
    }
    if (typedPair) n.asPublished++;
    else n.untyped++;
    if (NEW[place] !== undefined) {
      n.new++;
      if (was !== 'fails') wrong.push(`${name}: the place is said to be new, and ${published.version} gave ${was}`);
    } else if (now === was) {
    } else if (!typedPair && now === 'fails') {
      // A value the types refuse may fail where it did not; another value or another row in silence is a change like any other.
      n.refused++;
    } else if (way === 'without' && now === published.cells[pair]) {
      // In the published version a write without a middleware took a way of its own, on MySQL with NULL for a value it had no place for.
      n.joined++;
    } else if (changed.get(pair) === now) {
      n.changed++;
      differs.add(pair);
    }
    else wrong.push(`${name}: ${published.version} gave ${was}, now ${now}${typedPair ? '' : ' (not of the types)'}`);
  }
  for (const pair of changed.keys()) if (!differs.has(pair)) wrong.push(`${pair}: is in the list of what changed, and has not`);
  return { wrong, told: `${dialect}: ${n.all} runs of ${n.all / WAYS.length} pairs, ${n.said} said by the specification, ${n.asPublished} as in ${published.version}, ${n.untyped} the types refuse (${n.refused} of them fail now, which they did not), ${n.changed} changed since ${published.version}, ${n.new} in places it does not have, ${n.joined} without a middleware as with one, which they were not` };
}
