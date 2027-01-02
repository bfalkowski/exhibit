import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gapNames, outcome, parseCases, pointsAt, renderReport, score, selectCases } from '../src/bench.ts';
import { BENCH_POLICY, prepareCase, runCase, storedCase } from '../src/bench-run.ts';
import { bench } from '../scripts/bench.ts';
import { ToolError } from '../src/tool-error.ts';
import { dropGitEnv, gitEnv } from './fixtures/git-env.js';

dropGitEnv();

// The bench (spec 9.18): the case file, the score, the commits of a case, and a real run.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TINY = join(ROOT, 'bench/tiny');

const file = (cases, top = 'repo: { tree: repo }\npolicy: policy.yml') => `version: 1\n${top}\ncases:\n${cases}`;
const CLEAN = '  - { id: good, expect: clean, patch: a.patch }\n';
const BUG = '  - { id: bad, expect: bug, patch: b.patch, bug: { note: "Off by one.", points: ["src/a.js", "n > 1"] }, tags: [slow] }\n';

test('parseCases reads a case file and fills in the repo and the policy of the file', () => {
  const { cases } = parseCases(file(CLEAN + BUG));
  assert.deepEqual(cases.map((item) => [item.id, item.expect, item.policy, item.repo.tree, item.tags]), [['good', 'clean', 'policy.yml', 'repo', []], ['bad', 'bug', 'policy.yml', 'repo', ['slow']]]);
});

test('parseCases lets a case have a repo and a policy of its own', () => {
  const { cases } = parseCases(file('  - { id: pr-7, expect: clean, base: abc, head: def, repo: { url: "https://example.com/r.git", fetch: [refs/pull/7/head] }, policy: other.yml }\n'));
  assert.equal(cases[0].policy, 'other.yml');
  assert.equal(cases[0].repo.url, 'https://example.com/r.git');
});

test('parseCases refuses a bad case file and names each problem', () => {
  const refused = (text, pattern) => assert.throws(() => parseCases(text, 'cases.yml'), (error) => error instanceof ToolError && pattern.test(error.message), String(pattern));
  refused(file('  - { id: good, expect: clean, patch: a.patch, head: abc }\n'), /cases\[0\] must have head or patch, and not both/);
  refused(file('  - { id: good, expect: clean }\n'), /cases\[0\] must have head or patch/);
  refused(file('  - { id: bad, expect: bug, patch: b.patch }\n'), /cases\[0\]\.bug must have a note/);
  refused(file('  - { id: good, expect: clean, patch: a.patch, bug: { note: x } }\n'), /cases\[0\]\.bug is only for a case that expects a bug/);
  refused(file('  - { id: good, expect: maybe, patch: a.patch }\n'), /cases\[0\]\.expect must be clean or bug, not "maybe"/);
  refused(file(CLEAN + CLEAN), /cases\[1\]\.id is "good", which an earlier case has too/);
  refused(file('  - { id: good, expect: clean, patch: a.patch, verdict: x }\n'), /cases\[0\]\.verdict is not a key of a case/);
  refused(file(CLEAN, 'policy: policy.yml'), /cases\[0\]\.repo is missing/);
  refused(file(CLEAN, 'repo: { tree: repo }'), /cases\[0\]\.policy is missing/);
  refused(file(CLEAN, 'repo: { tree: repo, path: other }\npolicy: p.yml'), /repo must have one of tree, path and url/);
  refused(file('  - { id: good, expect: clean, head: abc }\n', 'repo: { path: clone }\npolicy: p.yml'), /cases\[0\]\.base is missing/);
  refused(file('  - { id: good, expect: clean, base: "--upload-pack=x", head: abc }\n', 'repo: { path: clone }\npolicy: p.yml'), /cases\[0\]\.base must not start with "-"/);
  refused('version: 2\ncases: []\n', /version must be 1, not 2[\s\S]*cases must be a list of one or more cases/);
  refused('cases: [', /is not valid YAML/);
});

