import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildExhibit } from '../src/check.ts';
import { check, collect, judge } from '../src/commands/check.ts';
import { checkExhibit } from '../src/exhibit-schema.ts';
import * as testRuns from '../src/test-runs.ts';
import { dropGitEnv, gitEnv } from './fixtures/git-env.js';

dropGitEnv();

// The base side of the test runs is the commit where the change's branch started, the merge base
// of the base and the head (spec 9.3, ticket 487). The base itself is often the tip of the base
// branch, with tests that other changes added after the branch started.

const BUN_TESTS = `"${process.execPath}" test --timeout=0 --reporter=junit --reporter-outfile=.exhibit/junit.xml`;
const POLICY = `version: 3
settings:
  test_command: ${JSON.stringify(BUN_TESTS)}
  test_results: ".exhibit/junit.xml"
default:
  risk: medium
  needs:
    - tests-before-after
    - tests-kept
`;
const header = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
const ADDS = "test('add sums two numbers', () => assert.equal(add(2, 3), 5));\n";
const ZERO = "test('add keeps zero', () => assert.equal(add(0, 0), 0));\n";
const MATH_TEST = `${header}import { add } from '../src/math.js';\n${ADDS}${ZERO}`;
const LATER_TEST = `${header}import { later } from '../src/later.js';\ntest('later works', () => assert.equal(later(), 1));\n`;

// A repo where main moved on after the branches started:
// - `start` is the first commit, with the policy, src/math.js and two tests.
// - `change` and `drops` start there. `change` keeps both tests. `drops` deletes one test.
// - `tip` is main after another change merged: it adds test/later.test.js, and a comment to the
//   policy, so the policy of the tip is not the policy of the start.
// - `alone` shares no history with the others.
function buildRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-tests-base-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const repo = join(dir, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv(home, { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' }) });
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text as string);
      git('add', path);
    }
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'main');
  commit({ 'evidence.yml': POLICY, '.gitignore': '.exhibit/\n', 'package.json': '{ "type": "module" }\n', 'src/math.js': 'export const add = (a, b) => a + b;\n', 'test/math.test.js': MATH_TEST }, 'start');
  git('tag', 'start');
  git('checkout', '-q', '-b', 'change', 'start');
  commit({ 'src/math.js': '// Adds two numbers.\nexport const add = (a, b) => b + a;\n' }, 'change');
  git('checkout', '-q', '-b', 'drops', 'start');
  commit({ 'src/math.js': '// Adds two numbers.\nexport const add = (a, b) => b + a;\n', 'test/math.test.js': MATH_TEST.replace(ZERO, '') }, 'drops');
  git('checkout', '-q', 'main');
  commit({ 'evidence.yml': `${POLICY}# The policy of the tip.\n`, 'src/later.js': 'export const later = () => 1;\n', 'test/later.test.js': LATER_TEST }, 'another change merged');
  git('tag', 'tip');
  git('checkout', '-q', '--orphan', 'alone');
  commit({ 'README.md': 'Alone.\n' }, 'alone');
  git('checkout', '-q', 'main');
  const sha = (ref) => git('rev-parse', ref).trim();
  const read = (path) => JSON.parse(readFileSync(join(repo, path), 'utf8'));
  const step = async (command, base, head) => {
    const out = [];
    const code = await command(['--base', base, '--head', head], { env: { PATH: process.env.PATH }, cwd: repo, stdout: { write: (text) => out.push(text) }, stderr: { write() {} }, fetch: undefined, collectors: undefined });
    return { code, out: out.join('') };
  };
  return { repo, sha, read, step };
}

const kept = (exhibit) => exhibit.requirements.find((item) => item.type === 'tests-kept');

