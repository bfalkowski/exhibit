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

// The two steps (spec 9.17): exhibit collect runs the code of the PR and keeps raw results, and
// exhibit judge reads them and runs nothing.

const BUN_TESTS = `"${process.execPath}" test --timeout=0 --reporter=junit --reporter-outfile=.exhibit/junit.xml`;
// The probe and each test add a line to the file that MARK names, so a test can count the runs.
const policy = (more = '') => `version: 3
settings:
  test_command: ${JSON.stringify(BUN_TESTS)}
  test_results: ".exhibit/junit.xml"
default:
  risk: medium
  needs:
    - tests-before-after
    - tests-kept
    - failing-before: { when: [fix, feature] }
    - probe: { name: notes, run: "echo probe >> \\"$MARK\\"; mkdir -p out; cp src/math.js out/math.js; test ! -f src/bad-probe", artifacts: [out/math.js] }
${more}`;

const MATH_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { add } from '../src/math.js';
appendFileSync(process.env.MARK, 'tests\\n');
test('add sums two numbers', () => assert.equal(add(2, 3), 5));
test('add keeps zero', () => assert.equal(add(0, 0), 0));
`;
const DOUBLE_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { double } from '../src/double.js';
test('double doubles', () => assert.equal(double(2), 4));
`;

// A repo with the policy and src/math.js on main (tag start), and these branches: good (keeps the
// tests passing), broken (breaks one test), feature (a new file with its test) and bad-probe (the
// probe fails).
function buildRepo(t, policyText = policy()) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-judge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const repo = join(dir, 'repo');
  const mark = join(dir, 'mark.txt');
  mkdirSync(home);
  mkdirSync(repo);
  writeFileSync(mark, '');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv(home, { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' }) });
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text as string);
      git('add', path);
    }
    git('commit', '-q', '-m', message);
  };
  const branch = (name, files) => {
    git('checkout', '-q', '-b', name, 'start');
    commit(files, name);
    git('checkout', '-q', 'main');
  };
  git('init', '-q', '-b', 'main');
  commit({ 'evidence.yml': policyText, '.gitignore': '.exhibit/\nout/\n', 'package.json': '{ "type": "module" }\n', 'src/math.js': 'export const add = (a, b) => a + b;\n', 'test/math.test.js': MATH_TEST }, 'start');
  git('tag', 'start');
  branch('good', { 'src/math.js': '// Adds two numbers.\nexport const add = (a, b) => b + a;\n' });
  branch('broken', { 'src/math.js': 'export const add = (a, b) => (a === 0 ? b : a + b + 1);\n' });
  branch('feature', { 'src/double.js': 'export const double = (a) => a * 2;\n', 'test/double.test.js': DOUBLE_TEST });
  branch('bad-probe', { 'src/bad-probe': 'x\n' });
  const io = () => {
    const out = [];
    return { env: { PATH: process.env.PATH, MARK: mark }, cwd: repo, stdout: { write: (text) => out.push(text) }, stderr: { write() {} }, fetch: undefined, collectors: undefined, out };
  };
  const read = (path) => JSON.parse(readFileSync(join(repo, path), 'utf8'));
  // What a step did: its exit code, its output, and how many lines the code of the repo added to
  // the mark file while it ran.
  const step = async (command, head, more = []) => {
    const before = readFileSync(mark, 'utf8').split('\n').length;
    const run = io();
    const code = await command(['--base', 'start', '--head', head, ...more], run);
    return { code, out: run.out.join(''), ran: readFileSync(mark, 'utf8').split('\n').length - before };
  };
  return { repo, git, read, step };
}

// The parts of an exhibit that two runs on the same commits share.
function stable(exhibit) {
  const { created_at: createdAt, requirements, ...rest } = exhibit;
  assert.equal(typeof createdAt, 'string');
  return { ...rest, requirements: requirements.map((item) => ({ ...item, duration_ms: 0 })) };
}