test('selectCases picks by id, by tag and by an id with a star, and keeps the order of the file', () => {
  const { cases } = parseCases(file(CLEAN + BUG + '  - { id: good-2, expect: clean, patch: c.patch }\n'));
  const ids = (only) => selectCases(cases, only).map((item) => item.id);
  assert.deepEqual(ids([]), ['good', 'bad', 'good-2']);
  assert.deepEqual(ids(['bad']), ['bad']);
  assert.deepEqual(ids(['slow']), ['bad']);
  assert.deepEqual(ids(['good-2', 'good*']), ['good', 'good-2']);
  // A star is the only pattern: a dot matches only a dot.
  assert.throws(() => ids(['goo.']), /"goo\." names no case and no tag/);
  assert.throws(() => ids(['nothing']), (error) => error instanceof ToolError && /"nothing" names no case and no tag/.test(error.message));
});

const exhibit = (verdict, requirements, gaps = []) => ({ verdict, requirements, gaps });
const survivor = { type: 'mutation', status: 'failed', details: { survivors: [{ file: 'src/a.js', line: 3, original: 'n > 1', replacement: 'n >= 1' }] } };

test('outcome: a bug case is caught by needs_person and by inconclusive, and missed by meets_policy', () => {
  const bad = parseCases(file(BUG)).cases[0];
  const gaps = [{ type: 'mutation', status: 'failed', how_to_fix: 'Add a test.' }];
  assert.deepEqual(outcome(bad, 'needs_person', exhibit('needs_person', [survivor], gaps)), { result: 'caught', points: true, gaps: ['mutation:failed'] });
  assert.equal(outcome(bad, 'inconclusive', exhibit('inconclusive', [])).result, 'caught');
  assert.deepEqual(outcome(bad, 'meets_policy', exhibit('meets_policy', [])), { result: 'missed', points: false, gaps: [] });
  // An error is not a catch, and it never points at the bug.
  assert.deepEqual(outcome(bad, 'error', null), { result: 'error', points: false, gaps: [] });
});

test('outcome: a clean case passes only with meets_policy', () => {
  const good = parseCases(file(CLEAN)).cases[0];
  assert.deepEqual(outcome(good, 'meets_policy', exhibit('meets_policy', [])), { result: 'passed', points: null, gaps: [] });
  assert.equal(outcome(good, 'needs_person', exhibit('needs_person', [survivor])).result, 'false_alarm');
  assert.equal(outcome(good, 'inconclusive', exhibit('inconclusive', [])).result, 'false_alarm');
  assert.equal(outcome(good, 'error', null).result, 'error');
});

test('pointsAt is true only when one requirement that is not met holds every text', () => {
  const points = ['src/a.js', 'n > 1'];
  assert.equal(pointsAt(exhibit('needs_person', [survivor]), points), true);
  // The texts are there, but the requirement is met, so no gap names them.
  assert.equal(pointsAt(exhibit('needs_person', [{ ...survivor, status: 'met' }, { type: 'tests-kept', status: 'missing', details: { removed: ['t'] } }]), points), false);
  // Each text is in another requirement.
  const split = [{ type: 'mutation', status: 'failed', details: { file: 'src/a.js' } }, { type: 'probe', status: 'failed', details: { output: 'n > 1' } }];
  assert.equal(pointsAt(exhibit('needs_person', split), points), false);
  // A text in the gap of the requirement counts too.
  const inGap = exhibit('needs_person', [{ type: 'condition-pairs', status: 'missing', details: {} }], [{ type: 'condition-pairs', status: 'missing', how_to_fix: 'src/a.js:3 `n > 1` is always true.' }]);
  assert.equal(pointsAt(inGap, points), true);
  assert.equal(pointsAt(null, points), false);
});

test('gapNames gives each gap as a short name', () => {
  assert.deepEqual(gapNames(exhibit('needs_person', [], [{ type: 'mutation', status: 'failed' }, { type: 'probe', name: 'links', status: 'missing' }, { type: 'policy-change' }])), ['mutation:failed', 'probe links:missing', 'policy-change']);
  assert.deepEqual(gapNames(null), []);
});