test('a test that another change added to the base branch after the branch started is not a removed test', async (t) => {
  const fixture = buildRepo(t);
  const done = await fixture.step(check, 'tip', 'change');
  const exhibit = fixture.read('.exhibit/evidence.json');
  assert.deepEqual(checkExhibit(exhibit), []);
  // The base tests ran on the start, which has two tests. The tip has three.
  assert.deepEqual(kept(exhibit).details, { ran_on_base: 2, removed: [], skipped: [] });
  assert.equal(kept(exhibit).status, 'met');
  assert.equal(exhibit.verdict, 'meets_policy');
  assert.equal(done.code, 0);
  // The exhibit keeps the base it was given, and names the commit that the base tests ran on.
  assert.equal(exhibit.base, fixture.sha('tip'));
  assert.equal(exhibit.tests_base, fixture.sha('start'));
  const summary = readFileSync(join(fixture.repo, '.exhibit/summary.md'), 'utf8');
  assert.ok(summary.includes(`Base ${fixture.sha('tip').slice(0, 7)}, head ${fixture.sha('change').slice(0, 7)}. The tests of the base ran on ${fixture.sha('start').slice(0, 7)}, the commit where this change's branch started.`), summary);
  // The policy still comes from the base itself, not from the start: a PR cannot pick its policy.
  assert.equal(exhibit.policy.sha256, createHash('sha256').update(`${POLICY}# The policy of the tip.\n`).digest('hex'));
});

test('a test that the change itself removed is still a removed test, and it is the only one named', async (t) => {
  const fixture = buildRepo(t);
  const done = await fixture.step(check, 'tip', 'drops');
  const exhibit = fixture.read('.exhibit/evidence.json');
  assert.equal(kept(exhibit).status, 'missing');
  assert.equal(kept(exhibit).details.ran_on_base, 2);
  assert.equal(kept(exhibit).details.removed.length, 1);
  assert.match(kept(exhibit).details.removed[0], /add keeps zero$/);
  assert.equal(exhibit.verdict, 'needs_person');
  assert.equal(done.code, 1);
  assert.equal(exhibit.tests_base, fixture.sha('start'));
});

test('a base that is the start of the branch runs the tests there, and the exhibit has no tests_base', async (t) => {
  const fixture = buildRepo(t);
  await fixture.step(check, 'start', 'change');
  const exhibit = fixture.read('.exhibit/evidence.json');
  assert.equal(kept(exhibit).status, 'met');
  assert.equal(exhibit.base, fixture.sha('start'));
  assert.equal('tests_base' in exhibit, false);
  assert.doesNotMatch(readFileSync(join(fixture.repo, '.exhibit/summary.md'), 'utf8'), /The tests of the base ran on/);
  // The same head with a base that moved on names the start.
  await fixture.step(check, 'tip', 'change');
  assert.equal(fixture.read('.exhibit/evidence.json').tests_base, fixture.sha('start'));
});

test('testsBaseOf gives the merge base, and the base itself when git can give none', async (t) => {
  const fixture = buildRepo(t);
  const { sha, repo } = fixture;
  // The base moved on: the merge base is the start.
  assert.equal(await testRuns.testsBaseOf(repo, sha('tip'), sha('change')), sha('start'));
  // The base is the start already.
  assert.equal(await testRuns.testsBaseOf(repo, sha('start'), sha('change')), sha('start'));
  // No shared history, so no merge base: the base stays.
  assert.equal(await testRuns.testsBaseOf(repo, sha('alone'), sha('change')), sha('alone'));
  // A commit that is not in the clone, as in a shallow clone: the base stays.
  assert.equal(await testRuns.testsBaseOf(repo, '1'.repeat(40), sha('change')), '1'.repeat(40));
});