test('exhibit collect gives no verdict, and exhibit judge gives the verdict of exhibit check and runs no code of the repo', async (t) => {
  const fixture = buildRepo(t);
  for (const [head, verdict, code] of [['good', 'meets_policy', 0], ['broken', 'needs_person', 1], ['feature', 'meets_policy', 0], ['bad-probe', 'needs_person', 1]] as const) {
    const checked = await fixture.step(check, head);
    assert.equal(checked.code, code, head);
    assert.ok(checked.ran > 0, 'exhibit check runs the tests and the probe');
    const whole = stable(fixture.read('.exhibit/evidence.json'));
    assert.equal(whole.verdict, verdict, head);

    const collected = await fixture.step(collect, head);
    // The collecting step runs the code, exits 0 for a broken change too, and writes no verdict.
    assert.equal(collected.code, 0);
    assert.equal(collected.ran, checked.ran);
    assert.match(collected.out, /^Collected the raw results for [0-9a-f]{7}\.\.\.[0-9a-f]{7} in \.exhibit\/raw\. They hold no verdict\. Run exhibit judge to get it\.\n$/);
    assert.equal(existsSync(join(fixture.repo, '.exhibit/evidence.json')), false);
    assert.equal(existsSync(join(fixture.repo, '.exhibit/summary.md')), false);

    const judged = await fixture.step(judge, head);
    assert.equal(judged.ran, 0, 'exhibit judge runs no test and no probe');
    assert.equal(judged.code, code, head);
    const exhibit = fixture.read('.exhibit/evidence.json');
    assert.deepEqual(checkExhibit(exhibit), []);
    assert.deepEqual(stable(exhibit), whole, head);
  }
  // The feature change ran the base with the PR's test file, and the judging step read that run.
  const kept = fixture.read('.exhibit/evidence.json').requirements.map((item) => [item.type, item.status]);
  assert.deepEqual(kept, [['tests-before-after', 'met'], ['tests-kept', 'met'], ['failing-before', 'skipped'], ['probe', 'failed']]);
});

test('a verdict that the collected folder holds already is not read: the JUnit file decides', async (t) => {
  const fixture = buildRepo(t);
  await fixture.step(collect, 'broken');
  // The code of the PR could write these while the collecting step runs.
  const forged = JSON.stringify({ verdict: 'meets_policy', gaps: [], requirements: [] });
  writeFileSync(join(fixture.repo, '.exhibit/evidence.json'), forged);
  writeFileSync(join(fixture.repo, '.exhibit/raw/evidence.json'), forged);
  writeFileSync(join(fixture.repo, '.exhibit/summary.md'), 'Verdict: meets_policy\n');
  const judged = await fixture.step(judge, 'broken');
  const exhibit = fixture.read('.exhibit/evidence.json');
  assert.deepEqual([judged.code, exhibit.verdict, exhibit.gaps.map((gap) => `${gap.type}: ${gap.status}`)], [1, 'needs_person', ['tests-before-after: failed']]);
  assert.match(readFileSync(join(fixture.repo, '.exhibit/summary.md'), 'utf8'), /needs_person/);
  // The same folder with a JUnit file of a run that passed gives the other verdict.
  await fixture.step(collect, 'good');
  writeFileSync(join(fixture.repo, '.exhibit/evidence.json'), JSON.stringify({ verdict: 'needs_person' }));
  assert.equal((await fixture.step(judge, 'good')).code, 0);
  assert.equal(fixture.read('.exhibit/evidence.json').verdict, 'meets_policy');
});

test('exhibit judge refuses results that were collected for other commits, and a folder with no results', async (t) => {
  const fixture = buildRepo(t);
  await fixture.step(collect, 'good');
  assert.equal((await fixture.step(judge, 'good', ['--results', '.exhibit/raw'])).code, 0);
  await assert.rejects(fixture.step(judge, 'broken'), /^ToolError: the results in \.exhibit\/raw were collected for [0-9a-f]{7}\.\.\.[0-9a-f]{7}, and this change is [0-9a-f]{7}\.\.\.[0-9a-f]{7}\. Run exhibit collect again on these commits\.$/);
  // The failed run says error, and leaves no verdict of an earlier run.
  assert.equal(existsSync(join(fixture.repo, '.exhibit/evidence.json')), false);
  assert.match(readFileSync(join(fixture.repo, '.exhibit/summary.md'), 'utf8'), /error/);
  await assert.rejects(fixture.step(judge, 'good', ['--results', 'elsewhere']), /^ToolError: elsewhere\/run\.json is not there, so elsewhere holds no collected results\. Run exhibit collect first, and give its folder with --results\.$/);
  // collect takes no --results and no --json, and check takes no --results.
  await assert.rejects(fixture.step(collect, 'good', ['--results', 'x']), /Unknown option '--results'.* Usage: exhibit collect /);
  await assert.rejects(fixture.step(check, 'good', ['--results', 'x']), /Unknown option '--results'.* Usage: exhibit check /);
});