const line = (id, expect, result, more = {}) => ({ id, expect, verdict: { caught: 'needs_person', missed: 'meets_policy', passed: 'meets_policy', false_alarm: 'needs_person', error: 'error' }[result], result, points: null, gaps: [], seconds: 1, ...more });

test('score gives the catch rate and the false alarm rate, and an error counts against both', () => {
  const totals = score([
    line('b1', 'bug', 'caught', { points: true }),
    line('b2', 'bug', 'caught', { points: false }),
    line('b3', 'bug', 'missed', { points: false }),
    line('b4', 'bug', 'error'),
    line('c1', 'clean', 'passed'),
    line('c2', 'clean', 'false_alarm', { gaps: ['mutation:failed', 'tests-kept:missing'] }),
    line('c3', 'clean', 'false_alarm', { gaps: ['mutation:failed'] }),
    line('c4', 'clean', 'error')
  ]);
  assert.equal(totals.cases, 8);
  assert.deepEqual([totals.catch_rate.k, totals.catch_rate.n, totals.catch_rate.rate], [2, 4, 0.5]);
  assert.deepEqual([totals.points_rate.k, totals.points_rate.n], [1, 3]);
  assert.deepEqual([totals.false_alarm_rate.k, totals.false_alarm_rate.n, totals.false_alarm_rate.rate], [3, 4, 0.75]);
  assert.equal(totals.errors, 2);
  assert.deepEqual(totals.gaps_on_clean, { 'mutation:failed': 2, 'tests-kept:missing': 1, 'no verdict': 1 });
  assert.equal(totals.seconds, 8);
  assert.ok(totals.catch_rate.low < 0.5 && totals.catch_rate.high > 0.5);
});

test('score gives no rate for a run with no case of a kind', () => {
  const totals = score([line('c1', 'clean', 'passed')]);
  assert.deepEqual(totals.catch_rate, { k: 0, n: 0, rate: null, low: null, high: null });
  assert.equal(totals.false_alarm_rate.rate, 0);
});

test('renderReport has one line for each case and the two rates', () => {
  const text = renderReport([line('b1', 'bug', 'caught', { points: true, gaps: ['mutation:failed'] }), line('b2', 'bug', 'missed', { points: false }), line('c1', 'clean', 'false_alarm', { gaps: ['tests-kept:missing'] })], { title: 'Bench', wallSeconds: 2 });
  assert.match(text, /^Bench: 3 cases\n/);
  assert.match(text, /^caught +bug +b1 +needs_person +1\.0 s +mutation:failed; points at the bug$/m);
  assert.match(text, /^MISSED +bug +b2 +meets_policy +1\.0 s$/m);
  assert.match(text, /^FALSE ALARM +clean +c1 +needs_person +1\.0 s +tests-kept:missing$/m);
  assert.match(text, /^Catch rate: 1 of 2 cases with a bug \(0\.50, 95% interval 0\.01 to 0\.99\)$/m);
  assert.match(text, /^False alarm rate: 1 of 1 clean cases \(1\.00, 95% interval 0\.0[23] to 1\.00\)$/m);
  assert.match(text, /^Gaps on clean cases: tests-kept:missing \(1\)$/m);
  // With no clean case, it says so and gives no rate.
  assert.match(renderReport([line('b1', 'bug', 'caught')]), /^False alarm rate: no clean cases in this run$/m);
});

