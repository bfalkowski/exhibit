import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { check, collect, judge } from '../src/commands/check.ts';
import { dropGitEnv, gitEnv } from './fixtures/git-env.js';

dropGitEnv();

// The test cache (spec 9.3): exhibit check --test-cache DIR keeps each run of the test command,
// and a later check with the same files and the same command reads it and runs nothing.

const BUN_TESTS = `"${process.execPath}" test --timeout=0 --reporter=junit --reporter-outfile=.exhibit/junit.xml`;
const policy = ({ command = BUN_TESTS, needs = '[tests-before-after, { failing-before: { when: [fix] } }]' } = {}) => `version: 3
settings:
  test_command: ${JSON.stringify(command)}
  test_results: ".exhibit/junit.xml"
  fix_signals: ["branch:fix/"]
default:
  risk: medium
  needs: ${needs}
`;
// Each run of the test command adds one line to the file that MARK names.
const mathTest = (more = '') => `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { add } from '../src/math.js';
appendFileSync(process.env.MARK, 'run\\n');
test('add sums two numbers', () => assert.equal(add(2, 3), 5));
${more}`;

// A repo with the policy and src/math.js on main (tag start), and these branches: good and
// good-2 (two changes that keep the tests passing), broken (breaks a test) and fix/zero (a fix
// with a test that fails on the base).
function buildRepo(t, { policyPath = 'evidence.yml' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-test-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const repo = join(dir, 'repo');
  const mark = join(dir, 'mark.txt');
  const cache = join(dir, 'cache');
  mkdirSync(home);
  mkdirSync(repo);
  writeFileSync(mark, '');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv(home, { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' }) }).trim();
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text as string);
      git('add', path);
    }
    git('commit', '-q', '-m', message);
  };
  const branch = (name, files, from = 'start') => {
    git('checkout', '-q', '-b', name, from);
    commit(files, name);
    git('checkout', '-q', 'main');
  };
  git('init', '-q', '-b', 'main');
  commit({ [policyPath]: policy(), '.gitignore': '.exhibit/\n', 'package.json': '{ "type": "module" }\n', 'src/math.js': 'export const add = (a, b) => (a === 0 ? 1 : a + b);\n', 'test/math.test.js': mathTest() }, 'start');
  git('tag', 'start');
  branch('good', { 'src/math.js': '// Adds two numbers.\nexport const add = (a, b) => (a === 0 ? 1 : a + b);\n' });
  branch('good-2', { 'src/math.js': '// Adds.\nexport const add = (a, b) => (a === 0 ? 1 : b + a);\n' });
  branch('broken', { 'src/math.js': 'export const add = (a, b) => a + b + 1;\n' });
  branch('fix/zero', { 'src/math.js': 'export const add = (a, b) => a + b;\n', 'test/math.test.js': mathTest("test('add keeps zero', () => assert.equal(add(0, 4), 4));\n") });
  const runs = () => readFileSync(mark, 'utf8').split('\n').length - 1;
  // One exhibit check: its exit code, its --json line, the number of times the tests ran, and
  // the exhibit without the fields that differ between two runs.
  const step = async (head, { base = 'start', more = ['--test-cache', cache], command = check } = {}) => {
    const before = runs();
    const out = [];
    const code = await command(['--base', base, '--head', head, '--json', ...(policyPath === 'evidence.yml' ? [] : ['--policy', policyPath]), ...more], { env: { PATH: process.env.PATH, MARK: mark }, cwd: repo, stdout: { write: (text) => out.push(text) }, stderr: { write() {} }, fetch: undefined, collectors: undefined });
    const { created_at: createdAt, requirements, ...rest } = JSON.parse(readFileSync(join(repo, '.exhibit/evidence.json'), 'utf8'));
    assert.equal(typeof createdAt, 'string');
    return { code, json: JSON.parse(out.join('')), ran: runs() - before, exhibit: { ...rest, requirements: requirements.map((item) => ({ ...item, duration_ms: 0 })) } };
  };
  return { repo, git, commit, branch, step, cache, log: (name) => readFileSync(join(repo, '.exhibit/tests', name), 'utf8') };
}

test('a second check with the test cache runs no test, and gives the same exhibit', async (t) => {
  const fixture = buildRepo(t);
  const plain = await fixture.step('good', { more: [] });
  assert.equal(plain.ran, 2, 'the base and the head');
  assert.equal(plain.json.test_cache, undefined);

  const first = await fixture.step('good');
  assert.equal(first.ran, 2);
  assert.deepEqual(first.json.test_cache, { read: 0, kept: 2 });
  assert.deepEqual(first.exhibit, plain.exhibit);

  const second = await fixture.step('good');
  assert.equal(second.ran, 0, 'both runs come from the cache');
  assert.deepEqual(second.json.test_cache, { read: 2, kept: 0 });
  assert.deepEqual(second.exhibit, plain.exhibit);
  assert.equal(second.exhibit.verdict, 'meets_policy');
  // The log of a run that was not made says so, and holds the output of the kept run.
  assert.match(fixture.log('head-first.log'), /^Exhibit did not run the test command for this run on the head\. It read the results that an earlier run kept in the test cache/);
  assert.match(fixture.log('head-first.log'), /1 pass/);

  // The control: without the option, the same check runs the tests again.
  const again = await fixture.step('good', { more: [] });
  assert.equal(again.ran, 2);
});