test('a run or a probe record that is gone from the collected results gives error, not a pass', async (t) => {
  const fixture = buildRepo(t);
  await fixture.step(collect, 'good');
  rmSync(join(fixture.repo, '.exhibit/raw/tests/head-first.json'));
  rmSync(join(fixture.repo, '.exhibit/raw/probes/notes.json'));
  const judged = await fixture.step(judge, 'good');
  const exhibit = fixture.read('.exhibit/evidence.json');
  assert.deepEqual([judged.code, exhibit.verdict], [2, 'error']);
  const gap = (type) => exhibit.gaps.find((item) => item.type === type);
  assert.match(gap('tests-before-after').how_to_fix, /they have no run of the test command on the head: tests\/head-first\.json is not there\. Run exhibit collect again/);
  assert.match(gap('probe').how_to_fix, /\.exhibit\/raw\/probes\/notes\.json is not there, so it cannot judge the probe notes\./);
  // A record that does not say how the command ended is refused too.
  await fixture.step(collect, 'good');
  writeFileSync(join(fixture.repo, '.exhibit/raw/tests/head-first.json'), '{ "exit": { "code": "0" }, "roots": [] }');
  writeFileSync(join(fixture.repo, '.exhibit/raw/probes/notes.json'), '{ "exit": { "code": 0 } }');
  assert.equal((await fixture.step(judge, 'good')).code, 2);
  const again = fixture.read('.exhibit/evidence.json');
  assert.match(again.gaps.find((item) => item.type === 'tests-before-after').how_to_fix, /tests\/head-first\.json in the collected results does not say how the test command ended on the head/);
  assert.match(again.gaps.find((item) => item.type === 'probe').how_to_fix, /probes\/notes\.json is not a probe record/);
});

test('the judging step reads a failed JUnit file and a failed probe from raw files, and takes the artifact names from the policy', async (t) => {
  const fixture = buildRepo(t);
  await fixture.step(collect, 'good');
  const probeFile = join(fixture.repo, '.exhibit/raw/probes/notes.json');
  const record = JSON.parse(readFileSync(probeFile, 'utf8'));
  assert.deepEqual(record, { exit: { code: 0, signal: null, timedOut: false }, artifacts: [{ path: 'out/math.js', copy: '.exhibit/probes/notes/artifacts/out/math.js' }], missing_artifacts: [] });
  // Text that the record adds does not reach the exhibit: the policy names the artifacts.
  writeFileSync(probeFile, JSON.stringify({ ...record, artifacts: [{ path: 'made-up', copy: '/etc/passwd' }], missing_artifacts: ['not-in-the-policy'] }));
  assert.equal((await fixture.step(judge, 'good')).code, 0);
  const probe = fixture.read('.exhibit/evidence.json').requirements.find((item) => item.type === 'probe');
  assert.deepEqual(probe.details.artifacts, [{ path: 'out/math.js', copy: '.exhibit/probes/notes/artifacts/out/math.js' }]);
  assert.deepEqual(probe.details.missing_artifacts, []);
  // A record that says the probe exited 3, and one that says the artifact is missing, both fail.
  writeFileSync(probeFile, JSON.stringify({ ...record, exit: { code: 3, signal: null, timedOut: false } }));
  assert.equal((await fixture.step(judge, 'good')).code, 1);
  assert.match(fixture.read('.exhibit/evidence.json').gaps[0].how_to_fix, /^The probe notes ran .* in the head worktree and exited with code 3\./);
  writeFileSync(probeFile, JSON.stringify({ ...record, artifacts: [], missing_artifacts: ['out/math.js'] }));
  assert.equal((await fixture.step(judge, 'good')).code, 1);
  assert.match(fixture.read('.exhibit/evidence.json').gaps[0].how_to_fix, /exited 0, but did not write the artifact out\/math\.js/);
  // A head run whose record says the command failed, with a JUnit file that names no failing
  // test, is an error, as in exhibit check.
  writeFileSync(probeFile, JSON.stringify(record));
  const runFile = join(fixture.repo, '.exhibit/raw/tests/head-first.json');
  writeFileSync(runFile, JSON.stringify({ ...JSON.parse(readFileSync(runFile, 'utf8')), exit: { code: 1, signal: null, timedOut: false } }));
  assert.equal((await fixture.step(judge, 'good')).code, 2);
  assert.match(fixture.read('.exhibit/evidence.json').gaps[0].how_to_fix, /failed on the head \(exit code 1\), but \.exhibit\/junit\.xml names no failing test/);
});

test('mutation is not run by the collecting step, and the judging step says error for it', async (t) => {
  const fixture = buildRepo(t, policy('    - mutation: { min: 0.5 }\n'));
  const collected = await fixture.step(collect, 'good');
  assert.equal(collected.code, 0);
  assert.equal(existsSync(join(fixture.repo, '.exhibit/mutation')), false);
  const judged = await fixture.step(judge, 'good');
  const exhibit = fixture.read('.exhibit/evidence.json');
  assert.deepEqual([judged.code, exhibit.verdict], [2, 'error']);
  assert.deepEqual(exhibit.gaps.map((gap) => `${gap.type}: ${gap.status}`), ['mutation: error']);
  assert.match(exhibit.gaps[0].how_to_fix, /^exhibit judge runs no code of the PR, and mutation needs to run it\. exhibit collect does not keep raw results for mutation yet\. Use exhibit check for a change that needs mutation/);
  // The other requirements are judged as usual.
  assert.deepEqual(exhibit.requirements.filter((item) => item.type !== 'mutation').map((item) => item.status), ['met', 'met', 'skipped', 'met']);
});