// A folder with a small repo as plain files, a policy, and patches: one that applies and one
// that does not.
function caseFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-bench-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'repo'));
  writeFileSync(join(dir, 'repo/a.txt'), 'one\ntwo\n');
  writeFileSync(join(dir, 'policy.yml'), 'version: 3\n');
  writeFileSync(join(dir, 'other.yml'), 'version: 3\ndefault: { risk: low, needs: [] }\n');
  writeFileSync(join(dir, 'good.patch'), 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n');
  writeFileSync(join(dir, 'stale.patch'), 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n one\n-four\n+five\n');
  const home = join(dir, 'home');
  mkdirSync(home);
  const env = gitEnv(home);
  const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim();
  return { dir, env, git, work: join(dir, 'work') };
}

test('prepareCase puts the policy in both commits, so the change is the patch alone', async (t) => {
  const { dir, env, git, work } = caseFolder(t);
  const item = parseCases(file('  - { id: good, expect: clean, patch: good.patch, branch: fix/two }\n')).cases[0];
  const made = await prepareCase(item, { caseDir: dir, dir: join(work, 'cases/good'), work, env });
  assert.equal(git(made.repo, 'show', `${made.base}:${BENCH_POLICY}`), 'version: 3');
  assert.equal(git(made.repo, 'show', `${made.head}:${BENCH_POLICY}`), 'version: 3');
  assert.equal(git(made.repo, 'diff', '--name-only', `${made.base}...${made.head}`), 'a.txt');
  assert.equal(git(made.repo, 'show', `${made.head}:a.txt`), 'one\nthree');
  assert.equal(git(made.repo, 'rev-parse', 'refs/heads/fix/two'), made.head);
  // The same case gives the same commits again, and another policy gives other commits.
  const again = await prepareCase(item, { caseDir: dir, dir: join(work, 'cases/again'), work, env });
  assert.deepEqual([again.base, again.head], [made.base, made.head]);
  const other = await prepareCase(item, { caseDir: dir, dir: join(work, 'cases/other'), work, env, policyFile: join(dir, 'other.yml') });
  assert.notEqual(other.base, made.base);
  assert.match(git(other.repo, 'show', `${other.base}:${BENCH_POLICY}`), /risk: low/);
});

test('prepareCase refuses a patch that does not apply, and a patch that is not there', async (t) => {
  const { dir, env, work } = caseFolder(t);
  const prepare = (patch) => prepareCase(parseCases(file(`  - { id: c, expect: clean, patch: ${patch} }\n`)).cases[0], { caseDir: dir, dir: join(work, 'cases/c'), work, env });
  await assert.rejects(prepare('stale.patch'), (error) => error instanceof ToolError && /case c: the patch stale\.patch does not apply/.test(error.message));
  await assert.rejects(prepare('none.patch'), (error) => error instanceof ToolError && /none\.patch is not there/.test(error.message));
});

test('prepareCase with a head takes the merge base, and never writes to the repo it clones', async (t) => {
  const { dir, env, git, work } = caseFolder(t);
  // main: start, then late. The branch leaves main at start.
  const source = join(dir, 'clone');
  mkdirSync(source);
  const commit = (name, text, message) => {
    writeFileSync(join(source, name), text);
    git(source, 'add', '-A');
    git(source, '-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '-q', '-m', message);
    return git(source, 'rev-parse', 'HEAD');
  };
  git(source, 'init', '-q', '-b', 'main');
  const start = commit('a.txt', 'one\n', 'start');
  git(source, 'checkout', '-q', '-b', 'change');
  const head = commit('b.txt', 'new\n', 'change');
  git(source, 'checkout', '-q', 'main');
  const late = commit('c.txt', 'late\n', 'late');
  const refsBefore = git(source, 'for-each-ref');
  const item = parseCases(file(`  - { id: pr, expect: clean, base: ${late}, head: ${head} }\n`, 'repo: { path: clone }\npolicy: policy.yml')).cases[0];
  const made = await prepareCase(item, { caseDir: dir, dir: join(work, 'cases/pr'), work, env });
  assert.equal(made.source_base, start);
  // c.txt came to main after the branch left it, so it is no part of the change.
  assert.equal(git(made.repo, 'diff', '--name-only', `${made.base}...${made.head}`), 'b.txt');
  assert.equal(git(source, 'for-each-ref'), refsBefore);
  assert.equal(git(source, 'status', '--porcelain'), '');
  // A commit that the repo does not have is refused.
  const gone = parseCases(file('  - { id: gone, expect: clean, base: main, head: "0123456789012345678901234567890123456789" }\n', 'repo: { path: clone }\npolicy: policy.yml')).cases[0];
  await assert.rejects(prepareCase(gone, { caseDir: dir, dir: join(work, 'cases/gone'), work, env }), (error) => error instanceof ToolError && /case gone: 0123456789012345678901234567890123456789 is not a commit in its repo/.test(error.message));
});

test('every patch of the tiny cases applies on the tiny repo', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-bench-tiny-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'home'));
  const { cases } = parseCases(readFileSync(join(TINY, 'cases.yml'), 'utf8'));
  assert.ok(cases.some((item) => item.expect === 'clean') && cases.some((item) => item.expect === 'bug'));
  for (const item of cases) await prepareCase(item, { caseDir: TINY, dir: join(dir, 'cases', item.id), work: dir, env: gitEnv(join(dir, 'home')) });
});