test('buildExhibit gives the merge base to both kinds of base run, and only names it when a run used it', async (t) => {
  const fixture = buildRepo(t);
  const { sha, repo } = fixture;
  const asked = [];
  const results = new testRuns.TestResults([['test/a.test.js > works', 'passed']], ['test/a.test.js > works']);
  const options = {
    runTests: async ({ base }) => { asked.push(['plain', base]); return { base: results, head: results, baseError: null, baseTimedOut: null }; },
    runBaseWithPrTests: async ({ base }) => { asked.push(['pr-tests', base]); return new testRuns.TestResults([['test/a.test.js > works', 'failed']], ['test/a.test.js > works']); }
  };
  const input = (needs, base, more = {}) => ({
    cwd: repo, policy: { settings: { fix_signals: ['branch:fix/'] }, kinds: {}, default: { risk: 'medium', needs } }, policyFile: { path: 'evidence.yml', sha256: 'a'.repeat(64) },
    files: ['test/a.test.js'], pr: { title: '', labels: [], branch: 'fix/x' }, signalsFrom: 'branch', repo: null, prNumber: null, base, head: sha('change'), ...more
  });
  const tests = ['tests-before-after', 'tests-kept', { 'failing-before': { when: ['fix'] } }];

  const moved = await buildExhibit(input(tests, sha('tip')), options);
  assert.deepEqual(asked, [['plain', sha('start')], ['pr-tests', sha('start')]]);
  assert.equal(moved.tests_base, sha('start'));
  assert.equal(moved.base, sha('tip'));
  assert.deepEqual(checkExhibit(moved), []);

  // The base is the start: the runs get it, and the exhibit does not name it twice.
  asked.length = 0;
  const same = await buildExhibit(input(tests, sha('start')), options);
  assert.deepEqual(asked, [['plain', sha('start')], ['pr-tests', sha('start')]]);
  assert.equal('tests_base' in same, false);

  // No requirement ran the tests, so no commit is named, also when the base moved on.
  asked.length = 0;
  const none = await buildExhibit(input([{ probe: { name: 'p', run: 'true' } }], sha('tip')), { ...options, collectors: { probe: async () => ({ status: 'met', details: {} }) } } as object);
  assert.deepEqual(asked, []);
  assert.equal('tests_base' in none, false);

  // The judging step gives the commit that the collecting step used, and git is not asked.
  asked.length = 0;
  const given = await buildExhibit(input(tests, sha('tip'), { testsBase: sha('alone') }), options);
  assert.deepEqual(asked, [['plain', sha('alone')], ['pr-tests', sha('alone')]]);
  assert.equal(given.tests_base, sha('alone'));
});

// The parts of an exhibit that two runs on the same commits share.
function stable(exhibit) {
  const { created_at: createdAt, requirements, ...rest } = exhibit;
  assert.equal(typeof createdAt, 'string');
  return { ...rest, requirements: requirements.map((item) => ({ ...item, duration_ms: 0 })) };
}

test('exhibit collect records the commit of the base tests, and exhibit judge gives the exhibit of exhibit check', async (t) => {
  const fixture = buildRepo(t);
  const { sha, repo } = fixture;
  await fixture.step(check, 'tip', 'change');
  const whole = stable(fixture.read('.exhibit/evidence.json'));

  await fixture.step(collect, 'tip', 'change');
  assert.deepEqual(fixture.read('.exhibit/raw/run.json'), { base: sha('tip'), head: sha('change'), tests_base: sha('start') });
  const judged = await fixture.step(judge, 'tip', 'change');
  assert.equal(judged.code, 0);
  const exhibit = fixture.read('.exhibit/evidence.json');
  assert.equal(exhibit.tests_base, sha('start'));
  assert.equal(kept(exhibit).status, 'met');
  assert.deepEqual(stable(exhibit), whole);

  // A tests_base that is not a commit SHA is refused, and no exhibit is written.
  writeFileSync(join(repo, '.exhibit/raw/run.json'), JSON.stringify({ base: sha('tip'), head: sha('change'), tests_base: 'main' }));
  await assert.rejects(fixture.step(judge, 'tip', 'change'), /run\.json has a tests_base that is not a commit SHA/);

  // A base that is the start: run.json names no tests_base, and neither does the exhibit.
  await fixture.step(collect, 'start', 'change');
  assert.deepEqual(fixture.read('.exhibit/raw/run.json'), { base: sha('start'), head: sha('change') });
  await fixture.step(judge, 'start', 'change');
  assert.equal('tests_base' in fixture.read('.exhibit/evidence.json'), false);
});
