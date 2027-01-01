import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { check, collect, judge } from '../src/commands/check.ts';
import { checkExhibit } from '../src/exhibit-schema.ts';
import { dropGitEnv, gitEnv } from './fixtures/git-env.js';

dropGitEnv();

// The run alone (spec 9.3, ticket 489). The test command of these repos sets BUSY=1, which stands
// for a machine that runs many test files at once. The command for the run alone does not set it.
const BUN_TESTS = `"${process.execPath}" test --timeout=0 --reporter=junit --reporter-outfile=.exhibit/junit.xml`;
const BUSY = `BUSY=1 ${BUN_TESTS}`;
const ALONE = `echo "alone: $EXHIBIT_TEST_FILES"; ${BUN_TESTS} $EXHIBIT_TEST_FILES`;
const policy = (alone) => `version: 3
settings:
  test_command: ${JSON.stringify(BUSY)}
  test_results: ".exhibit/junit.xml"
${alone ? `  test_alone_command: ${JSON.stringify(alone)}\n` : ''}default:
  risk: medium
  needs:
    - tests-before-after
`;

const MATH_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/math.js';
test('add sums two numbers', () => assert.equal(add(2, 3), 5));
`;

// This test fails on a busy machine when the file busy-runner is in the repo, and passes alone.
// A branch that adds busy-runner stands for a PR whose runs were on a slow runner: the test passes
// on the base and fails on both runs of the head, though the PR did not change it.
const TIMER_TEST = `import { test } from 'node:test';
import { existsSync } from 'node:fs';
test('waits on a timer', () => {
  if (process.env.BUSY && existsSync(new URL('../busy-runner', import.meta.url))) throw new Error('too slow');
});
`;

// A test that fails on every busy machine and passes alone.
const NEW_TEST = `import { test } from 'node:test';
test('a new test that waits on a timer', () => { if (process.env.BUSY) throw new Error('too slow'); });
`;

const GOOD = '// Adds two numbers.\nexport const add = (a, b) => b + a;\n';
const BROKEN = 'export const add = (a, b) => a + b + 1;\n';

// A repo with the policy, src/math.js and two test files on main (tag start), and these branches:
// busy (a good change on a slow runner), broken (a change that breaks the math test, on a slow
// runner), and fragile (a good change that adds a test that fails on a busy machine).
function buildRepo(t, alone = ALONE) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-alone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const repo = join(dir, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv(home, { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' }) });
  const commit = (files: Record<string, string>, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
      git('add', path);
    }
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'main');
  commit({
    'evidence.yml': policy(alone),
    '.gitignore': '.exhibit/\n',
    'package.json': '{ "type": "module" }\n',
    'src/math.js': 'export const add = (a, b) => a + b;\n',
    'test/math.test.js': MATH_TEST,
    'test/timer.test.js': TIMER_TEST
  }, 'start');
  git('tag', 'start');
  for (const [name, files] of Object.entries({
    busy: { 'src/math.js': GOOD, 'busy-runner': 'slow\n' },
    broken: { 'src/math.js': BROKEN, 'busy-runner': 'slow\n' },
    fragile: { 'src/math.js': GOOD, 'test/new.test.js': NEW_TEST }
  })) {
    git('checkout', '-q', '-b', name, 'start');
    commit(files, name);
  }
  git('checkout', '-q', 'main');
  return { repo };
}

const options = (repo) => ({ env: { PATH: process.env.PATH }, cwd: repo, stdout: { write() {} }, stderr: { write() {} } });

function readExhibit(repo) {
  const evidence = JSON.parse(readFileSync(join(repo, '.exhibit', 'evidence.json'), 'utf8'));
  assert.deepEqual(checkExhibit(evidence), []);
  const summary = readFileSync(join(repo, '.exhibit', 'summary.md'), 'utf8');
  return { evidence, summary, requirement: evidence.requirements.find((item) => item.type === 'tests-before-after'), gap: evidence.gaps.find((item) => item.type === 'tests-before-after') };
}

async function runCheck(repo, head) {
  const code = await check(['--base', 'start', '--head', head], options(repo));
  return { code, ...readExhibit(repo) };
}

const aloneLog = (repo) => join(repo, '.exhibit', 'tests', 'head-alone.log');
const TIMER = 'test/timer.test.js > waits on a timer';
const MATH = 'test/math.test.js > add sums two numbers';

test('a test that fails on both busy runs of the head, passed on the base and passes alone is flaky, and the PR meets the policy', async (t) => {
  const fixture = buildRepo(t);
  const { code, evidence, summary, requirement } = await runCheck(fixture.repo, 'busy');
  assert.equal(requirement.status, 'met');
  assert.deepEqual(requirement.details.head, { passed: 1, failed: 0, skipped: 0, flaky: 1 });
  assert.deepEqual(requirement.details.failed_on_head, []);
  assert.deepEqual(requirement.details.passed_alone, [TIMER]);
  assert.deepEqual(requirement.details.alone_run, { files: ['test/timer.test.js'], log: '.exhibit/tests/head-alone.log' });
  // The test stays visible.
  assert.deepEqual(evidence.flaky_tests, [TIMER]);
  assert.deepEqual([evidence.verdict, code], ['meets_policy', 0]);
  assert.ok(summary.includes(`1 test failed on both runs of the head and passed when Exhibit ran its file alone, so it counts as flaky: ${TIMER}.`), summary);
  // The run alone got only the file of the failing test.
  const log = readFileSync(aloneLog(fixture.repo), 'utf8');
  assert.match(log, /^alone: test\/timer\.test\.js$/m);
  assert.doesNotMatch(log, /math\.test\.js/);
  assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: fixture.repo, encoding: 'utf8' }).trim().split('\n').length, 1);
});

test('without settings.test_alone_command the same test stays failed, and no run alone is made', async (t) => {
  const withSetting = buildRepo(t);
  assert.equal((await runCheck(withSetting.repo, 'busy')).requirement.status, 'met');
  const fixture = buildRepo(t, null);
  const { code, evidence, requirement } = await runCheck(fixture.repo, 'busy');
  assert.equal(requirement.status, 'failed');
  assert.deepEqual(requirement.details.failed_on_head, [TIMER]);
  assert.equal('passed_alone' in requirement.details, false);
  assert.equal('alone_run' in requirement.details, false);
  assert.equal(existsSync(aloneLog(fixture.repo)), false);
  assert.deepEqual([evidence.verdict, code], ['needs_person', 1]);
});

test('a test that the change broke fails alone too, so it stays failed, and only the test that passes alone is flaky', async (t) => {
  const fixture = buildRepo(t);
  const { code, evidence, summary, requirement, gap } = await runCheck(fixture.repo, 'broken');
  assert.equal(requirement.status, 'failed');
  assert.deepEqual(requirement.details.failed_on_head, [MATH]);
  assert.deepEqual(requirement.details.passed_alone, [TIMER]);
  assert.deepEqual(requirement.details.alone_run.files, ['test/math.test.js', 'test/timer.test.js']);
  assert.deepEqual(evidence.flaky_tests, [TIMER]);
  assert.ok(gap.how_to_fix.includes(`1 test fails on the head, also when run again: ${MATH}.`), gap.how_to_fix);
  assert.ok(gap.how_to_fix.endsWith('Exhibit also ran 2 test files alone (settings.test_alone_command, output in .exhibit/tests/head-alone.log): 1 test passed there and counts as flaky.'), gap.how_to_fix);
  assert.ok(summary.includes(`so it counts as flaky: ${TIMER}.`), summary);
  assert.deepEqual([evidence.verdict, code], ['needs_person', 1]);
});

test('a test that is new on the head gets no run alone: it fails under load, so the PR must fix it', async (t) => {
  const busy = buildRepo(t);
  assert.equal((await runCheck(busy.repo, 'busy')).requirement.status, 'met');
  const fixture = buildRepo(t);
  const { code, evidence, requirement } = await runCheck(fixture.repo, 'fragile');
  assert.equal(requirement.status, 'failed');
  assert.deepEqual(requirement.details.failed_on_head, ['test/new.test.js > a new test that waits on a timer']);
  assert.equal('alone_run' in requirement.details, false);
  assert.equal(existsSync(aloneLog(fixture.repo)), false);
  assert.deepEqual(evidence.flaky_tests, []);
  assert.deepEqual([evidence.verdict, code], ['needs_person', 1]);
});

test('a run alone that gives no results, or that leaves the test out, keeps the test failed', async (t) => {
  const good = buildRepo(t);
  assert.equal((await runCheck(good.repo, 'busy')).requirement.status, 'met');

  // The command fails and writes no JUnit file.
  const none = buildRepo(t, 'echo no tools; exit 3');
  const first = await runCheck(none.repo, 'busy');
  assert.equal(first.requirement.status, 'failed');
  assert.deepEqual(first.requirement.details.failed_on_head, [TIMER]);
  assert.deepEqual(first.requirement.details.passed_alone, []);
  assert.match(first.requirement.details.alone_run.error, /^the test command wrote no JUnit file at \.exhibit\/junit\.xml on the head \(exit code 3\)$/);
  assert.ok(first.gap.how_to_fix.includes('Exhibit also tried to run 1 test file alone (settings.test_alone_command), but that run gave no results:'), first.gap.how_to_fix);
  assert.deepEqual(first.evidence.flaky_tests, []);
  assert.equal(first.evidence.verdict, 'needs_person');

  // The command passes, but it runs another file, so the failing test has no result there.
  const other = buildRepo(t, `${BUN_TESTS} test/math.test.js`);
  const second = await runCheck(other.repo, 'busy');
  assert.equal(second.requirement.status, 'failed');
  assert.deepEqual(second.requirement.details.passed_alone, []);
  assert.equal('error' in second.requirement.details.alone_run, false);
  assert.ok(second.summary.includes('Exhibit ran 1 test file alone, and no test that failed passed there.'), second.summary);
  assert.equal(second.evidence.verdict, 'needs_person');
});

test('exhibit judge reads the run alone from the collected results, and a record that is gone keeps the test failed', async (t) => {
  const fixture = buildRepo(t);
  const args = ['--base', 'start', '--head', 'busy'];
  assert.equal(await collect(args, options(fixture.repo)), 0);
  const record = join(fixture.repo, '.exhibit', 'raw', 'tests', 'head-alone.json');
  assert.equal(existsSync(record), true);
  assert.equal(existsSync(join(fixture.repo, '.exhibit', 'raw', 'tests', 'head-alone.xml')), true);
  assert.equal(await judge(args, options(fixture.repo)), 0);
  const judged = readExhibit(fixture.repo);
  assert.equal(judged.requirement.status, 'met');
  assert.deepEqual(judged.requirement.details.passed_alone, [TIMER]);
  assert.deepEqual(judged.evidence.flaky_tests, [TIMER]);

  rmSync(record);
  assert.equal(await judge(args, options(fixture.repo)), 1);
  const gone = readExhibit(fixture.repo);
  assert.equal(gone.requirement.status, 'failed');
  assert.deepEqual(gone.requirement.details.failed_on_head, [TIMER]);
  assert.match(gone.requirement.details.alone_run.error, /^the collected results have no run of the test command on the head: tests\/head-alone\.json is not there$/);
});

test('the test cache keeps the run alone, and a change with other files does not get that kept run', async (t) => {
  const fixture = buildRepo(t);
  const cache = join(fixture.repo, '..', 'cache');
  const cached = async (head) => {
    const code = await check(['--base', 'start', '--head', head, '--test-cache', cache], options(fixture.repo));
    return { code, ...readExhibit(fixture.repo), log: readFileSync(aloneLog(fixture.repo), 'utf8') };
  };
  const READ = /^Exhibit did not run the test command for this run on the head\. It read the results that an earlier run kept in the test cache/;
  const first = await cached('busy');
  assert.equal(first.requirement.status, 'met');
  assert.doesNotMatch(first.log, READ);
  // The second check reads the kept run alone, and gives the same result.
  const second = await cached('busy');
  assert.match(second.log, READ);
  assert.equal(second.requirement.status, 'met');
  assert.deepEqual(second.requirement.details, first.requirement.details);
  assert.deepEqual(second.evidence.flaky_tests, [TIMER]);
  // The broken change has other files, so its run alone is made, and the broken test stays failed.
  const broken = await cached('broken');
  assert.doesNotMatch(broken.log, READ);
  assert.equal(broken.requirement.status, 'failed');
  assert.deepEqual(broken.requirement.details.failed_on_head, [MATH]);
});