test('Exhibit and the tests it runs read the git config of the home folder, and get no GIT_ variable of the bench', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-bench-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gitconfig'), '[bench]\n\tprobe = from-home\n');
  // In place of Exhibit: a script that writes, as the exhibit, what git and the env give it.
  const fake = join(dir, 'fake-exhibit.js');
  writeFileSync(fake, `
    const { execFileSync } = require('node:child_process');
    const { mkdirSync, writeFileSync } = require('node:fs');
    const read = (key) => { try { return execFileSync('git', ['config', '--global', '--get', key], { encoding: 'utf8' }).trim(); } catch { return null; } };
    mkdirSync('.exhibit', { recursive: true });
    writeFileSync('.exhibit/evidence.json', JSON.stringify({ verdict: 'meets_policy', gaps: [], probe: read('bench.probe'), git_dir: process.env.GIT_DIR ?? null, config_global: process.env.GIT_CONFIG_GLOBAL ?? null }));
  `);
  const item = parseCases(readFileSync(join(TINY, 'cases.yml'), 'utf8')).cases.find((one) => one.id === 'clean-docs');
  const out = join(dir, 'out');
  // The bench itself may run with a GIT_DIR, as in a git hook. It must not reach Exhibit.
  const env = { PATH: process.env.PATH, HOME: home, GIT_DIR: join(dir, 'no-such-repo') };
  const line = await runCase(item, { caseDir: TINY, work: dir, out, exhibit: [process.execPath, fake], env });
  assert.equal(line.verdict, 'meets_policy');
  const seen = JSON.parse(readFileSync(join(out, 'clean-docs/evidence.json'), 'utf8'));
  assert.deepEqual([seen.probe, seen.config_global], ['from-home', null]);
  assert.equal(seen.git_dir, null);
});

test('a real run on the tiny repo passes a clean case, catches a bug and points at it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-bench-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'home'));
  let stdout = '';
  const io = { cwd: dir, env: gitEnv(join(dir, 'home')), stdout: { write: (text) => { stdout += text; } }, stderr: { write: () => {} } };
  await bench(['--json', '--jobs', '3', 'clean-refactor', 'bug-wrong-unit', 'bug-agreed-wrong-answer'], io);
  const run = JSON.parse(stdout);
  assert.deepEqual(run.results.map((item) => [item.id, item.verdict, item.result, item.points]), [
    ['clean-refactor', 'meets_policy', 'passed', null],
    ['bug-wrong-unit', 'needs_person', 'caught', true],
    // No check of Exhibit can see this bug today: the tests agree with the wrong answer.
    ['bug-agreed-wrong-answer', 'meets_policy', 'missed', false]
  ]);
  assert.deepEqual([run.score.catch_rate.k, run.score.catch_rate.n, run.score.false_alarm_rate.k, run.score.false_alarm_rate.n], [1, 2, 0, 1]);
  // Each case leaves its exhibit and its summary for a person to read.
  assert.equal(JSON.parse(readFileSync(join(dir, '.exhibit/bench/out/bug-wrong-unit/evidence.json'), 'utf8')).verdict, 'needs_person');
  assert.match(readFileSync(join(dir, '.exhibit/bench/out/bug-wrong-unit/summary.md'), 'utf8'), /30 \* 1000/);
});

