/**
 * How many parents a read of relations with many of them reads, call by call: 50 to 150, each number once. An application
 * rarely asks for the same number twice, and a statement with one placeholder for each key is then another text each time.
 *
 * Every cell and library, in every language and against every database, takes the number at the same place: call `it` that of
 * `it - 1`, and round again after 101. Written once (mulberry32, seed 20261227, Fisher-Yates), and not made again. The last is 100,
 * the middle of them, which call 0 takes: the one that is not timed.
 */
// @implements BENCH-1
export const PARENTS: readonly number[] = [
  56, 83, 75, 53, 130, 84, 136, 109, 115, 91, 122, 125, 98, 99, 147, 90, 101, 104, 87, 132,
  135, 69, 96, 140, 61, 95, 63, 141, 59, 51, 85, 144, 92, 110, 112, 102, 120, 146, 105, 131,
  142, 66, 134, 139, 148, 129, 65, 58, 54, 124, 137, 64, 138, 80, 111, 71, 78, 128, 70, 133,
  94, 88, 121, 72, 116, 117, 82, 86, 79, 150, 57, 108, 97, 106, 62, 107, 74, 68, 52, 55,
  50, 127, 119, 126, 73, 67, 123, 76, 103, 113, 89, 77, 60, 143, 149, 118, 145, 114, 81, 93,
  100,
];
