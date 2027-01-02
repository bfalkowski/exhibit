import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExhibit, renderSummary } from '../src/check.ts';
import { checkExhibit } from '../src/exhibit-schema.ts';
import { leftOutOfSample, planEveryTest, shuffleBySeed } from '../src/mutant-order.ts';
import { changedLines, coverageRunStop, describeMutation, failedInFirstRun, filesFound, judge, mutationCollector, coverageRunMinutes, nearestTests, readOutcome, runStrykerProcess, strykerPattern, testsByDistance, testsThatReach } from '../src/mutation.ts';
import { stringify as stringifyYaml } from 'yaml';
import { dropGitEnv, gitEnv } from './fixtures/git-env.js';

dropGitEnv();
const bin = fileURLToPath(new URL('../bin/exhibit.ts', import.meta.url));

// The bug of Exhibit's PR 252, made small: a path check that took "starts with the root" also let
// "/repos/shopping" through when the root was "/repos/shop". The fix adds the "/" boundary.
const OLD_CODE = `export function inside(root, path) {
  return path.startsWith(root);
}
`;
const NEW_CODE = `export function inside(root, path) {
  return path === root || path.startsWith(root + '/');
}
`;
// A weak test: it passes on the new code, but it checks only one path inside the root.
const WEAK_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inside } from '../src/inside.js';
test('a path in the root is inside', () => {
  assert.equal(inside('/repos/shop', '/repos/shop/a'), true);
});
`;
// A strong test: it checks the root itself, a path inside, and the neighbor that the bug let in.
// It also runs a script of the repo directly, so it needs the script's execute bit in Stryker's
// copy of the repo.
const STRONG_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { inside } from '../src/inside.js';
test('the helper script runs', () => {
  assert.equal(execFileSync(new URL('./helper.js', import.meta.url).pathname, { encoding: 'utf8' }), 'ok');
});
test('the root and a path in it are inside', () => {
  assert.equal(inside('/repos/shop', '/repos/shop'), true);
  assert.equal(inside('/repos/shop', '/repos/shop/a'), true);
});
test('a neighbor that starts with the same letters is not inside', () => {
  assert.equal(inside('/repos/shop', '/repos/shopping'), false);
  assert.equal(inside('/repos/shop', '/repos/other'), false);
});
`;
// A script that a test runs directly, as Building58's tests run their fake gh.
const HELPER = `#!/usr/bin/env bun
process.stdout.write('ok');
`;
const FAILING_TEST = WEAK_TEST.replace("'/repos/shop/a'), true", "'/repos/shop/a'), false");
// A test file that takes far longer than any budget in these tests. It writes its process ID to
// the folder PID_DIR, so the test can check that the process is gone after the run.
const SLOW_TEST = `import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inside } from '../src/inside.js';
writeFileSync(join(process.env.PID_DIR, String(process.pid)), '');
test('slow', async () => { inside('/a', '/a'); await new Promise((resolve) => setTimeout(resolve, 600000)); });
`;

// A test file that fails the first time it runs and passes after that, as a test does that fails
// now and then under load. It keeps a marker file in the folder FLAKY_DIR, outside the worktree,
// so Stryker's copy of the repo cannot hide it. It imports the changed file, so Exhibit picks it.
const FIRST_RUN_FAILS_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inside } from '../src/inside.js';
test('fails on its first run only', () => {
  const marker = join(process.env.FLAKY_DIR, 'ran');
  const first = !existsSync(marker);
  writeFileSync(marker, '');
  assert.equal(first, false, 'the first run fails by chance');
});
`;

// A test file whose process dies the first time it runs, as a process can die under load. The tap
// runner then has no result for the file, and Stryker says that a test resulted in an error. It
// keeps a marker file in the folder FLAKY_DIR, as FIRST_RUN_FAILS_TEST does.
const FIRST_RUN_DIES_TEST = `import { test } from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inside } from '../src/inside.js';
const marker = join(process.env.FLAKY_DIR, 'died');
if (!existsSync(marker)) {
  writeFileSync(marker, '');
  process.kill(process.pid, 'SIGKILL');
}
test('dies on its first run only', () => { inside('/a', '/a'); });
`;

function policy({ min = 0.8, budget = 120, extra = '' } = {}) {
  return `version: 3
settings:
  mutation_test_files: ["test/*.test.js"]
  mutation_budget_seconds: ${budget}
${extra}default:
  risk: medium
  needs:
    - mutation: { min: ${min} }
`;
}

// A repo with the old code on main (tag start), and one branch for each head. Each branch makes
// the fix and adds a test. Dates and names are fixed, so the SHAs are the same each time.
function buildRepo(t, { policyText = policy(), heads, startFiles = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-mutation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const repo = join(dir, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  let tick = 0;
  const git = (...args) => {
    const date = `2026-01-05T09:${String(tick).padStart(2, '0')}:00Z`;
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv(home, { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) });
  };
  const commit = (files, message) => {
    for (const [path, file] of Object.entries(files)) {
      const { text, mode = 0o644 } = typeof file === 'string' ? { text: file } : file;
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
      chmodSync(join(repo, path), mode);
      git('add', path);
    }
    tick += 1;
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'main');
  commit({ 'evidence.yml': policyText, 'package.json': '{ "type": "module", "private": true }\n', 'src/inside.js': OLD_CODE, 'src/twice.js': OLD_CODE, 'README.md': 'hi\n', ...startFiles }, 'start');
  git('tag', 'start');
  for (const [name, files] of Object.entries(heads)) {
    git('checkout', '-q', '-b', name, 'start');
    commit(files, name);
  }
  git('checkout', '-q', 'main');
  return { repo, home };
}

const exhibitCheck = ({ repo, home }, head, extra = {}) => spawnSync(process.execPath, [bin, 'check', '--base', 'start', '--head', head], { cwd: repo, encoding: 'utf8', env: gitEnv(home, extra) });
const read = (repo, file) => readFileSync(join(repo, '.exhibit', file), 'utf8');

test('a change with a weak test needs a person, with the surviving mutants listed, and the same change with a strong test meets the policy', async (t) => {
  const fixture = buildRepo(t, {
    heads: {
      weak: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST },
      strong: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': STRONG_TEST, 'test/helper.js': { text: HELPER, mode: 0o755 } }
    }
  });

  const weak = exhibitCheck(fixture, 'weak');
  assert.equal(weak.status, 1, weak.stderr + weak.stdout);
  const weakEvidence = JSON.parse(read(fixture.repo, 'evidence.json'));
  assert.deepEqual(checkExhibit(weakEvidence), []);
  const item = weakEvidence.requirements[0];
  assert.equal(item.status, 'failed');
  assert.equal(item.details.complete, true);
  assert.deepEqual(item.details.mutated, [{ path: 'src/inside.js', lines: [[2, 2]] }]);
  assert.deepEqual(item.details.test_files, ['test/inside.test.js']);
  assert.ok(item.details.survived > 0);
  assert.ok(item.details.catch_rate < 0.8);
  assert.equal(item.details.survivors.length, item.details.survived);
  // The mutant that brings PR 252's bug back: without the "/" the neighbor gets in again.
  assert.ok(item.details.survivors.some((mutant) => mutant.file === 'src/inside.js' && mutant.line === 2 && mutant.original === "'/'" && mutant.replacement === '""'), JSON.stringify(item.details.survivors));
  assert.match(weakEvidence.gaps[0].how_to_fix, /survived/);
  const summary = read(fixture.repo, 'summary.md');
  assert.match(summary, /mutation \(from default\): failed\. Catch rate /);
  assert.match(summary, /src\/inside\.js:2 StringLiteral: `'\/'` became `""`/);

  const strong = exhibitCheck(fixture, 'strong');
  assert.equal(strong.status, 0, strong.stderr + strong.stdout);
  const strongEvidence = JSON.parse(read(fixture.repo, 'evidence.json'));
  assert.equal(strongEvidence.verdict, 'meets_policy');
  assert.equal(strongEvidence.requirements[0].status, 'met');
  assert.equal(strongEvidence.requirements[0].details.survived, 0);
  assert.equal(strongEvidence.requirements[0].details.n, weakEvidence.requirements[0].details.n);
});

test('exhibit check with mutation_per_line and mutation_limit tests a sample, and says how many mutants it left out', async (t) => {
  const heads = { both: { 'src/a.js': eightLines('a'), 'src/b.js': eightLines('b'), 'test/both.test.js': KILLS_ALL_TEST } };
  const sampled = buildRepo(t, { policyText: policy({ extra: '  mutation_per_line: 1\n  mutation_limit: 5\n' }), heads });
  const run = exhibitCheck(sampled, 'both');
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const evidence = JSON.parse(read(sampled.repo, 'evidence.json'));
  assert.deepEqual(checkExhibit(evidence), []);
  const { details } = evidence.requirements[0];
  assert.deepEqual([evidence.requirements[0].status, details.n, details.killed, details.complete], ['met', 5, 5, true]);
  assert.deepEqual([details.sample.per_line, details.sample.limit], [1, 5]);
  assert.ok(details.sample.not_tested > 11, JSON.stringify(details.sample));
  assert.equal('unmatched_marks' in details, false);
  assert.match(read(sampled.repo, 'summary.md'), new RegExp(`Exhibit tested a sample of the JavaScript and TypeScript mutants, at most 1 for each changed line and at most 5 in all, so ${details.sample.not_tested} mutants were not tested\\.`));

  // The same change with no sample settings: every mutant is tested, and there is no sample field.
  const whole = buildRepo(t, { heads });
  const all = exhibitCheck(whole, 'both');
  assert.equal(all.status, 0, all.stderr + all.stdout);
  const full = JSON.parse(read(whole.repo, 'evidence.json')).requirements[0].details;
  assert.equal(full.n, 5 + details.sample.not_tested);
  assert.equal('sample' in full, false);
  assert.doesNotMatch(read(whole.repo, 'summary.md'), /tested a sample/);
});

test('mutants marked as equivalent in the base policy drop out of a later run, also when their lines move', async (t) => {
  const first = buildRepo(t, { heads: { weak: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST } } });
  const weak = exhibitCheck(first, 'weak');
  assert.equal(weak.status, 1, weak.stderr + weak.stdout);
  const { survivors } = JSON.parse(read(first.repo, 'evidence.json')).requirements[0].details;
  assert.ok(survivors.length > 0);
  assert.ok(survivors.every((mutant) => mutant.line_text === "return path === root || path.startsWith(root + '/');"), JSON.stringify(survivors));

  // A person marks every survivor in the policy on main. The next change puts a comment line
  // above the code, so each mutant is one line lower than when it was marked.
  const marks = survivors.map(({ file, line_text: lineText, mutator, original, replacement }) => ({ file, line_text: lineText, mutator, original, replacement, reason: 'A person judged it.' }));
  // Three old marks too: one for the line before the change, which no mutant has now, one for a
  // line that the change did not touch, and one for a file that the change did not touch.
  const stale = { file: 'src/inside.js', line_text: 'return path.startsWith(root);', mutator: 'MethodExpression', original: 'path.startsWith(root)', replacement: 'path.endsWith(root)', reason: 'An old mark.' };
  const oldMarks = [stale, { ...stale, line_text: 'export function inside(root, path) {' }, { ...stale, file: 'src/twice.js' }];
  const later = buildRepo(t, {
    policyText: `${policy()}${stringifyYaml({ equivalent_mutants: [...marks, ...oldMarks] })}`,
    heads: { moved: { 'src/inside.js': `// Says if a path is in a folder.\n${NEW_CODE}`, 'test/inside.test.js': WEAK_TEST } }
  });
  const moved = exhibitCheck(later, 'moved');
  assert.equal(moved.status, 0, moved.stderr + moved.stdout);
  const evidence = JSON.parse(read(later.repo, 'evidence.json'));
  assert.deepEqual(checkExhibit(evidence), []);
  assert.equal(evidence.verdict, 'meets_policy');
  const { details } = evidence.requirements[0];
  assert.equal(details.survived, 0);
  assert.equal(details.equivalent, survivors.length);
  assert.deepEqual(details.equivalent_mutants.map(({ line, mutator, replacement }) => ({ line, mutator, replacement })), survivors.map(({ line, mutator, replacement }) => ({ line: line + 1, mutator, replacement })));
  assert.match(read(later.repo, 'summary.md'), /Marked as equivalent, so they do not count:\n {4}- src\/inside\.js:3 /);
  assert.deepEqual(details.unmatched_marks, [stale]);
  assert.match(read(later.repo, 'summary.md'), /matched no mutant on the changed lines, so fix or remove them:\n {4}- src\/inside\.js `return path\.startsWith\(root\);` MethodExpression/);

  // A PR that marks its own survivors: the marks are only on the head, so they are not used, and
  // the change to the policy needs a person.
  const own = buildRepo(t, { heads: { selfmark: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST, 'evidence.yml': `${policy()}${stringifyYaml({ equivalent_mutants: marks })}` } } });
  const selfmark = exhibitCheck(own, 'selfmark');
  assert.equal(selfmark.status, 1, selfmark.stderr + selfmark.stdout);
  const ownEvidence = JSON.parse(read(own.repo, 'evidence.json'));
  assert.equal(ownEvidence.requirements[0].status, 'failed');
  assert.equal(ownEvidence.requirements[0].details.equivalent, 0);
  assert.equal(ownEvidence.requirements[0].details.survived, survivors.length);
  assert.deepEqual(ownEvidence.gaps.map((gap) => gap.type), ['mutation', 'policy-change']);
});