test('a second run of the bench reads every test run from the test cache, and gives the same results', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-bench-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'home'));
  const run = async (...more) => {
    let stdout = '';
    await bench(['--json', '--jobs', '2', 'clean-fix', 'bug-removes-test', ...more], { cwd: dir, env: gitEnv(join(dir, 'home')), stdout: { write: (text) => { stdout += text; } }, stderr: { write: () => {} } });
    return JSON.parse(stdout).results;
  };
  const shown = (results) => results.map((item) => [item.id, item.verdict, item.result, item.gaps]);
  const first = await run();
  assert.deepEqual(first.map((item) => item.from_cache), [false, false]);
  const second = await run();
  assert.deepEqual(second.map((item) => item.from_cache), [true, true]);
  // clean-fix: the base, the head, and the base with its test file twice. bug-removes-test: two.
  assert.deepEqual(second.map((item) => item.test_runs), [{ read: 4, kept: 0 }, { read: 2, kept: 0 }]);
  assert.deepEqual(shown(second), shown(first));
  assert.deepEqual(shown(first), [['clean-fix', 'meets_policy', 'passed', []], ['bug-removes-test', 'needs_person', 'caught', ['tests-kept:missing', 'mutation:failed']]]);
  // The control: with --no-cache, nothing is read from the cache that is there.
  const plain = await run('--no-cache');
  assert.deepEqual(plain.map((item) => [item.from_cache, item.test_runs]), [[undefined, undefined], [undefined, undefined]]);
  assert.deepEqual(shown(plain), shown(first));
  await assert.rejects(run('--no-cache', '--test-cache', 'x'), /--no-cache and --test-cache do not go together/);
});

test('the bench refuses a case name that is not in the file, and a bad --jobs', async () => {
  const io = { cwd: ROOT, env: process.env, stdout: { write: () => {} }, stderr: { write: () => {} } };
  await assert.rejects(bench(['no-such-case'], io), (error) => error instanceof ToolError && /"no-such-case" names no case/.test(error.message));
  await assert.rejects(bench(['--jobs', '0'], io), /--jobs must be a whole number of 1 or more/);
  // --list runs nothing and names each case.
  let listed = '';
  await bench(['--list', 'clean-docs'], { ...io, stdout: { write: (text) => { listed += text; } } });
  assert.match(listed, /^clean {2}clean-docs /);
});

test('a case can name a stored exhibit, and storedCase scores it with no run', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-bench-stored-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'passed.json'), JSON.stringify({ verdict: 'meets_policy', requirements: [], gaps: [] }));
  writeFileSync(join(dir, 'stopped.json'), JSON.stringify({ verdict: 'needs_person', requirements: [survivor], gaps: [{ type: 'mutation', status: 'failed' }] }));
  writeFileSync(join(dir, 'other.json'), JSON.stringify({ hello: 1 }));
  const { cases } = parseCases(file('  - { id: a, expect: clean, patch: a.patch, exhibit: passed.json }\n  - { id: b, expect: clean, patch: a.patch, exhibit: stopped.json }\n  - { id: c, expect: clean, patch: a.patch, exhibit: other.json }\n  - { id: d, expect: clean, patch: a.patch, exhibit: none.json }\n'));
  assert.deepEqual(await storedCase(cases[0], { caseDir: dir }), { id: 'a', expect: 'clean', verdict: 'meets_policy', result: 'passed', points: null, gaps: [], seconds: null, stored: true });
  assert.deepEqual(await storedCase(cases[1], { caseDir: dir }), { id: 'b', expect: 'clean', verdict: 'needs_person', result: 'false_alarm', points: null, gaps: ['mutation:failed'], seconds: null, stored: true });
  await assert.rejects(storedCase(cases[2], { caseDir: dir }), (error) => error instanceof ToolError && /case c: .*other\.json is not an exhibit/.test(error.message));
  await assert.rejects(storedCase(cases[3], { caseDir: dir }), (error) => error instanceof ToolError && /case d: cannot read the stored exhibit/.test(error.message));
  assert.throws(() => parseCases(file('  - { id: a, expect: clean, patch: a.patch, exhibit: 3 }\n')), /cases\[0\]\.exhibit must be text/);
});

