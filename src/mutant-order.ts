import { createHash } from 'node:crypto';

// Puts `list` in a random order, in place, and gives it back (spec 9.5). The `seed`, such as the
// head SHA, fixes the order: the same seed and the same list give the same order each time.
//
// Stryker tests the mutants in the order of the code. When the budget stops it, a sample in that
// order holds the first changed lines and not the last. In a random order, the mutants that
// Stryker finished are a random sample of all of them, as the 95% interval needs.
//
// It is a Fisher-Yates shuffle. Each random number is the first 6 bytes of the SHA-256 of the seed
// and the step, so it needs no state, and it is the same in every version of Node.
export function shuffleBySeed(list, seed) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random(seed, i) * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// A number from 0 up to, but not including, 1, fixed by the seed and the step.
function random(seed, step) {
  return createHash('sha256').update(`${seed}\n${step}`).digest().readUIntBE(0, 6) / 2 ** 48;
}

// The items of `list` that a sample leaves out (spec 9.5). `list` is in the order of the tests,
// and `lineOf` gives the line of an item, such as "src/a.js:12". The sample keeps the first
// `perLine` items of each line, and stops when it has `limit` items. null means no such limit.
// The order decides, so with the order that shuffleBySeed gives, the same seed keeps the same
// items each time.
export function leftOutOfSample(list, lineOf, { perLine = null, limit = null } = {}) {
  const onLine = new Map();
  const leftOut = [];
  let kept = 0;
  for (const item of list) {
    const line = lineOf(item);
    const count = onLine.get(line) ?? 0;
    if ((perLine !== null && count >= perLine) || (limit !== null && kept >= limit)) {
      leftOut.push(item);
      continue;
    }
    onLine.set(line, count + 1);
    kept += 1;
  }
  return leftOut;
}

// The status that Exhibit's Stryker reporter writes for a mutant that the sample left out.
export const NOT_SAMPLED = 'NotSampled';