test('when a test fails on the head, mutation is unknown and the verdict is inconclusive, never error and never meets_policy', async (t) => {
  // min 0 would pass any catch rate, so only the unknown status can stop meets_policy.
  const fixture = buildRepo(t, { policyText: policy({ min: 0 }), heads: { broken: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': FAILING_TEST } } });
  const run = exhibitCheck(fixture, 'broken');
  // Exit code 1, as for needs_person. Exit code 2 would say that Exhibit itself failed.
  assert.equal(run.status, 1, run.stderr + run.stdout);
  const evidence = JSON.parse(read(fixture.repo, 'evidence.json'));
  assert.equal(evidence.verdict, 'inconclusive');
  assert.equal(evidence.requirements[0].status, 'unknown');
  // The test failed in Stryker's coverage run, so Exhibit ran Stryker a second time, and it failed
  // there again.
  // The gap names the test and both logs.
  const { how_to_fix: howToFix } = evidence.gaps[0];
  assert.match(howToFix, /test\/inside\.test\.js/);
  assert.match(howToFix, /a path in the root is inside/);
  assert.match(howToFix, /both times a test failed in Stryker's coverage run/);
  assert.match(howToFix, /\.exhibit\/mutation\/output\.log/);
  assert.match(howToFix, /\.exhibit\/mutation\/output-again\.log/);
  assert.deepEqual(evidence.requirements[0].details.failed_in_first_run.map((failure) => failure.test), ['test/inside.test.js']);
  assert.match(read(fixture.repo, 'mutation/output.log'), /failed/i);
  assert.match(read(fixture.repo, 'mutation/output-again.log'), /failed/i);
  assert.match(howToFix, /^A test fails on the head, so Stryker stopped before it tested a mutant/);

  // With tests-before-after in the policy too, that requirement fails for the same test, and the
  // verdict is needs_person: the builder must fix the test. It was error before ticket 495.
  const both = `version: 3
settings:
  test_command: "bun test --timeout=20000 --reporter=junit --reporter-outfile=.exhibit/junit.xml ./test/"
  test_results: .exhibit/junit.xml
  mutation_test_files: ["test/*.test.js"]
  mutation_budget_seconds: 120
default:
  risk: medium
  needs:
    - tests-before-after
    - mutation: { min: 0 }
`;
  const red = buildRepo(t, { policyText: both, heads: { broken: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': FAILING_TEST } } });
  const redRun = exhibitCheck(red, 'broken');
  assert.equal(redRun.status, 1, redRun.stderr + redRun.stdout);
  const redEvidence = JSON.parse(read(red.repo, 'evidence.json'));
  assert.equal(redEvidence.verdict, 'needs_person');
  assert.deepEqual(redEvidence.requirements.map((item) => `${item.type}:${item.status}`), ['tests-before-after:failed', 'mutation:unknown']);
});

test('a test that fails only on Stryker\'s first run makes Exhibit run Stryker once more, and the test is flaky', async (t) => {
  const fixture = buildRepo(t, {
    heads: { flaky: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': STRONG_TEST, 'test/helper.js': { text: HELPER, mode: 0o755 }, 'test/flaky.test.js': FIRST_RUN_FAILS_TEST } }
  });
  const marks = join(fixture.home, 'flaky');
  mkdirSync(marks);
  const run = exhibitCheck(fixture, 'flaky', { FLAKY_DIR: marks });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const evidence = JSON.parse(read(fixture.repo, 'evidence.json'));
  assert.deepEqual(checkExhibit(evidence), []);
  assert.equal(evidence.verdict, 'meets_policy');
  const item = evidence.requirements[0];
  assert.equal(item.status, 'met');
  assert.equal(item.details.complete, true);
  assert.equal(item.details.survived, 0);
  assert.equal(item.details.output, '.exhibit/mutation/output-again.log');
  assert.equal(item.details.first_output, '.exhibit/mutation/output.log');
  assert.deepEqual(item.details.failed_in_first_run.map((failure) => failure.test), ['test/flaky.test.js']);
  assert.match(item.details.failed_in_first_run[0].message, /fails on its first run only/);
  assert.deepEqual(evidence.flaky_tests, ['test/flaky.test.js']);
  assert.match(read(fixture.repo, 'mutation/output.log'), /One or more tests failed in the initial test run/);
  assert.match(read(fixture.repo, 'summary.md'), /these tests failed in Stryker's coverage run: test\/flaky\.test\.js\. So Exhibit ran Stryker a second time, and these counts come from the second run\. They passed there, so they are flaky\./);
});

test('a test file whose process dies in Stryker\'s first coverage run makes Exhibit run Stryker once more, and the gap is gone', async (t) => {
  const fixture = buildRepo(t, {
    heads: { dies: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': STRONG_TEST, 'test/helper.js': { text: HELPER, mode: 0o755 }, 'test/dies.test.js': FIRST_RUN_DIES_TEST } }
  });
  const marks = join(fixture.home, 'dies');
  mkdirSync(marks);
  const run = exhibitCheck(fixture, 'dies', { FLAKY_DIR: marks });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const evidence = JSON.parse(read(fixture.repo, 'evidence.json'));
  assert.deepEqual(checkExhibit(evidence), []);
  assert.equal(evidence.verdict, 'meets_policy');
  const item = evidence.requirements[0];
  assert.equal(item.status, 'met');
  assert.equal(item.details.output, '.exhibit/mutation/output-again.log');
  assert.equal(item.details.first_output, '.exhibit/mutation/output.log');
  assert.equal(item.details.first_run_stop.cause, 'error');
  assert.match(item.details.first_run_stop.message, /test\/dies\.test\.js/);
  assert.equal(item.details.failed_in_first_run, undefined);
  // No test failed, so no test is flaky.
  assert.deepEqual(evidence.flaky_tests ?? [], []);
  assert.match(read(fixture.repo, 'mutation/output.log'), /One or more tests resulted in an error:/);
  assert.match(read(fixture.repo, 'summary.md'), /Stryker's coverage run stopped because a test file gave an error: Error running file "test\/dies\.test\.js"\..*So Exhibit ran Stryker a second time, and these counts come from the second run\./);
});

test('Stryker\'s own timeout of its coverage run shows in the outcome as a timeout, not as a budget stop', async (t) => {
  const fixture = buildRepo(t, { heads: { slow: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': SLOW_TEST } } });
  execFileSync('git', ['checkout', '-q', 'slow'], { cwd: fixture.repo, env: gitEnv(fixture.home) });
  const pids = join(fixture.home, 'pids');
  mkdirSync(pids);
  const logFile = join(fixture.home, 'output.log');
  // 0.05 minutes is 3 seconds. The test file waits 10 minutes, and the budget is 60 seconds, so only
  // Stryker's own timeout can stop the coverage run.
  const outcome = await runStrykerProcess({ root: fixture.repo, mutate: ['src/inside.js:2-2'], testFiles: ['test/inside.test.js'], budgetSeconds: 60, logFile, env: gitEnv(fixture.home, { PID_DIR: pids }), dryRunTimeoutMinutes: 0.05 });
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.complete, false);
  assert.deepEqual(outcome.coverageRunStop, { cause: 'timeout' });
  assert.deepEqual(outcome.failedInFirstRun, []);
  assert.match(readFileSync(logFile, 'utf8'), /Initial test run timed out!/);
});

test('the budget stops Stryker and every process it started', async (t) => {
  const fixture = buildRepo(t, { policyText: policy({ budget: 15 }), heads: { slow: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': SLOW_TEST } } });
  const pids = join(fixture.home, 'pids');
  mkdirSync(pids);
  const started = Date.now();
  const run = exhibitCheck(fixture, 'slow', { PID_DIR: pids });
  // The budget is 15 seconds, so that Stryker starts the slow test file before it runs out, also
  // when every test file of bun run test runs at once. The slow test waits 10 minutes, far past it.
  assert.ok(Date.now() - started < 90000, `the run took ${Date.now() - started} ms`);
  // The slow test file started, and Exhibit stopped it with Stryker.
  const testPids = readdirSync(pids).map(Number);
  assert.ok(testPids.length > 0);
  for (const pid of testPids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `the test process ${pid} is still running`);
  assert.equal(run.status, 1, run.stderr + run.stdout);
  const item = JSON.parse(read(fixture.repo, 'evidence.json')).requirements[0];
  assert.equal(item.status, 'missing');
  assert.equal(item.details.complete, false);
  assert.equal(item.details.n, 0);
  assert.match(JSON.parse(read(fixture.repo, 'evidence.json')).gaps[0].how_to_fix, /budget of 15 seconds/);
});

// Two changed files with eight changed lines each. Stryker makes two mutants on each line: one for
// the * and one for the arrow function, so 32 in all.
const eightLines = (name) => Array.from({ length: 8 }, (_, i) => `export const ${name}${i} = (x) => x * ${i + 2};\n`).join('');
// A test file that kills every mutant of both files. Each time it runs, it takes the next number
// in the folder RUN_DIR. Its first run is Stryker's coverage run. After that run and LIMIT more, it
// waits far past the budget, so only the next LIMIT mutants are killed, the same ones each time.
// The mutants whose test file waits can time out near the end of the budget, and count too. With
// the order of the code, the killed ones would all come from src/a.js. Stryker runs one test
// process at a time here: with several at once, a busy machine can start them out of order, so
// another mutant takes one of the first LIMIT numbers, and the killed ones differ between runs.
const CUT_SHORT_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as a from '../src/a.js';
import * as b from '../src/b.js';
let n = 0;
for (;;) {
  try { mkdirSync(join(process.env.RUN_DIR, String(n))); break; } catch { n += 1; }
}
test('both files', async () => {
  if (n > Number(process.env.LIMIT)) await new Promise((resolve) => setTimeout(resolve, 600000));
  for (let i = 0; i < 8; i += 1) {
    assert.equal(a['a' + i](3), 3 * (i + 2));
    assert.equal(b['b' + i](3), 3 * (i + 2));
  }
});
`;

test('a partial run tests mutants from every changed file, in an order that the seed fixes', async (t) => {
  const fixture = buildRepo(t, { heads: { both: { 'src/a.js': eightLines('a'), 'src/b.js': eightLines('b'), 'test/both.test.js': CUT_SHORT_TEST } } });
  execFileSync('git', ['checkout', '-q', 'both'], { cwd: fixture.repo, env: gitEnv(fixture.home) });
  const sample = async (seed) => {
    const runs = mkdtempSync(join(fixture.home, 'runs-'));
    const outcome = await runStrykerProcess({ root: fixture.repo, mutate: ['src/a.js:1-8', 'src/b.js:1-8'], testFiles: ['test/both.test.js'], budgetSeconds: 20, seed, logFile: join(runs, 'output.log'), env: gitEnv(fixture.home, { RUN_DIR: runs, LIMIT: '6' }), concurrency: 1 });
    assert.equal(outcome.complete, false, JSON.stringify(outcome));
    // Only the killed mutants are the same each time. The waiting test files time out about when
    // the budget runs out, so the timeouts in the sample depend on the speed of the machine.
    const killed = outcome.mutants.filter((mutant) => mutant.status === 'Killed');
    assert.equal(killed.length, 6, JSON.stringify(outcome.mutants.map((mutant) => mutant.status)));
    return killed.map((mutant) => `${relative(realpathSync(fixture.repo), mutant.fileName)}:${mutant.location.start.line}`).sort();
  };
  const seed = 'f'.repeat(40);
  const first = await sample(seed);
  // The 6 killed mutants come from both files, not only the first.
  assert.deepEqual([...new Set(first.map((place) => place.split(':')[0]))], ['src/a.js', 'src/b.js'], first.join(' '));
  // A second run with the same seed tests the same mutants first.
  assert.deepEqual(await sample(seed), first);
});

test('shuffleBySeed keeps every item, and the seed fixes the order', () => {
  const items = Array.from({ length: 50 }, (_, i) => i);
  const once = shuffleBySeed([...items], 'a'.repeat(40));
  assert.deepEqual([...once].sort((x, y) => x - y), items);
  assert.notDeepEqual(once, items);
  assert.deepEqual(shuffleBySeed([...items], 'a'.repeat(40)), once);
  assert.notDeepEqual(shuffleBySeed([...items], 'b'.repeat(40)), once);
  assert.deepEqual(shuffleBySeed([], 'a'), []);
  // Over many seeds, each of 4 items comes first about a quarter of the time.
  const first = [0, 0, 0, 0];
  for (let seed = 0; seed < 4000; seed += 1) first[shuffleBySeed([0, 1, 2, 3], String(seed))[0]] += 1;
  for (const count of first) assert.ok(count > 900 && count < 1100, first.join(' '));
});

test('leftOutOfSample keeps the first mutants of each line, up to the limit, and leaves the rest out', () => {
  // Three mutants on line 1, two on line 2, one on line 3, in the order of the tests.
  const list = ['1a', '2a', '1b', '3a', '2b', '1c'];
  const lineOf = (item) => item[0];
  // No limit leaves nothing out.
  assert.deepEqual(leftOutOfSample(list, lineOf), []);
  // One for each line: the first of each line stays.
  assert.deepEqual(leftOutOfSample(list, lineOf, { perLine: 1 }), ['1b', '2b', '1c']);
  assert.deepEqual(leftOutOfSample(list, lineOf, { perLine: 2 }), ['1c']);
  // Four in all: the first four stay, whatever their lines.
  assert.deepEqual(leftOutOfSample(list, lineOf, { limit: 4 }), ['2b', '1c']);
  // Both: one for each line, and then only two lines get a mutant.
  assert.deepEqual(leftOutOfSample(list, lineOf, { perLine: 1, limit: 2 }), ['1b', '3a', '2b', '1c']);
  // A limit that the list does not reach leaves nothing out.
  assert.deepEqual(leftOutOfSample(list, lineOf, { perLine: 3, limit: 6 }), []);
});

// A test file that kills every mutant of eightLines('a') and eightLines('b').
const KILLS_ALL_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as a from '../src/a.js';
import * as b from '../src/b.js';
test('both files', () => {
  for (let i = 0; i < 8; i += 1) {
    assert.equal(a['a' + i](3), 3 * (i + 2));
    assert.equal(b['b' + i](3), 3 * (i + 2));
  }
});
`;

test('with a sample, Stryker tests at most one mutant for each line and at most the limit, the same ones for the same seed', async (t) => {
  const fixture = buildRepo(t, { heads: { both: { 'src/a.js': eightLines('a'), 'src/b.js': eightLines('b'), 'test/both.test.js': KILLS_ALL_TEST } } });
  execFileSync('git', ['checkout', '-q', 'both'], { cwd: fixture.repo, env: gitEnv(fixture.home) });
  const run = async (seed, sample = undefined) => {
    const runs = mkdtempSync(join(fixture.home, 'runs-'));
    const outcome = await runStrykerProcess({ root: fixture.repo, mutate: ['src/a.js:1-8', 'src/b.js:1-8'], testFiles: ['test/both.test.js'], budgetSeconds: 120, seed, logFile: join(runs, 'output.log'), env: gitEnv(fixture.home), sample, dryRunTimeoutMinutes: undefined });
    assert.equal(outcome.complete, true, JSON.stringify(outcome));
    const place = (mutant) => `${relative(realpathSync(fixture.repo), mutant.fileName)}:${mutant.location.start.line}`;
    const tested = outcome.mutants.filter((mutant) => mutant.status !== 'NotSampled');
    return { all: outcome.mutants.length, tested: tested.map(place).sort(), statuses: [...new Set(tested.map((mutant) => mutant.status))], notSampled: outcome.mutants.length - tested.length };
  };
  const seed = 'f'.repeat(40);
  // With no sample, Stryker tests every mutant: more than one for each of the 16 lines.
  const whole = await run(seed);
  assert.equal(whole.notSampled, 0);
  assert.ok(whole.all > 16, String(whole.all));
  assert.equal(new Set(whole.tested).size, 16);

  // One for each line: 16 mutants, each on a line of its own, and the rest are not tested.
  const perLine = await run(seed, { perLine: 1, limit: null });
  assert.equal(perLine.tested.length, 16);
  assert.equal(new Set(perLine.tested).size, 16);
  assert.equal(perLine.notSampled, whole.all - 16);
  assert.deepEqual(perLine.statuses, ['Killed']);

  // One for each line and 5 in all: 5 lines get a mutant, from both files' lines by the seed.
  const five = await run(seed, { perLine: 1, limit: 5 });
  assert.equal(five.tested.length, 5);
  assert.equal(new Set(five.tested).size, 5);
  assert.equal(five.notSampled, whole.all - 5);
  // The same seed picks the same lines, and another seed picks other lines.
  assert.deepEqual((await run(seed, { perLine: 1, limit: 5 })).tested, five.tested);
  assert.notDeepEqual((await run('a'.repeat(40), { perLine: 1, limit: 5 })).tested, five.tested);
});

// Mutants as the reporter gives them, for runs that do not start Stryker.
const mutants = (status, count) => Array.from({ length: count }, (_, i) => ({ file: 'src/a.js', line: i + 1, column: 1, mutator: 'BooleanLiteral', original: 'true', replacement: 'false', status }));
const ran = (list, complete) => ({ mutants: list, complete, budgetSeconds: 60, mutated: [], testFiles: [], testSelection: 'reach', output: '.exhibit/mutation/output.log' });

test('after a partial run the lower bound of the interval decides, and after a complete run the catch rate does', () => {
  // 10 of 10 killed: the interval is 0.69 to 1.
  assert.equal(judge(ran(mutants('Killed', 10), true), 0.7).status, 'met');
  const small = judge(ran(mutants('Killed', 10), false), 0.7);
  assert.equal(small.status, 'missing');
  assert.equal(small.details.catch_rate, 1);
  assert.deepEqual(small.details.interval_95, [0.6915, 1]);
  assert.match(small.how_to_fix, /too small to tell/);
  // 30 of 30 killed: the lower bound is 0.88, so a sample of 30 shows a min of 0.7.
  assert.equal(judge(ran(mutants('Killed', 30), false), 0.7).status, 'met');
  // 2 of 10 killed: even the upper bound, 0.56, is below 0.7.
  assert.equal(judge(ran([...mutants('Killed', 2), ...mutants('Survived', 8)], false), 0.7).status, 'failed');
  // A complete run that misses min fails.
  assert.equal(judge(ran([...mutants('Killed', 6), ...mutants('Survived', 4)], true), 0.7).status, 'failed');
});

test('a sample is named in the details and in the gap, and a run of every mutant has no such field', () => {
  const sample = { per_line: 1, limit: 30, not_tested: 12 };
  const marks = [{ file: 'src/z.js', line_text: 'x', mutator: 'BooleanLiteral', original: 'true', replacement: 'false', reason: 'r' }];
  const sampled = judge({ ...ran([...mutants('Killed', 6), ...mutants('Survived', 4)], true), sample, lineTexts: new Map() }, 0.7, marks);
  assert.equal(sampled.status, 'failed');
  assert.deepEqual(sampled.details.sample, sample);
  assert.match(sampled.how_to_fix, /Exhibit tested a sample of the JavaScript and TypeScript mutants, at most 1 for each changed line and at most 30 in all, so 12 mutants were not tested\./);
  // A mark can match a mutant that was not tested, so the run cannot say that it matched none.
  assert.equal('unmatched_marks' in sampled.details, false);
  // The rate of the sample decides, as after a complete run.
  assert.equal(judge({ ...ran(mutants('Killed', 5), true), sample }, 0.7).status, 'met');

  const whole = judge({ ...ran([...mutants('Killed', 6), ...mutants('Survived', 4)], true), lineTexts: new Map() }, 0.7, marks);
  assert.equal('sample' in whole.details, false);
  assert.doesNotMatch(whole.how_to_fix, /sample of the JavaScript/);
  assert.equal('unmatched_marks' in whole.details, true);
  // A sample that left nothing out says nothing in the gap.
  const all = judge({ ...ran([...mutants('Killed', 6), ...mutants('Survived', 4)], true), sample: { per_line: 1, limit: null, not_tested: 0 } }, 0.7);
  assert.doesNotMatch(all.how_to_fix, /sample of the JavaScript/);
});

test('timeouts count as killed, mutants with no coverage as survived and listed apart, and mutants that do not compile do not count', () => {
  const result = judge(ran([...mutants('Killed', 2), ...mutants('Timeout', 1), ...mutants('Survived', 1), ...mutants('NoCoverage', 1), ...mutants('CompileError', 3)], true), 0.5);
  assert.equal(result.status, 'met');
  assert.equal(result.details.n, 5);
  assert.equal(result.details.catch_rate, 0.6);
  assert.equal(result.details.not_valid, 3);
  assert.equal(result.details.survivors.length, 1);
  assert.equal(result.details.no_coverage_mutants.length, 1);
  assert.equal(result.details.timeout_mutants.length, 1);
});

// One mutant on the line "if (a > 0) return a;", and the mark that says it is equivalent.
const onLine = (status, line, lineText = 'if (a > 0) return a;') => ({ file: 'src/a.js', line, column: 5, line_text: lineText, mutator: 'EqualityOperator', original: 'a > 0', replacement: 'a >= 0', status });
const MARK = { file: 'src/a.js', line_text: 'if (a > 0) return a;', mutator: 'EqualityOperator', original: 'a > 0', replacement: 'a >= 0', reason: 'a is never 0 here.' };

test('a marked mutant that survived, or that no test reached, does not count, and is listed apart with the reason', () => {
  const list = [...mutants('Killed', 3), onLine('Survived', 7), onLine('NoCoverage', 12), ...mutants('Survived', 1)];
  const unmarked = judge(ran(list, true), 0.7);
  assert.equal(unmarked.status, 'failed');
  assert.equal(unmarked.details.n, 6);

  const result = judge(ran(list, true), 0.7, [MARK]);
  assert.equal(result.status, 'met');
  assert.equal(result.details.n, 4);
  assert.equal(result.details.survived, 1);
  assert.equal(result.details.no_coverage, 0);
  assert.equal(result.details.equivalent, 2);
  assert.equal(result.details.catch_rate, 0.75);
  assert.deepEqual(result.details.survivors.map((mutant) => mutant.line), [1]);
  assert.deepEqual(result.details.no_coverage_mutants, []);
  // The key has no line number, so the mark holds on line 7 and on line 12.
  assert.deepEqual(result.details.equivalent_mutants, [
    { file: 'src/a.js', line: 7, column: 5, line_text: 'if (a > 0) return a;', mutator: 'EqualityOperator', original: 'a > 0', replacement: 'a >= 0', status: 'Survived', reason: 'a is never 0 here.' },
    { file: 'src/a.js', line: 12, column: 5, line_text: 'if (a > 0) return a;', mutator: 'EqualityOperator', original: 'a > 0', replacement: 'a >= 0', status: 'NoCoverage', reason: 'a is never 0 here.' }
  ]);
});

test('a mark holds only for the same file, line text, mutator, code and replacement, and never for a killed mutant', () => {
  const others = [
    { ...onLine('Survived', 1), file: 'src/b.js' },
    onLine('Survived', 2, 'if (a > 0) return b;'),
    { ...onLine('Survived', 3), mutator: 'ConditionalExpression' },
    { ...onLine('Survived', 4), original: 'a' },
    { ...onLine('Survived', 5), replacement: 'a < 0' }
  ];
  const result = judge(ran([...others, onLine('Killed', 6), onLine('Timeout', 7)], true), 0.5, [MARK]);
  assert.equal(result.details.equivalent, 0);
  assert.deepEqual(result.details.equivalent_mutants, []);
  assert.equal(result.details.survived, 5);
  assert.equal(result.details.killed, 1);
  assert.equal(result.details.timeout, 1);
  assert.equal(result.details.n, 7);
});

test('when every mutant that would count is marked, the requirement is met and says why', () => {
  const result = judge(ran([onLine('Survived', 7)], true), 0.9, [MARK]);
  assert.equal(result.status, 'met');
  assert.equal(result.details.n, 0);
  assert.match(result.details.reason, /each one that survived is marked as equivalent/);
});

test('summary.md lists the marked mutants apart, with the reason', () => {
  const result = judge(ran([...mutants('Killed', 3), onLine('Survived', 7)], true), 0.7, [MARK]);
  const words = describeMutation(result.details);
  assert.match(words, /1 mutant marked as equivalent in the policy does not count\./);
  assert.match(words, / {2}- Marked as equivalent, so they do not count:\n {4}- src\/a\.js:7 EqualityOperator: `a > 0` became `a >= 0`\. Why: a is never 0 here\./);
  assert.doesNotMatch(describeMutation(judge(ran(mutants('Killed', 3), true), 0.7).details), /equivalent/);
});

// A complete run that mutated lines of src/a.js. "return 0;" is only on a line that the change did
// not touch, and "}" is on a changed line and on a line that the change did not touch.
const ranOnA = (list, complete) => ({
  ...ran(list, complete),
  mutated: [{ path: 'src/a.js', lines: [[7, 12]] }],
  lineTexts: new Map([['src/a.js', { changed: new Set(['if (a > 0) return a;', 'if (a) return a;', '}']), unchanged: new Set(['return 0;', '}']) }]])
});
const STALE = { ...MARK, line_text: 'if (a > 1) return a;', reason: 'The line changed since.' };

test('after a complete run, details list the marks for a mutated file that matched no mutant', () => {
  const marks = [
    MARK,
    STALE,
    // Another file: the run did not mutate it, so it cannot tell.
    { ...STALE, file: 'src/z.js' },
    // A line the change did not touch: no mutant was made there, so it cannot tell.
    { ...STALE, line_text: 'return 0;' },
    // A typo in the mutator, on a changed line.
    { ...MARK, mutator: 'EqualityOperatr' },
    // It matches a killed mutant, so it matches a mutant.
    { ...MARK, line_text: 'if (a) return a;' },
    // A line that is also on a changed line, where the run made mutants.
    { ...MARK, line_text: '}' }
  ];
  const result = judge(ranOnA([onLine('Survived', 7), onLine('Killed', 9, 'if (a) return a;')], true), 0.7, marks);
  assert.deepEqual(result.details.unmatched_marks, [STALE, { ...MARK, mutator: 'EqualityOperatr' }, { ...MARK, line_text: '}' }]);
  assert.equal(result.details.equivalent, 1);
  assert.deepEqual(judge(ranOnA([onLine('Survived', 7)], true), 0.7, [MARK]).details.unmatched_marks, []);
});

test('a partial run or a run that stopped does not list marks that matched no mutant', () => {
  assert.equal(judge(ranOnA([onLine('Survived', 7)], false), 0.7, [MARK, STALE]).details.unmatched_marks, undefined);
  assert.equal(judge({ fixed: { status: 'met', details: { reason: 'nothing' } } }, 0.7, [STALE]).details.unmatched_marks, undefined);
});

test('summary.md lists the marks that matched no mutant, so a person can fix or remove them', () => {
  const words = describeMutation(judge(ranOnA([...mutants('Killed', 3), onLine('Survived', 7)], true), 0.7, [MARK, STALE]).details);
  assert.match(words, / {2}- Marks in the policy that matched no mutant on the changed lines, so fix or remove them:\n {4}- src\/a\.js `if \(a > 1\) return a;` EqualityOperator: `a > 0` to `a >= 0`\. Why: The line changed since\./);
  assert.doesNotMatch(describeMutation(judge(ranOnA([onLine('Survived', 7)], true), 0.7, [MARK]).details), /matched no mutant/);
});

// A repo for the collector with a stand-in for Stryker. Gives the context buildExhibit makes.
function collectorRepo(t, headFiles, settings = { mutation_test_files: ['test/*.test.js'] }, startFiles = {}) {
  const fixture = buildRepo(t, { heads: { change: headFiles }, startFiles });
  const sha = (ref) => execFileSync('git', ['rev-parse', ref], { cwd: fixture.repo, encoding: 'utf8', env: gitEnv(fixture.home) }).trim();
  return { cwd: fixture.repo, base: sha('start'), head: sha('change'), settings, env: gitEnv(fixture.home) };
}

test('a partial run that the budget stopped is judged on its sample', async (t) => {
  const context = collectorRepo(t, { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST });
  let asked;
  const runStryker = async (options) => {
    asked = options;
    return { mutants: Array.from({ length: 30 }, () => ({ fileName: join(options.root, 'src/inside.js'), location: { start: { line: 2, column: 10 }, end: { line: 2, column: 22 } }, mutatorName: 'EqualityOperator', replacement: 'path !== root', status: 'Killed' })), complete: false, timedOut: true };
  };
  const result = await mutationCollector({ runStryker })({ params: { min: 0.8 } }, context);
  assert.deepEqual(asked.mutate, ['src/inside.js:2-2']);
  assert.deepEqual(asked.testFiles, ['test/inside.test.js']);
  // The policy sets no budget, so it is the default.
  assert.equal(asked.budgetSeconds, 600);
  // The head SHA fixes the random order of the mutants.
  assert.equal(asked.seed, context.head);
  // The head SHA fixes the order of the mutants.
  assert.equal(asked.seed, context.head);
  assert.equal(result.status, 'met');
  assert.equal(result.details.complete, false);
  assert.equal(result.details.n, 30);
});

test('a Stryker run that crashes, or exits before it is done, gives error through exhibit check', async (t) => {
  const context = collectorRepo(t, { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST });
  const crash = mutationCollector({ runStryker: async () => { throw new Error('Stryker crashed'); } });
  const stopped = mutationCollector({ runStryker: async () => ({ mutants: mutants('Killed', 3).map(() => ({})), complete: false, timedOut: false, code: 1, signal: null }) });
  for (const collector of [crash, stopped]) {
    const exhibit = await buildExhibit({
      policy: { settings: { ...context.settings, fix_signals: [] }, kinds: {}, default: { risk: 'medium', needs: [{ mutation: { min: 0 } }] } },
      policyFile: { path: 'evidence.yml', sha256: null },
      files: ['src/inside.js'],
      pr: { title: '', labels: [], branch: '' },
      signalsFrom: 'branch',
      repo: null,
      prNumber: null,
      base: context.base,
      head: context.head,
      cwd: context.cwd,
      env: context.env
    }, { collectors: { mutation: collector } });
    assert.equal(exhibit.verdict, 'error');
    assert.equal(exhibit.requirements[0].status, 'error');
    assert.deepEqual(checkExhibit(exhibit), []);
    assert.match(renderSummary(exhibit), /Exhibit failed/);
  }
});

test('Exhibit runs Stryker once more only when its first run failed a test', async (t) => {
  const context = collectorRepo(t, { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST });
  const killed = (options) => Array.from({ length: 3 }, () => ({ fileName: join(options.root, 'src/inside.js'), location: { start: { line: 2, column: 10 }, end: { line: 2, column: 22 } }, mutatorName: 'EqualityOperator', replacement: 'path !== root', status: 'Killed' }));
  const failure = { test: 'test/inside.test.js', message: 'a path in the root is inside' };
  const stand = (outcomes) => {
    const logs = [];
    const runStryker = async (options) => {
      logs.push(options.logFile.slice(context.cwd.length + 1));
      const outcome = outcomes[logs.length - 1];
      return { ...outcome, mutants: outcome.mutants ?? (outcome.complete ? killed(options) : []) };
    };
    return { logs, runStryker };
  };
  const failedFirstRun = { complete: false, timedOut: false, code: 1, signal: null, failedInFirstRun: [failure] };
  const done = { complete: true, timedOut: false, code: 0, signal: null, failedInFirstRun: [] };

  // The first run fails a test and the second passes: the test is flaky, and the second run counts.
  const flaky = stand([failedFirstRun, done]);
  const met = await mutationCollector({ runStryker: flaky.runStryker })({ params: { min: 0.8 } }, context);
  assert.deepEqual(flaky.logs, ['.exhibit/mutation/output.log', '.exhibit/mutation/output-again.log']);
  assert.equal(met.status, 'met');
  assert.deepEqual(met.flaky_tests, ['test/inside.test.js']);
  assert.deepEqual(met.details.failed_in_first_run, [failure]);

  // Both runs fail a test: unknown, not error (ticket 495), and the gap names the test.
  const broken = stand([failedFirstRun, failedFirstRun]);
  const error = await mutationCollector({ runStryker: broken.runStryker })({ params: { min: 0.8 } }, context);
  assert.equal(broken.logs.length, 2);
  assert.equal(error.status, 'unknown');
  assert.match(error.how_to_fix, /test\/inside\.test\.js \(a path in the root is inside\)/);
  assert.equal(error.flaky_tests, undefined);

  // The second run is complete but made no mutant: its coverage run passed, so the test is flaky.
  const noMutants = stand([failedFirstRun, { ...done, mutants: [] }]);
  const empty = await mutationCollector({ runStryker: noMutants.runStryker })({ params: { min: 0.8 } }, context);
  assert.equal(noMutants.logs.length, 2);
  assert.equal(empty.status, 'met');
  assert.equal(empty.details.n, 0);
  assert.deepEqual(empty.flaky_tests, ['test/inside.test.js']);

  // The first run fails a test, and the second stops for another reason, such as a crash.
  const crashedAgain = stand([failedFirstRun, { complete: false, timedOut: false, code: 1, signal: null, failedInFirstRun: [] }]);
  const other = await mutationCollector({ runStryker: crashedAgain.runStryker })({ params: { min: 0.8 } }, context);
  assert.equal(crashedAgain.logs.length, 2);
  assert.equal(other.status, 'error');
  assert.match(other.how_to_fix, /test\/inside\.test\.js \(a path in the root is inside\)/);
  assert.match(other.how_to_fix, /exited with code 1 again, for another reason/);
  assert.equal(other.flaky_tests, undefined);

  // The budget stops the second run in its coverage run: no mutant is tested, so the test never
  // passed, and it is not flaky.
  const stoppedInCoverage = stand([failedFirstRun, { complete: false, timedOut: true, code: null, signal: 'SIGKILL', failedInFirstRun: [] }]);
  const sampleless = await mutationCollector({ runStryker: stoppedInCoverage.runStryker })({ params: { min: 0.8 } }, context);
  assert.equal(sampleless.status, 'missing');
  assert.equal(sampleless.flaky_tests, undefined);
  assert.deepEqual(sampleless.details.failed_in_first_run, [failure]);
  assert.doesNotMatch(describeMutation(sampleless.details), /flaky/);
  assert.match(describeMutation(sampleless.details), /these counts come from the second run\.$/m);

  // Stryker stops for another reason, such as a broken setup: no second run.
  const crashed = stand([{ complete: false, timedOut: false, code: 1, signal: null, failedInFirstRun: [] }]);
  const once = await mutationCollector({ runStryker: crashed.runStryker })({ params: { min: 0.8 } }, context);
  assert.equal(crashed.logs.length, 1);
  assert.equal(once.status, 'error');
  assert.doesNotMatch(once.how_to_fix, /both times/);
});

test('Exhibit runs Stryker once more when its coverage run timed out or gave an error, and names the cause', async (t) => {
  const context = collectorRepo(t, { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST });
  const killed = (options) => Array.from({ length: 3 }, () => ({ fileName: join(options.root, 'src/inside.js'), location: { start: { line: 2, column: 10 }, end: { line: 2, column: 22 } }, mutatorName: 'EqualityOperator', replacement: 'path !== root', status: 'Killed' }));
  const stand = (outcomes) => {
    const logs = [];
    const runStryker = async (options) => {
      logs.push(options.logFile.slice(context.cwd.length + 1));
      const outcome = outcomes[logs.length - 1];
      return { failedInFirstRun: [], coverageRunStop: null, ...outcome, mutants: outcome.complete ? killed(options) : [] };
    };
    return { logs, runStryker };
  };
  const stopped = { complete: false, timedOut: false, code: 1, signal: null };
  const timedOut = { ...stopped, coverageRunStop: { cause: 'timeout' } };
  const errored = { ...stopped, coverageRunStop: { cause: 'error', message: 'Error running file "test/inside.test.js". ENOENT' } };
  const failed = { ...stopped, failedInFirstRun: [{ test: 'test/inside.test.js', message: 'a path in the root is inside' }] };
  const done = { complete: true, timedOut: false, code: 0, signal: null };
  const collect = (runStryker) => mutationCollector({ runStryker })({ params: { min: 0.8 } }, context);

  // The coverage run times out once: the second run counts, and no test is flaky.
  const slowOnce = stand([timedOut, done]);
  const met = await collect(slowOnce.runStryker);
  assert.deepEqual(slowOnce.logs, ['.exhibit/mutation/output.log', '.exhibit/mutation/output-again.log']);
  assert.equal(met.status, 'met');
  assert.deepEqual(met.details.first_run_stop, { cause: 'timeout' });
  assert.equal(met.details.first_output, '.exhibit/mutation/output.log');
  assert.equal(met.details.output, '.exhibit/mutation/output-again.log');
  assert.equal(met.details.failed_in_first_run, undefined);
  assert.equal(met.flaky_tests, undefined);
  assert.match(describeMutation(met.details), /In Exhibit's first run of Stryker, Stryker's coverage run stopped because it timed out\. So Exhibit ran Stryker a second time, and these counts come from the second run\./);

  // The coverage run gives an error once: the same, and summary.md gives the error.
  const errorOnce = stand([errored, done]);
  const metAfterError = await collect(errorOnce.runStryker);
  assert.equal(errorOnce.logs.length, 2);
  assert.equal(metAfterError.status, 'met');
  assert.deepEqual(metAfterError.details.first_run_stop, errored.coverageRunStop);
  assert.match(describeMutation(metAfterError.details), /stopped because a test file gave an error: Error running file "test\/inside\.test\.js"\. ENOENT\. So Exhibit ran Stryker a second time/);

  // An error with no text in Stryker's log still gets words.
  const silentError = stand([{ ...stopped, coverageRunStop: { cause: 'error', message: '' } }, done]);
  const metAfterSilent = await collect(silentError.runStryker);
  assert.match(describeMutation(metAfterSilent.details), /stopped because a test file gave an error, and Stryker's log gives no text for it\. So Exhibit ran Stryker a second time/);

  // The coverage run times out both times: error, and the gap names both causes and both logs.
  const hangs = stand([timedOut, timedOut]);
  const error = await collect(hangs.runStryker);
  assert.equal(hangs.logs.length, 2);
  assert.equal(error.status, 'error');
  assert.deepEqual(error.details.first_run_stop, { cause: 'timeout' });
  assert.match(error.how_to_fix, /Exhibit ran Stryker twice, and both times Stryker stopped in its coverage run, the run that records which lines each test reaches\. In the first run, it timed out\. In the second run, it timed out\./);
  assert.match(error.how_to_fix, /\.exhibit\/mutation\/output\.log and \.exhibit\/mutation\/output-again\.log/);

  // An error, then a failed test: error, and the gap names each cause.
  const mixed = stand([errored, failed]);
  const mixedError = await collect(mixed.runStryker);
  assert.equal(mixedError.status, 'error');
  assert.match(mixedError.how_to_fix, /In the first run, a test file gave an error: Error running file "test\/inside\.test\.js"\. ENOENT\. In the second run, these tests failed: test\/inside\.test\.js \(a path in the root is inside\)\./);

  // A timeout, then a stop for another reason, such as a crash.
  const crashedAgain = stand([timedOut, stopped]);
  const other = await collect(crashedAgain.runStryker);
  assert.equal(other.status, 'error');
  assert.match(other.how_to_fix, /In Exhibit's first run of Stryker, Stryker stopped in its coverage run because it timed out\. Exhibit ran Stryker a second time, and it exited with code 1 again, for another reason\./);

  // The budget stops the first run in its coverage run: Exhibit's own timeout, not Stryker's, so no
  // second run.
  const budget = stand([{ complete: false, timedOut: true, code: null, signal: 'SIGKILL', coverageRunStop: { cause: 'timeout' } }]);
  const missing = await collect(budget.runStryker);
  assert.equal(budget.logs.length, 1);
  assert.equal(missing.status, 'missing');
  assert.equal(missing.details.first_run_stop, undefined);
});

test('coverageRunStop reads a timeout or an error of Stryker\'s coverage run from its log', () => {
  const start = '12:00:01 (123) INFO DryRunExecutor Starting initial test run (tap test runner with "perTest" coverage analysis). This may take a while.';
  const timeoutLog = [start, '12:05:01 (123) ERROR DryRunExecutor Initial test run timed out!', '12:05:01 (123) ERROR Stryker Unexpected error occurred while running Stryker Error: Something went wrong in the initial test run'].join('\n');
  assert.deepEqual(coverageRunStop(timeoutLog), { cause: 'timeout' });
  const errorLog = [
    start,
    '12:00:09 (123) ERROR DryRunExecutor One or more tests resulted in an error:',
    '\tError running file "test/dies.test.js". ENOENT: no such file or directory, open \'/tmp/stryker-output-4242.json\'',
    '12:00:09 (123) ERROR Stryker Unexpected error occurred while running Stryker Error: Something went wrong in the initial test run'
  ].join('\n');
  assert.deepEqual(coverageRunStop(errorLog), { cause: 'error', message: 'Error running file "test/dies.test.js". ENOENT: no such file or directory, open \'/tmp/stryker-output-4242.json\'' });
  // An error over two lines keeps both.
  const longError = [start, '12:00:09 (123) ERROR DryRunExecutor One or more tests resulted in an error:', '\tError running file "test/a.test.js". first line', 'second line', '12:00:09 (123) ERROR Stryker Unexpected error'].join('\n');
  assert.deepEqual(coverageRunStop(longError), { cause: 'error', message: 'Error running file "test/a.test.js". first line second line' });
  // A failed test is failedInFirstRun's to read, and any other log gives null.
  assert.equal(coverageRunStop('12:00:09 (123) ERROR DryRunExecutor One or more tests failed in the initial test run:\n\ttest/a.test.js\n\t\ta fails\n'), null);
  assert.equal(coverageRunStop('12:00:09 (123) ERROR Stryker Could not load the test runner.\n'), null);
});

test('failedInFirstRun reads the failed test files from Stryker\'s log', () => {
  const log = [
    '12:00:01 (123) INFO DryRunExecutor Starting initial test run (tap test runner with "perTest" coverage analysis). This may take a while.',
    '12:00:09 (123) ERROR DryRunExecutor One or more tests failed in the initial test run:',
    '\ttest/review-desk.test.js',
    '\t\treviews wait: no session may be stopped, reviews wait: other',
    '\ttest/b.test.js',
    '\t\tb fails',
    '12:00:09 (123) ERROR Stryker There were failed tests in the initial test run.'
  ].join('\n');
  assert.deepEqual(failedInFirstRun(log), [
    { test: 'test/review-desk.test.js', message: 'reviews wait: no session may be stopped, reviews wait: other' },
    { test: 'test/b.test.js', message: 'b fails' }
  ]);
  assert.deepEqual(failedInFirstRun('12:00:09 (123) ERROR Stryker Could not load the test runner.\n'), []);
});

test('the collector does not run Stryker when nothing can be mutated, or the policy cannot say how', async (t) => {
  const never = mutationCollector({ runStryker: async () => assert.fail('Stryker should not run') });
  const docs = collectorRepo(t, { 'README.md': 'more\n', 'test/inside.test.js': WEAK_TEST });
  const met = await never({ params: { min: 0.9 } }, docs);
  assert.equal(met.status, 'met');
  assert.match(met.details.reason, /nothing to mutate/);

  const go = collectorRepo(t, { 'tool/run.go': 'package main\n', 'src/inside.js': NEW_CODE });
  const skipped = await never({ params: { min: 0.9 } }, go);
  assert.equal(skipped.status, 'skipped');
  assert.deepEqual(skipped.details.no_adapter, ['tool/run.go']);

  const noGlobs = collectorRepo(t, { 'src/inside.js': NEW_CODE }, {});
  const missing = await never({ params: { min: 0.9 } }, noGlobs);
  assert.equal(missing.status, 'missing');
  assert.match(missing.how_to_fix, /mutation_test_files/);
});

test('Stryker gets only the matched test files that it can run, so a Python file in mutation_test_files does not reach it', async (t) => {
  // No test imports src/twice.js, so Stryker gets every matched test file. py/conftest.py matches
  // the globs, as the mutmut adapter's left-out gap advises, but node cannot run it.
  const context = collectorRepo(t, { 'src/twice.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST, 'py/conftest.py': 'import os\n' }, { mutation_test_files: ['test/*.test.js', 'py/conftest.py'] });
  let asked;
  const runStryker = async (options) => {
    asked = options;
    return { mutants: [], complete: true, timedOut: false, code: 0 };
  };
  const result = await mutationCollector({ runStryker })({ params: { min: 0.5 } }, context);
  assert.deepEqual(asked.testFiles, ['test/inside.test.js']);
  assert.deepEqual(result.details.test_files, ['test/inside.test.js']);
});

test('when the globs match only Python files, the gap says that Stryker needs JavaScript or TypeScript test files', async (t) => {
  const context = collectorRepo(t, { 'src/twice.js': NEW_CODE, 'py/tests/test_a.py': 'def test_a():\n    pass\n' }, { mutation_test_files: ['py/tests/*.py'] });
  const result = await mutationCollector({ runStryker: async () => assert.fail('Stryker should not run') })({ params: { min: 0.5 } }, context);
  assert.equal(result.status, 'missing');
  assert.match(result.details.reason, /No JavaScript or TypeScript file in the head matches settings\.mutation_test_files/);
  assert.match(result.how_to_fix, /Stryker needs JavaScript or TypeScript test files/);
});

test('a failing mutation_setup gives error and its log', async (t) => {
  const context = collectorRepo(t, { 'src/inside.js': NEW_CODE }, { mutation_test_files: ['test/*.test.js'], mutation_setup: 'echo no network; exit 3' });
  const result = await mutationCollector({ runStryker: async () => assert.fail('Stryker should not run') })({ params: { min: 0.5 } }, context);
  assert.equal(result.status, 'error');
  assert.match(result.how_to_fix, /exited with code 3/);
  assert.equal(readFileSync(join(context.cwd, '.exhibit/mutation/setup.log'), 'utf8'), 'no network\n');
});

test('changedLines gives the added and changed lines of the head, and leaves out deleted files and pure deletions', async (t) => {
  const context = collectorRepo(t, {
    'src/inside.js': '// a note\n' + NEW_CODE.replace('}\n', ''),
    'src/new.js': 'export const a = 1;\nexport const b = 2;\n',
    // An added line that starts with "++ " prints as "+++ i;", which looks like a file header.
    // The hunk after it must still count for src/twice.js.
    'src/twice.js': 'let i = 0;\n++ i;\nexport function inside(root, path) {\n  return path.startsWith(root);\n// b\n}\n',
    'README.md': ''
  });
  const lines = await changedLines(context.cwd, context.base, context.head);
  assert.deepEqual(Object.fromEntries(lines), { 'src/inside.js': [[1, 1], [3, 3]], 'src/new.js': [[1, 2]], 'src/twice.js': [[1, 2], [5, 5]] });
});

test('testsThatReach follows relative imports and requires, and file names in strings', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'exhibit-reach-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'src/a.js': 'export const a = 1;\n',
    'src/b.js': "import { a } from './a.js';\n",
    'src/server.js': 'console.log(1);\n',
    'lib/c.cjs': "module.exports = require('../src/b');\n",
    'test/one.test.js': "import '../src/b.js';\n",
    'test/two.test.js': "const c = require('../lib/c.cjs');\n",
    'test/three.test.js': "spawn('node', [join(dir, '../src/server.js')]);\n",
    'test/four.test.js': "import { x } from './helper.js';\n",
    'test/helper.js': 'export const x = 1;\n'
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const tests = ['test/four.test.js', 'test/one.test.js', 'test/three.test.js', 'test/two.test.js'];
  assert.deepEqual(await testsThatReach(root, tests, ['src/a.js']), ['test/one.test.js', 'test/two.test.js']);
  assert.deepEqual(await testsThatReach(root, tests, ['src/server.js']), ['test/three.test.js']);
});

test('a run is complete when the done line is there and Stryker exited 0, or the budget ran out after the done line', () => {
  const mutant = JSON.stringify({ fileName: '/r/a.js', location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }, mutatorName: 'X', replacement: 'y', status: 'Killed' });
  const done = `${mutant}\n{"done":true}\n`;
  assert.equal(readOutcome(done, { code: 0, signal: null, timedOut: false }).complete, true);
  // The budget ran out after the reporter wrote its done line, before Stryker exited.
  const late = readOutcome(done, { code: null, signal: 'SIGKILL', timedOut: true });
  assert.equal(late.complete, true);
  assert.equal(late.mutants.length, 1);
  // Stryker failed after its done line: not complete, so the collector gives error.
  assert.equal(readOutcome(done, { code: 1, signal: null, timedOut: false }).complete, false);
  // The budget cut the last line short: that line is left out, and the run is partial.
  const cut = readOutcome(`${mutant}\n${mutant.slice(0, 20)}`, { code: null, signal: 'SIGKILL', timedOut: true });
  assert.deepEqual([cut.mutants.length, cut.complete, cut.timedOut], [1, false, true]);
  // A broken line without a timeout is a fault.
  assert.throws(() => readOutcome(`${mutant.slice(0, 20)}\n`, { code: 0, signal: null, timedOut: false }), /not JSON/);
});

test('a status that Exhibit does not know throws, so an upgrade cannot count mutants wrong', () => {
  assert.throws(() => judge(ran(mutants('Exploded', 1), true), 0.5), /status "Exploded"/);
});

// Canary 5 of ticket 258, made small: daysLeft counts from the first day of the window, where it
// meant today. Each test asks on a first day, so every mutant dies. The good test also asks on a
// day inside the window.
const DAYS_CODE = `export function daysLeft(today, window) {
  if (today < window.from || today > window.to) return 0;
  const from = window.from, to = window.to;
  return to - from + 1;
}
`;
const daysTest = (cases) => `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysLeft } from '../src/days.js';
test('days left', () => {
${cases.map(([today, from, to, want]) => `  assert.equal(daysLeft(${today}, { from: ${from}, to: ${to} }), ${want});`).join('\n')}
});
`;

test('twin values: a test that asks only where the wrong name and the right value are equal makes a met requirement missing', async (t) => {
  const allKilled = async (options) => ({ mutants: [{ fileName: join(options.root, 'src/days.js'), location: { start: { line: 4, column: 10 }, end: { line: 4, column: 18 } }, mutatorName: 'ArithmeticOperator', replacement: 'to + from', status: 'Killed' }], complete: true, timedOut: false, code: 0 });
  const weak = collectorRepo(t, { 'src/days.js': DAYS_CODE, 'test/days.test.js': daysTest([[10, 10, 25, 16], [40, 40, 54, 15], [5, 10, 25, 0]]) });
  const missing = await mutationCollector({ runStryker: allKilled })({ params: { min: 0.8 } }, weak);
  assert.equal(missing.status, 'missing', JSON.stringify(missing));
  assert.deepEqual(missing.details.twin_values.map(({ file, line, used, twins }) => ({ file, line, used, twins })), [
    { file: 'src/days.js', line: 3, used: 'window.from', twins: ['today'] },
    { file: 'src/days.js', line: 4, used: 'from', twins: ['today'] }
  ]);
  assert.match(missing.how_to_fix, /src\/days\.js:4 `from` was always equal to `today`/);

  const good = collectorRepo(t, { 'src/days.js': DAYS_CODE, 'test/days.test.js': daysTest([[10, 10, 25, 16], [40, 40, 54, 15], [5, 10, 25, 0], [20, 10, 25, 6]]) });
  const met = await mutationCollector({ runStryker: allKilled })({ params: { min: 0.8 } }, good);
  assert.equal(met.status, 'met');
  assert.equal(met.details.twin_values, undefined);
});

// Canary 3 of ticket 258 (docs/field/canaries.md), made small. The change moves `git rev-list` out
// of the try, so a checkout with no commits throws where it gave a message. Every mutant on the
// changed lines is killed, so the catch rate alone would meet the policy.
const HOLD_BASE = `export function unsavedWork(git) {
  try {
    if (git('status')) return 'uncommitted changes';
    const n = Number(git('rev-list'));
    return n ? n + ' not pushed' : null;
  } catch (e) { return 'git could not say'; }
}
`;
const HOLD_HEAD = `export function unsavedWork(git) {
  let status;
  try { status = git('status'); } catch (e) { return 'git status failed'; }
  if (status) return 'uncommitted changes';
  const n = Number(git('rev-list'));
  return n ? n + ' not pushed' : null;
}
`;

test('a change that takes a call out of a try with a catch needs a person, though every mutant is killed', async (t) => {
  const killAll = mutationCollector({
    runStryker: async ({ root }) => ({ mutants: [{ fileName: join(root, 'src/hold.js'), location: { start: { line: 3, column: 9 }, end: { line: 3, column: 22 } }, mutatorName: 'BlockStatement', replacement: '{}', status: 'Killed' }], complete: true, timedOut: false })
  });
  const context = collectorRepo(t, { 'src/hold.js': HOLD_HEAD, 'test/hold.test.js': WEAK_TEST }, undefined, { 'src/hold.js': HOLD_BASE });
  const result = await killAll({ params: { min: 0.8 } }, context);
  assert.equal(result.status, 'missing');
  assert.equal(result.details.catch_rate, 1);
  assert.deepEqual(result.details.lost_error_paths, [{ file: 'src/hold.js', line: 5, function: 'unsavedWork', call: "Number(git('rev-list'))" }]);
  assert.match(result.how_to_fix, /src\/hold\.js:5/);
  assert.match(result.how_to_fix, /throw/);
  const words = describeMutation(result.details);
  assert.match(words, / {2}- Calls that a try with a catch covered on the base, and no try covers on the head:\n {4}- src\/hold\.js:5 in unsavedWork: `Number\(git\('rev-list'\)\)`/);

  // A change that only deletes the try and catch lines has no changed line to mutate, and is still
  // named.
  const flat = 'export function f(g) {\ntry {\nreturn g();\n} catch { return 0; }\n}\n';
  const removed = collectorRepo(t, { 'src/flat.js': 'export function f(g) {\nreturn g();\n}\n' }, undefined, { 'src/flat.js': flat });
  const never = mutationCollector({ runStryker: async () => assert.fail('Stryker should not run') });
  const onlyRemoved = await never({ params: { min: 0.8 } }, removed);
  assert.equal(onlyRemoved.status, 'missing');
  assert.deepEqual(onlyRemoved.details.lost_error_paths, [{ file: 'src/flat.js', line: 2, function: 'f', call: 'g()' }]);
  assert.match(describeMutation(onlyRemoved.details), /nothing to mutate\.\n {2}- Calls that a try/);

  // A test file is never read, and a requirement that already has a gap keeps its status.
  const inTests = collectorRepo(t, { 'test/flat.test.js': 'export function f(g) {\nreturn g();\n}\n' }, undefined, { 'test/flat.test.js': flat });
  assert.equal((await never({ params: { min: 0.8 } }, inTests)).status, 'met');
  const noGlobs = collectorRepo(t, { 'src/flat.js': 'export function f(g) {\n  return g();\n}\n' }, {}, { 'src/flat.js': flat });
  const stillMissing = await never({ params: { min: 0.8 } }, noGlobs);
  assert.equal(stillMissing.status, 'missing');
  assert.match(stillMissing.how_to_fix, /mutation_test_files[\s\S]*src\/flat\.js:2/);
});

// A file name from the change can hold glob characters, as a Next.js route folder does. Stryker
// reads each mutate entry as a glob, so the raw name matched no file: Stryker made no mutant, and
// the requirement was met with no test of the tests.
test('a changed file whose path holds glob characters is mutated like any other', async (t) => {
  const weakTest = WEAK_TEST.replace('../src/inside.js', '../src/[id]/inside.js');
  const fixture = buildRepo(t, {
    startFiles: { 'src/[id]/inside.js': OLD_CODE },
    heads: { weak: { 'src/[id]/inside.js': NEW_CODE, 'test/inside.test.js': weakTest } }
  });
  const weak = exhibitCheck(fixture, 'weak');
  assert.equal(weak.status, 1, weak.stderr + weak.stdout);
  const evidence = JSON.parse(read(fixture.repo, 'evidence.json'));
  const item = evidence.requirements[0];
  assert.equal(item.status, 'failed');
  assert.deepEqual(item.details.mutated, [{ path: 'src/[id]/inside.js', lines: [[2, 2]] }]);
  assert.ok(item.details.n > 0);
  assert.ok(item.details.survivors.some((mutant) => mutant.file === 'src/[id]/inside.js'), JSON.stringify(item.details.survivors));
});

test('strykerPattern leaves a plain path as it is, and makes each glob character match only itself', () => {
  assert.equal(strykerPattern('src/plain-name_1.test.js'), 'src/plain-name_1.test.js');
  assert.equal(strykerPattern('app/[id]/page.tsx'), 'app/[[]id[]]/page.tsx');
  assert.equal(strykerPattern('src/a(1)*?.js'), 'src/a[(]1[)][*][?].js');
  assert.equal(strykerPattern('src/{a,b}.js'), 'src/?a,b?.js');
});

test('filesFound reads how many files Stryker found to mutate from its log', () => {
  assert.equal(filesFound('09:00:00 (1) INFO ProjectReader Found 2 of 14 file(s) to be mutated.\n'), 2);
  assert.equal(filesFound('09:00:00 (1) WARN ProjectReader Warning: No files found for mutation with the given glob expressions. As a result, a dry-run will be performed\n'), 0);
  assert.equal(filesFound('09:00:00 (1) INFO Stryker started\n'), null);
});

// Stryker leaves out files that its ignore rules name. When it finds fewer files than the change
// has, a complete run with no mutant for the missing file must not count as met.
for (const [name, found, status] of [['fewer files than the change has, the requirement is an error', 0, 'error'], ['every file of the change, the run is judged as before', 1, 'met']] as const) {
  test(`when Stryker finds ${name}`, async (t) => {
    const fixture = buildRepo(t, { heads: { fix: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST } } });
    const collect = mutationCollector({
      runStryker: async () => ({ mutants: [], complete: true, timedOut: false, code: 0, signal: null, failedInFirstRun: [], coverageRunStop: null, filesFound: found }),
      runTwins: async () => []
    });
    const result = await collect({ params: { min: 0.8 } }, { cwd: fixture.repo, base: 'start', head: 'fix', settings: { mutation_test_files: ['test/*.test.js'] }, env: gitEnv(fixture.home) });
    assert.equal(result.status, status, JSON.stringify(result));
    if (status === 'error') assert.match(result.how_to_fix, /gave Stryker 1 changed file to mutate \(src\/inside\.js\), and Stryker found 0/);
  });
}

// Code in a language that no adapter covers cannot be checked, so it must never count as "no code".
// A Vue component and a shell script were on neither list, so a change to one was met.
test('a change to code in a language with no adapter is skipped, also for Vue and shell, and a change to docs is still met', async (t) => {
  const never = mutationCollector({ runStryker: async () => assert.fail('Stryker should not run') });
  for (const path of ['web/Cart.vue', 'scripts/deploy.sh', 'db/migrate.SQL']) {
    const skipped = await never({ params: { min: 0.9 } }, collectorRepo(t, { [path]: 'code\n' }));
    assert.equal(skipped.status, 'skipped', path);
    assert.deepEqual(skipped.details.no_adapter, [path]);
  }
  const docs = await never({ params: { min: 0.9 } }, collectorRepo(t, { 'docs/guide.md': 'words\n', 'config/app.yml': 'a: 1\n' }));
  assert.equal(docs.status, 'met');
});

// Code that is not a test can sit under a name that looks like one, such as a folder named spec.
// Exhibit does not mutate it, so the result must name it for a person to check.
test('a code file that counts as a test only by its name is listed as not mutated, and one that the test globs match is not listed', async (t) => {
  const never = mutationCollector({ runStryker: async () => assert.fail('Stryker should not run') });
  const hidden = await never({ params: { min: 0.9 } }, collectorRepo(t, { 'src/spec/pay.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST }));
  assert.equal(hidden.status, 'met');
  assert.deepEqual(hidden.details.left_out_as_tests, ['src/spec/pay.js']);
  assert.match(describeMutation(hidden.details), /Not mutated, because the path names a test and settings\.mutation_test_files does not match it: src\/spec\/pay\.js\. Check that it holds only test code\./);

  const onlyTests = await never({ params: { min: 0.9 } }, collectorRepo(t, { 'test/inside.test.js': WEAK_TEST }));
  assert.equal(onlyTests.status, 'met');
  assert.equal('left_out_as_tests' in onlyTests.details, false);
  assert.doesNotMatch(describeMutation(onlyTests.details), /Not mutated/);
});

// The reporter's file holds each mutant's status. A test file comes from the change, and one that
// knew the file's name could add lines that say "Killed". So the test process does not get the
// name. This test file fails when it can see it, and Stryker stops on a failing test.
test('a test process of a Stryker run cannot see the name of the reporter\'s file', async (t) => {
  const peeking = WEAK_TEST + "test('the reporter file is not named', () => { assert.equal(process.env.EXHIBIT_MUTANTS_FILE, undefined); assert.equal(process.env.EXHIBIT_MUTANT_SEED, undefined); });\n";
  const fixture = buildRepo(t, { heads: { weak: { 'src/inside.js': NEW_CODE, 'test/inside.test.js': peeking } } });
  const weak = exhibitCheck(fixture, 'weak');
  const item = JSON.parse(read(fixture.repo, 'evidence.json')).requirements[0];
  assert.equal(item.status, 'failed', JSON.stringify(item.details));
  assert.ok(item.details.n > 0);
  assert.equal(weak.status, 1, weak.stderr + weak.stdout);
});

// Files for the tests of the nearest test files: a.test.js loads the target, b.test.js loads it
// through a helper, far.test.js names it in a string of a helper's helper, and none.test.js does
// not reach it.
const NEAR_FILES = {
  'src/inside.js': NEW_CODE,
  'src/helper.js': "export * from './inside.js';\n",
  'src/server.js': "import './helper.js';\n",
  'src/other.js': 'export const other = 1;\n',
  'test/a.test.js': "import '../src/inside.js';\n",
  'test/b.test.js': "import '../src/helper.js';\n",
  'test/far.test.js': "import '../src/server.js';\n",
  'test/none.test.js': "import '../src/other.js';\n"
};

test('testsByDistance counts the steps from a test file to a changed file, and leaves out a test that does not reach it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'exhibit-steps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = { ...NEAR_FILES, 'test/named.test.js': "spawn('node', ['src/inside.js']);\n" };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const tests = ['test/a.test.js', 'test/b.test.js', 'test/far.test.js', 'test/named.test.js', 'test/none.test.js'];
  assert.deepEqual(await testsByDistance(root, tests, ['src/inside.js']), [
    { test: 'test/a.test.js', steps: 1 },
    { test: 'test/b.test.js', steps: 2 },
    { test: 'test/far.test.js', steps: 3 },
    // A file name in a string is one step, as an import is.
    { test: 'test/named.test.js', steps: 1 }
  ]);
  // The test that reaches nothing is in neither list.
  assert.deepEqual(await testsThatReach(root, tests, ['src/inside.js']), ['test/a.test.js', 'test/b.test.js', 'test/far.test.js', 'test/named.test.js']);
  assert.deepEqual(await testsByDistance(root, tests, ['src/missing.js']), []);
});

test('nearestTests keeps the test files that the change changed, then the nearest, and leaves out the rest', () => {
  const byDistance = [
    { test: 'test/a.test.js', steps: 1 },
    { test: 'test/b.test.js', steps: 2 },
    { test: 'test/c.test.js', steps: 2 },
    { test: 'test/far.test.js', steps: 5 }
  ];
  // The nearest two. The far test is left out.
  assert.deepEqual(nearestTests(byDistance, [], 2), ['test/a.test.js', 'test/b.test.js']);
  // A test that the change changed comes before a nearer one.
  assert.deepEqual(nearestTests(byDistance, ['test/far.test.js'], 2), ['test/a.test.js', 'test/far.test.js']);
  // Two tests as near as each other: the path decides.
  assert.deepEqual(nearestTests(byDistance, [], 3), ['test/a.test.js', 'test/b.test.js', 'test/c.test.js']);
  // A test named after a changed file comes before a nearer one that is not.
  const withNamed = [...byDistance, { test: 'test/pause-gate.test.js', steps: 4 }];
  assert.deepEqual(nearestTests(withNamed, [], 2, ['src/pause.js']), ['test/a.test.js', 'test/pause-gate.test.js']);
  // With no changed file of that name, it is only a far test.
  assert.deepEqual(nearestTests(withNamed, [], 2, ['src/other.js']), ['test/a.test.js', 'test/b.test.js']);
  // A count over the number of tests keeps them all.
  assert.deepEqual(nearestTests(byDistance, [], 10), ['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/far.test.js']);
});

test('with settings.mutation_nearest_tests, Stryker gets only the nearest test files, and the result says so', async (t) => {
  const killed = (options) => Array.from({ length: 4 }, () => ({ fileName: join(options.root, 'src/inside.js'), location: { start: { line: 2, column: 10 }, end: { line: 2, column: 22 } }, mutatorName: 'EqualityOperator', replacement: 'path !== root', status: 'Killed' }));
  const run = async (settings: object) => {
    // other.js and none.test.js are on the base already, so the change does not touch them.
    const { 'src/other.js': other, 'test/none.test.js': none, ...changed } = NEAR_FILES;
    const context = collectorRepo(t, changed, { mutation_test_files: ['test/*.test.js'], ...settings }, { 'src/other.js': other, 'test/none.test.js': none });
    let asked;
    const runStryker: any = async (options) => {
      asked = options;
      return { mutants: killed(options), complete: true, timedOut: false, code: 0, signal: null };
    };
    const result = await mutationCollector({ runStryker })({ params: { min: 0.8 } }, context);
    return { asked, result };
  };

  // Without the setting, Stryker gets every test file that reaches the changed file.
  const all = await run({});
  assert.deepEqual(all.asked.testFiles, ['test/a.test.js', 'test/b.test.js', 'test/far.test.js']);
  assert.equal(all.result.details.nearest_tests, undefined);
  assert.doesNotMatch(describeMutation(all.result.details), /nearest/);

  // With 2, the test with the most steps is left out.
  const two = await run({ mutation_nearest_tests: 2 });
  assert.deepEqual(two.asked.testFiles, ['test/a.test.js', 'test/b.test.js']);
  assert.equal(two.result.status, 'met');
  assert.equal(two.result.details.nearest_tests, 2);
  assert.equal(two.result.details.test_files_reaching, 3);
  assert.match(describeMutation(two.result.details), /Stryker got the 2 nearest of the 3 test files that reach the changed files \(settings\.mutation_nearest_tests\), so a mutant that only a test further away would kill counts as survived\./);

  // With a number that leaves nothing out, the result does not speak of it.
  const ten = await run({ mutation_nearest_tests: 10 });
  assert.deepEqual(ten.asked.testFiles, ['test/a.test.js', 'test/b.test.js', 'test/far.test.js']);
  assert.equal(ten.result.details.nearest_tests, undefined);
});

test('a coverage run that timed out twice with many test files names settings.mutation_nearest_tests', async (t) => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`test/t${String(i).padStart(2, '0')}.test.js`, "import '../src/inside.js';\n"]));
  const timedOut = { mutants: [], complete: false, timedOut: false, code: 1, signal: null, failedInFirstRun: [], coverageRunStop: { cause: 'timeout' } };
  const runStryker: any = async () => timedOut;
  const collect = (files, settings: object = {}) => mutationCollector({ runStryker })({ params: { min: 0.8 } }, collectorRepo(t, files, { mutation_test_files: ['test/*.test.js'], ...settings }));

  // 60 test files: the gap names their number and the setting.
  const big = await collect({ 'src/inside.js': NEW_CODE, ...many });
  assert.equal(big.status, 'error');
  assert.match(big.how_to_fix, /Here the coverage run got 60 test files, and it must run each of them once in 5 minutes, so their number can be the cause\. Set settings\.mutation_nearest_tests in evidence\.yml, for example to 20, so that Stryker gets only the test files nearest to the changed files\. Or raise settings\.mutation_budget_seconds: the coverage run may take half of it\./);

  // With the setting already there, the gap says to lower it.
  const set = await collect({ 'src/inside.js': NEW_CODE, ...many }, { mutation_nearest_tests: 55 });
  assert.match(set.how_to_fix, /got 55 test files.*Lower settings\.mutation_nearest_tests, which is 55, so that/);

  // One test file: the number is not the cause, so the gap does not name the setting.
  const small = await collect({ 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST });
  assert.equal(small.status, 'error');
  assert.doesNotMatch(small.how_to_fix, /mutation_nearest_tests/);
});

test('the coverage run may take half the budget, and at least 5 minutes', async (t) => {
  assert.equal(coverageRunMinutes(600), 5);
  assert.equal(coverageRunMinutes(60), 5);
  assert.equal(coverageRunMinutes(1800), 15);
  // The collector gives Stryker that limit.
  const asked = [];
  const runStryker: any = async (options) => {
    asked.push(options.dryRunTimeoutMinutes);
    return { mutants: [], complete: true, timedOut: false, code: 0, signal: null };
  };
  const files = { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST };
  const slow: any = { mutation_test_files: ['test/*.test.js'], mutation_budget_seconds: 1800 };
  await mutationCollector({ runStryker })({ params: { min: 0.8 } }, collectorRepo(t, files));
  await mutationCollector({ runStryker })({ params: { min: 0.8 } }, collectorRepo(t, files, slow));
  assert.deepEqual(asked, [5, 15]);
});

test('planEveryTest gives a mutant every test file, the covering ones first, and leaves a plan with no list alone', () => {
  const tests = [{ id: 'test/a.test.js', timeSpentMs: 100 }, { id: 'test/b.test.js', timeSpentMs: 200 }, { id: 'test/c.test.js', timeSpentMs: 400 }];
  const plan = (testFilter) => ({ plan: 'Run', netTime: 200, runOptions: { testFilter, timeout: 1000, reloadEnvironment: false } });

  // Covered by b only: b stays first, then a and c in Stryker's order, and the time limit grows
  // by 2.5 times the 500 ms of the two added files.
  const covered: any = plan(['test/b.test.js']);
  assert.equal(planEveryTest(covered, tests, 2.5), true);
  assert.deepEqual(covered.runOptions.testFilter, ['test/b.test.js', 'test/a.test.js', 'test/c.test.js']);
  assert.equal(covered.runOptions.timeout, 1000 + 2.5 * 500);
  assert.equal(covered.runOptions.reloadEnvironment, true);
  assert.equal(covered.netTime, 700);

  // Covered by no test file: Stryker would report it as not covered. It gets all three.
  const unseen: any = plan([]);
  assert.equal(planEveryTest(unseen, tests, 2.5), true);
  assert.deepEqual(unseen.runOptions.testFilter, ['test/a.test.js', 'test/b.test.js', 'test/c.test.js']);

  // Refused: a plan with no list already runs every test file, and so does one that has them all.
  const whole: any = plan(undefined);
  assert.equal(planEveryTest(whole, tests, 2.5), false);
  assert.equal(whole.runOptions.testFilter, undefined);
  assert.equal(whole.runOptions.timeout, 1000);
  const full: any = plan(['test/c.test.js', 'test/a.test.js', 'test/b.test.js']);
  assert.equal(planEveryTest(full, tests, 2.5), false);
  assert.deepEqual(full.runOptions.testFilter, ['test/c.test.js', 'test/a.test.js', 'test/b.test.js']);
  assert.equal(full.runOptions.reloadEnvironment, false);
  // A plan with an early result has no run options.
  assert.equal(planEveryTest({ plan: 'EarlyResult' }, tests, 2.5), false);
});

// Code that only a second process runs: the test starts src/cli.js and reads what it prints.
const CHILD_FILES = {
  'src/sum.js': 'export function sum(a, b) {\n  return a + b;\n}\n',
  'src/cli.js': "import { sum } from './sum.js';\nconsole.log(sum(Number(process.argv[2]), Number(process.argv[3])));\n",
  'test/cli.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
test('the command adds', () => {
  const out = execFileSync(process.execPath, [join(import.meta.dirname, '../src/cli.js'), '2', '3'], { encoding: 'utf8', env: process.env });
  assert.equal(out.trim(), '5');
});
`,
  // A test file that runs nothing of src/sum.js, so it kills no mutant.
  'test/other.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('one is one', () => assert.equal(1, 1));\n"
};

test('with everyTest, a mutant whose code runs only in a process that the test starts is tested and killed', async (t) => {
  const fixture = buildRepo(t, { heads: { child: CHILD_FILES } });
  execFileSync('git', ['checkout', '-q', 'child'], { cwd: fixture.repo, env: gitEnv(fixture.home) });
  const run = async (everyTest) => {
    const runs = mkdtempSync(join(fixture.home, 'runs-'));
    const outcome = await runStrykerProcess({ root: fixture.repo, mutate: ['src/sum.js:2-2'], testFiles: ['test/other.test.js', 'test/cli.test.js'], budgetSeconds: 120, seed: 'f'.repeat(40), logFile: join(runs, 'output.log'), env: gitEnv(fixture.home), dryRunTimeoutMinutes: undefined, everyTest });
    assert.equal(outcome.complete, true, JSON.stringify(outcome));
    assert.ok(outcome.mutants.length > 0);
    return [...new Set(outcome.mutants.map((mutant) => mutant.status))];
  };
  // Refused: without it, Stryker sees no test file that runs the line, and tests no mutant.
  assert.deepEqual(await run(false), ['NoCoverage']);
  // Allowed: with it, each mutant runs both test files, and the one that starts the command fails.
  assert.deepEqual(await run(true), ['Killed']);
});

test('settings.mutation_every_test reaches Stryker and the result, and the gap names it when a mutant was not covered', async (t) => {
  const at = (options, status) => ({ fileName: join(options.root, 'src/inside.js'), location: { start: { line: 2, column: 10 }, end: { line: 2, column: 22 } }, mutatorName: 'EqualityOperator', replacement: 'path !== root', status });
  const run = async (settings: object, statuses) => {
    let asked;
    const runStryker: any = async (options) => {
      asked = options;
      return { mutants: statuses.map((status) => at(options, status)), complete: true, timedOut: false, code: 0, signal: null };
    };
    const context = collectorRepo(t, { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST }, { mutation_test_files: ['test/*.test.js'], ...settings });
    return { result: await mutationCollector({ runStryker })({ params: { min: 0.8 } }, context), asked };
  };

  // Off: Stryker is not asked for it, the result does not speak of it, and the gap names the
  // setting, because 2 mutants were not covered.
  const off = await run({}, ['Killed', 'NoCoverage', 'NoCoverage']);
  assert.equal(off.asked.everyTest, undefined);
  assert.equal(off.result.status, 'failed');
  assert.equal(off.result.details.every_test, undefined);
  assert.match(off.result.how_to_fix, / 2 of them were not tested, because no test file ran their code in its own process\. When the tests reach the code through a process that they start, such as a server, set settings\.mutation_every_test to true in evidence\.yml, and each mutant then runs every test file\.$/);
  assert.doesNotMatch(describeMutation(off.result.details), /mutation_every_test/);

  // Off, and every survivor was covered: the gap does not name the setting.
  const covered = await run({}, ['Killed', 'Survived', 'Survived']);
  assert.equal(covered.result.status, 'failed');
  assert.doesNotMatch(covered.result.how_to_fix, /mutation_every_test/);

  // On: Stryker is asked for it, and the result and the summary say so.
  const on = await run({ mutation_every_test: true }, ['Killed', 'Survived', 'Survived']);
  assert.equal(on.asked.everyTest, true);
  assert.equal(on.result.details.every_test, true);
  assert.doesNotMatch(on.result.how_to_fix, /mutation_every_test/);
  assert.match(describeMutation(on.result.details), /Each mutant ran every one of the 1 test files that Stryker got, the ones that ran its code first, until one failed \(settings\.mutation_every_test\)\./);
});

// Code whose line 2 has a text and an operator, and a test that checks neither the words of the
// text nor the sign, so Stryker has mutants of more than one kind there.
const TEXT_FILES = {
  'src/note.js': "export function note(count) {\n  return count + 1 > 2 ? 'many' : 'few';\n}\n",
  'test/note.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { note } from '../src/note.js';\ntest('a note is a text', () => { assert.equal(typeof note(5), 'string'); assert.equal(typeof note(0), 'string'); });\n"
};

test('with leaveOut, Stryker does not test a mutant of a kind in the list, and tests the others', async (t) => {
  const fixture = buildRepo(t, { heads: { text: TEXT_FILES } });
  execFileSync('git', ['checkout', '-q', 'text'], { cwd: fixture.repo, env: gitEnv(fixture.home) });
  const run = async (leaveOut) => {
    const runs = mkdtempSync(join(fixture.home, 'runs-'));
    const outcome = await runStrykerProcess({ root: fixture.repo, mutate: ['src/note.js:2-2'], testFiles: ['test/note.test.js'], budgetSeconds: 120, seed: 'f'.repeat(40), logFile: join(runs, 'output.log'), env: gitEnv(fixture.home), dryRunTimeoutMinutes: undefined, leaveOut });
    assert.equal(outcome.complete, true, JSON.stringify(outcome));
    const statusesOf = (kind) => [...new Set(outcome.mutants.filter((mutant) => (mutant.mutatorName === 'StringLiteral') === (kind === 'text')).map((mutant) => mutant.status))];
    return { text: statusesOf('text'), other: statusesOf('other') };
  };
  // Without the list, the mutants that change a text are tested, and the weak test lets them live.
  assert.deepEqual(await run(null), { text: ['Survived'], other: ['Survived'] });
  // With StringLiteral in the list, they are Ignored. A mutant of another kind is still tested.
  assert.deepEqual(await run(['StringLiteral']), { text: ['Ignored'], other: ['Survived'] });
});

test('settings.mutation_leave_out reaches Stryker, and the left out mutants do not count in the catch rate', async (t) => {
  const at = (options, mutatorName, status) => ({ fileName: join(options.root, 'src/inside.js'), location: { start: { line: 2, column: 10 }, end: { line: 2, column: 22 } }, mutatorName, replacement: '""', status });
  const run = async (settings: object, mutants) => {
    let asked;
    const runStryker: any = async (options) => {
      asked = options;
      return { mutants: mutants.map(([kind, status]) => at(options, kind, status)), complete: true, timedOut: false, code: 0, signal: null };
    };
    const context = collectorRepo(t, { 'src/inside.js': NEW_CODE, 'test/inside.test.js': WEAK_TEST }, { mutation_test_files: ['test/*.test.js'], ...settings });
    return { result: await mutationCollector({ runStryker })({ params: { min: 0.8 } }, context), asked };
  };

  // Off: Stryker is not asked for it. The two text mutants survive and count: 1 of 3 is under 0.8.
  const off = await run({}, [['EqualityOperator', 'Killed'], ['StringLiteral', 'Survived'], ['StringLiteral', 'Survived']]);
  assert.equal(off.asked.leaveOut, undefined);
  assert.equal(off.result.details.left_out_kinds, undefined);
  assert.deepEqual([off.result.status, off.result.details.n, off.result.details.ignored], ['failed', 3, 0]);
  assert.doesNotMatch(describeMutation(off.result.details), /mutation_leave_out/);

  // On: Stryker gets the list and gives the text mutants back as Ignored. 1 of 1 counts.
  const on = await run({ mutation_leave_out: ['StringLiteral'] }, [['EqualityOperator', 'Killed'], ['StringLiteral', 'Ignored'], ['StringLiteral', 'Ignored']]);
  assert.deepEqual(on.asked.leaveOut, ['StringLiteral']);
  assert.deepEqual(on.result.details.left_out_kinds, ['StringLiteral']);
  assert.deepEqual([on.result.status, on.result.details.n, on.result.details.ignored, on.result.details.catch_rate], ['met', 1, 2, 1]);
  assert.match(describeMutation(on.result.details), /Mutants of the kind StringLiteral were not tested and do not count \(settings\.mutation_leave_out\)\./);

  // On, and a mutant of another kind survives: the requirement still fails.
  const weak = await run({ mutation_leave_out: ['StringLiteral'] }, [['EqualityOperator', 'Survived'], ['StringLiteral', 'Ignored']]);
  assert.deepEqual([weak.result.status, weak.result.details.n], ['failed', 1]);
});
