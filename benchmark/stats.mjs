/** The statistics the benchmarks share. A sample is the numbers of the runs. */

// @implements BENCH-2
export const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The upper tail of the normal distribution (Abramowitz and Stegun 26.2.17). */
// @implements BENCH-2
function upperTail(z) {
  if (z < 0) return 1 - upperTail(-z);
  const t = 1 / (1 + 0.2316419 * z);
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) * poly;
}

/** The ranks of `xs`, equal ones sharing theirs, and what the ties take from the variance. */
// @implements BENCH-2
function ranks(xs) {
  const order = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const rank = new Array(xs.length);
  let ties = 0;
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j < order.length && xs[order[j]] === xs[order[i]]) j++;
    for (let k = i; k < j; k++) rank[order[k]] = (i + j + 1) / 2;
    ties += (j - i) ** 3 - (j - i);
    i = j;
  }
  return { rank, ties };
}

/** The Wilcoxon rank-sum test: how likely `xs` would be this much above `ys` by chance. */
// @implements BENCH-2
export function rankSum(xs, ys) {
  const [m, n] = [xs.length, ys.length];
  const { rank, ties } = ranks([...xs, ...ys]);
  const u = rank.slice(0, m).reduce((a, b) => a + b, 0) - (m * (m + 1)) / 2;
  const sd = Math.sqrt(((m * n) / 12) * (m + n + 1 - ties / ((m + n) * (m + n - 1))));
  return sd === 0 ? 1 : upperTail((u - (m * n) / 2 - 0.5) / sd);
}

/** The Wilcoxon signed-rank test of pairs, given their differences: how likely they would be this far from 0, on either side, by chance. */
// @implements BENCH-2
export function signedRank(differences) {
  const d = differences.filter((x) => x !== 0);
  const n = d.length;
  if (n === 0) return 1;
  const { rank, ties } = ranks(d.map(Math.abs));
  const w = rank.reduce((sum, r, i) => sum + (d[i] > 0 ? r : 0), 0);
  const sd = Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24 - ties / 48);
  return Math.min(1, 2 * upperTail((Math.abs(w - (n * (n + 1)) / 4) - 0.5) / sd));
}

/** Which of the tests hold when a share of `rate` of those that hold may be wrong. */
// @implements BENCH-2
export function benjaminiHochberg(ps, rate) {
  const order = ps.map((_, i) => i).sort((a, b) => ps[a] - ps[b]);
  let last = -1;
  order.forEach((at, i) => {
    if (ps[at] <= (rate * (i + 1)) / ps.length) last = i;
  });
  const held = new Array(ps.length).fill(false);
  for (let i = 0; i <= last; i++) held[order[i]] = true;
  return held;
}

/** How far `xs` is above `ys`: the median of all the differences of one of each. */
// @implements BENCH-2
export const hodgesLehmann = (xs, ys) => median(xs.flatMap((x) => ys.map((y) => x - y)));

/**
 * The rows that are slower than they were, by more than chance: a one-sided rank-sum test of the runs, at 5 % over all the
 * rows (Benjamini–Hochberg). A row is `[name, now, then]`, each of them the ratio to the hand-written function in every run:
 * a ratio, and not a time, so that the machine may be another one.
 */
// @implements BENCH-2
export function slowerThanKept(rows) {
  const slower = benjaminiHochberg(rows.map(([, now, then]) => rankSum(now, then)), 0.05);
  return rows.filter((_, i) => slower[i]).map(([name, now, then]) => `${name}: ${median(then).toFixed(2)} → ${median(now).toFixed(2)} of the hand-written function (${hodgesLehmann(now, then).toFixed(2)} more)`);
}
