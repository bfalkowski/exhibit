import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeTestsKept, TestResults, testsKept } from '../src/test-runs.ts';

// The tests-kept collector (spec 9.16): no test that ran on the base is gone or skipped on the head.

// Test results where every name starts with its file, as Bun and Node 22 give them.
const results = (entries: [string, string][]) => new TestResults(entries, entries.map(([name]) => name));
type Result = { status: string, how_to_fix?: string, details: { ran_on_base?: number | null, removed?: string[], skipped?: string[], base_error?: object } };
const kept = (base: TestResults | undefined, head: TestResults, more = {}): Promise<Result> => testsKept({}, { testRuns: async () => ({ base, head, ...more }) });

const BASE: [string, string][] = [['test/a.test.js > adds', 'passed'], ['test/a.test.js > subtracts', 'passed'], ['test/b.test.js > sorts', 'failed'], ['test/b.test.js > later', 'skipped']];

test('a head that has every test that ran on the base is met, and new tests change nothing', async () => {
  const same = await kept(results(BASE), results(BASE));
  assert.equal(same.status, 'met');
  assert.deepEqual(same.details, { ran_on_base: 3, removed: [], skipped: [] });
  const more = await kept(results(BASE), results([...BASE, ['test/c.test.js > new', 'passed']]));
  assert.equal(more.status, 'met');
  // A test that the base skipped did not run there, so the head can drop it.
  assert.equal((await kept(results(BASE), results(BASE.slice(0, 3)))).status, 'met');
  assert.equal(describeTestsKept(same.details), " Tests that ran on the base: 3. Not in the head's results: 0. Skipped on the head: 0.");
});

test('a test that ran on the base and is gone on the head is missing, also when it failed on the base', async () => {
  // The change removes the test that failed on the base, so every test on the head passes.
  const gone = await kept(results(BASE), results(BASE.slice(0, 2)));
  assert.equal(gone.status, 'missing');
  assert.deepEqual(gone.details, { ran_on_base: 3, removed: ['test/b.test.js > sorts'], skipped: [] });
  assert.equal(gone.how_to_fix, "1 test that ran on the base is not in the head's results: test/b.test.js > sorts. Put it back. If the change renamed a test, or the test was right to go, a person must confirm it.");
});

test('a test that ran on the base and is skipped on the head is missing', async () => {
  const skipped = await kept(results(BASE), results([BASE[0], ['test/a.test.js > subtracts', 'skipped'], BASE[2]]));
  assert.equal(skipped.status, 'missing');
  assert.deepEqual(skipped.details, { ran_on_base: 3, removed: [], skipped: ['test/a.test.js > subtracts'] });
  assert.match(skipped.how_to_fix, /^1 test that ran on the base is skipped on the head: test\/a\.test\.js > subtracts\. Put it back\./);
  // A test that still runs, with any result, is kept: tests-before-after judges the result.
  assert.equal((await kept(results(BASE), results([BASE[0], ['test/a.test.js > subtracts', 'failed'], BASE[2]]))).status, 'met');
});

test('a test in a file that moved is kept, and each new test stands for one base test only', async () => {
  // test/a.test.js moved to test/math/a.test.js, so both names start with another file.
  const moved = await kept(results(BASE), results([['test/math/a.test.js > adds', 'passed'], ['test/math/a.test.js > subtracts', 'passed'], BASE[2]]));
  assert.equal(moved.status, 'met');
  // Only one of the two came over: the other is removed.
  const half = await kept(results(BASE), results([['test/math/a.test.js > adds', 'passed'], BASE[2]]));
  assert.deepEqual(half.details.removed, ['test/a.test.js > subtracts']);
  // Two base tests with the same name in two files, and one new test with that name: one is removed.
  const twins = results([['test/a.test.js > works', 'passed'], ['test/b.test.js > works', 'passed']]);
  const one = await kept(twins, results([['test/c.test.js > works', 'passed']]));
  assert.deepEqual(one.details.removed, ['test/b.test.js > works']);
  // A test that is on the base and on the head under one name does not stand for a removed one.
  const stays = await kept(twins, results([['test/a.test.js > works', 'passed']]));
  assert.deepEqual(stays.details.removed, ['test/b.test.js > works']);
  // A new test that the head skips does not stand for a removed test.
  const hidden = await kept(results(BASE), results([['test/math/a.test.js > adds', 'skipped'], BASE[1], BASE[2]]));
  assert.deepEqual(hidden.details.removed, ['test/a.test.js > adds']);
});

test('with no results on the base, Exhibit cannot tell, and says unknown', async () => {
  const baseError = { message: 'the command wrote no JUnit file', howToFix: 'Fix it.' };
  const unknown = await kept(undefined, results(BASE), { baseError });
  assert.equal(unknown.status, 'unknown');
  assert.deepEqual(unknown.details, { ran_on_base: null, removed: [], skipped: [], base_error: { message: 'the command wrote no JUnit file', how_to_fix: 'Fix it.' } });
  assert.match(unknown.how_to_fix, /^The tests gave no results on the base, so Exhibit cannot tell whether the change removed or skipped a test: the command wrote no JUnit file\./);
  assert.equal(describeTestsKept(unknown.details), '');
  // With results on the base, the same head is met.
  assert.equal((await kept(results(BASE), results(BASE))).status, 'met');
});
