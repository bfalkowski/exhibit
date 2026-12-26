// What a test process of a Stryker run gets and gives (src/bun-test-runner.ts, spec 9.5). The
// test files come from the change, so the process must not get more than it needs, and its output
// must not grow without limit in Exhibit's memory.

// The env variables of a Stryker run that only Exhibit's reporter reads (src/stryker-reporter.ts).
// EXHIBIT_MUTANTS_FILE names the file with each mutant's status. A test that knew it could add
// lines that say "Killed".
const REPORTER_ONLY = ['EXHIBIT_MUTANTS_FILE', 'EXHIBIT_MUTANT_SEED'];

// A copy of `env` for a test process: without the variables that only the reporter reads.
export function testProcessEnv(env) {
  const clean = { ...env };
  for (const name of REPORTER_ONLY) delete clean[name];
  return clean;
}

// The most output of one test process that Exhibit keeps, in bytes. bun test prints its counts
// and the names of the failed tests at the end, so the end is the part to keep.
export const OUTPUT_KEPT_BYTES = 1024 * 1024;

// Collects chunks of output and keeps only the last `limit` bytes, so a test that prints without
// end cannot fill the memory. `add` takes a Buffer, and `text` gives what is kept as a string.
export function tailKeeper(limit = OUTPUT_KEPT_BYTES) {
  let chunks = [];
  let size = 0;
  return {
    add(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit * 2) {
        const tail = Buffer.concat(chunks).subarray(size - limit);
        chunks = [tail];
        size = tail.length;
      }
    },
    text() {
      const all = Buffer.concat(chunks);
      return all.subarray(Math.max(0, all.length - limit)).toString('utf8');
    }
  };
}