test('--stored scores the stored exhibits of the Building58 night, and refuses a file with none', async () => {
  let stdout = '';
  const io = { cwd: ROOT, env: process.env, stdout: { write: (text) => { stdout += text; } }, stderr: { write: () => {} } };
  await bench(['--cases', 'bench/building58/cases.yml', '--stored', '--json'], io);
  const run = JSON.parse(stdout);
  assert.deepEqual(run.results.map((item) => [item.id, item.result]), [['pr-2463', 'false_alarm'], ['pr-2464', 'false_alarm'], ['pr-2466', 'false_alarm'], ['pr-2468', 'false_alarm'], ['pr-2469', 'passed'], ['pr-2471', 'false_alarm'], ['pr-2472', 'false_alarm']]);
  assert.deepEqual([run.score.false_alarm_rate.k, run.score.false_alarm_rate.n, run.score.catch_rate.n], [6, 7, 0]);
  assert.equal(run.score.gaps_on_clean['mutation:failed'], 5);
  // The text report says that nothing ran, and how many cases it left out.
  stdout = '';
  await bench(['--cases', 'bench/building58/cases.yml', '--stored'], io);
  assert.match(stdout, /^FALSE ALARM {2}clean {2}pr-2468 {2}needs_person {4}stored {2}mutation:failed$/m);
  assert.match(stdout, /^Nothing ran: each line is the exhibit that a real run stored\.\nLeft out: 12 cases have no stored exhibit\.\n$/m);
  // The tiny cases have no stored exhibit.
  await assert.rejects(bench(['--stored'], io), (error) => error instanceof ToolError && /no case of this run names a stored exhibit/.test(error.message));
});

test('the Building58 case file is valid: 7 clean PRs with a stored exhibit, and 12 cases with a bug', () => {
  const { cases } = parseCases(readFileSync(join(ROOT, 'bench/building58/cases.yml'), 'utf8'));
  assert.equal(cases.filter((item) => item.expect === 'clean' && item.exhibit !== undefined).length, 7);
  assert.equal(cases.filter((item) => item.expect === 'bug').length, 12);
  for (const item of cases) {
    // Each file that a case names is there, and each stored exhibit is for the commits of its case.
    for (const path of [item.policy, item.patch, item.exhibit].filter((name) => name !== undefined)) assert.ok(readFileSync(join(ROOT, 'bench/building58', path), 'utf8').length > 0, path);
    if (item.exhibit === undefined) continue;
    const stored = JSON.parse(readFileSync(join(ROOT, 'bench/building58', item.exhibit), 'utf8'));
    assert.deepEqual([stored.base, stored.head, `pr-${stored.pr}`], [item.base, item.head, item.id]);
  }
});

test('--prepare builds the commits of a case and runs no check', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-bench-prepare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'home'));
  let stdout = '';
  await bench(['--prepare', 'clean-fix', 'clean-docs'], { cwd: dir, env: gitEnv(join(dir, 'home')), stdout: { write: (text) => { stdout += text; } }, stderr: { write: () => {} } });
  assert.match(stdout, /^clean-fix: base [0-9a-f]{7} \(from [0-9a-f]{7}\), head [0-9a-f]{7}, branch fix\/empty-order-shipping, 2 changed files\nclean-docs: base [0-9a-f]{7} \(from [0-9a-f]{7}\), head [0-9a-f]{7}, branch bench\/clean-docs, 1 changed file\n$/);
  // No check ran, so there is no exhibit and no results file.
  assert.throws(() => readFileSync(join(dir, '.exhibit/bench/out/results.json')), /ENOENT/);
  assert.throws(() => readFileSync(join(dir, '.exhibit/bench/work/cases/clean-fix/repo/.exhibit/evidence.json')), /ENOENT/);
});