test('the test cache keeps a failing run too: the first run and the second', async (t) => {
  const fixture = buildRepo(t);
  const first = await fixture.step('broken');
  assert.equal(first.code, 1);
  assert.equal(first.ran, 3, 'the base once, and the head twice because a test fails');
  assert.deepEqual(first.json.test_cache, { read: 0, kept: 3 });
  const second = await fixture.step('broken');
  assert.equal(second.ran, 0);
  assert.deepEqual(second.json.test_cache, { read: 3, kept: 0 });
  assert.deepEqual(second.exhibit, first.exhibit);
  assert.equal(second.exhibit.verdict, 'needs_person');
  assert.equal(second.exhibit.requirements[0].status, 'failed');
});

test('two changes on one base share the base run, and each head has a run of its own', async (t) => {
  const fixture = buildRepo(t);
  await fixture.step('good');
  const other = await fixture.step('good-2');
  assert.equal(other.ran, 1, 'only the new head');
  assert.deepEqual(other.json.test_cache, { read: 1, kept: 1 });
  // The kept run of a passing head is never read for a head with other files.
  const broken = await fixture.step('broken');
  assert.equal(broken.exhibit.verdict, 'needs_person');
  assert.deepEqual(broken.json.test_cache, { read: 1, kept: 2 });
});

test('the run on the base with the PR\'s test files is kept too, under the files of that PR', async (t) => {
  const fixture = buildRepo(t);
  const first = await fixture.step('fix/zero');
  assert.equal(first.exhibit.verdict, 'meets_policy');
  assert.deepEqual(first.exhibit.requirements.map((item) => [item.type, item.status]), [['tests-before-after', 'met'], ['failing-before', 'met']]);
  // The base, the head, and the base with the PR's test file twice, because its new test fails.
  assert.deepEqual(first.json.test_cache, { read: 0, kept: 4 });
  const second = await fixture.step('fix/zero');
  assert.equal(second.ran, 0);
  assert.deepEqual(second.json.test_cache, { read: 4, kept: 0 });
  assert.deepEqual(second.exhibit, first.exhibit);
  // Another fix on the same base, with another test: the base with its test file runs again.
  fixture.branch('fix/zero-2', { 'src/math.js': 'export const add = (a, b) => a + b;\n', 'test/math.test.js': mathTest("test('add keeps zero on the left', () => assert.equal(add(0, 9), 9));\n") });
  const other = await fixture.step('fix/zero-2');
  assert.deepEqual(other.json.test_cache, { read: 1, kept: 3 });
  assert.equal(other.exhibit.requirements[1].status, 'met');
});

test('a change to the policy\'s needs keeps the kept runs, and a change to the test command does not', async (t) => {
  const fixture = buildRepo(t, { policyPath: 'evidence.bench.yml' });
  await fixture.step('good');
  // The same files with another policy: two new commits, as the bench makes them.
  const withPolicy = (name, text) => {
    fixture.git('checkout', '-q', '-b', `${name}-base`, 'start');
    fixture.commit({ 'evidence.bench.yml': text }, `${name} base`);
    fixture.git('checkout', '-q', '-b', `${name}-head`, 'good');
    fixture.commit({ 'evidence.bench.yml': text }, `${name} head`);
    fixture.git('checkout', '-q', 'main');
  };
  withPolicy('needs', policy({ needs: '[tests-before-after, tests-kept]' }));
  const needs = await fixture.step('needs-head', { base: 'needs-base' });
  assert.equal(needs.ran, 0, 'the policy file is no part of the key');
  assert.deepEqual(needs.json.test_cache, { read: 2, kept: 0 });
  assert.deepEqual(needs.exhibit.requirements.map((item) => [item.type, item.status]), [['tests-before-after', 'met'], ['tests-kept', 'met']]);

  withPolicy('command', policy({ command: `${BUN_TESTS} ./test/` }));
  const command = await fixture.step('command-head', { base: 'command-base' });
  assert.equal(command.ran, 2, 'another test command gives other keys');
  assert.deepEqual(command.json.test_cache, { read: 0, kept: 2 });
});

test('a run that was stopped before it was kept whole is made again', async (t) => {
  const fixture = buildRepo(t);
  await fixture.step('good');
  // The run record marks a kept run as complete. Without it, the run is not read.
  for (const key of readdirSync(fixture.cache)) rmSync(join(fixture.cache, key, 'tests/first.json'));
  const again = await fixture.step('good');
  assert.equal(again.ran, 2);
  assert.deepEqual(again.json.test_cache, { read: 0, kept: 2 });
  assert.equal(again.exhibit.verdict, 'meets_policy');
});

test('only exhibit check takes --test-cache', async (t) => {
  const fixture = buildRepo(t);
  const io = { env: { PATH: process.env.PATH }, cwd: fixture.repo, stdout: { write() {} }, stderr: { write() {} }, fetch: undefined, collectors: undefined };
  for (const command of [collect, judge]) {
    await assert.rejects(command(['--base', 'start', '--head', 'good', '--test-cache', fixture.cache], io), /Unknown option '--test-cache'/);
  }
  // The control: exhibit check takes it.
  assert.equal((await fixture.step('good')).code, 0);
});
