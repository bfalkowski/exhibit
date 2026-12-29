import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExhibit, currentEnvironment, EXIT_CODES, renderSummary } from '../src/check.ts';
import { checkExhibit } from '../src/exhibit-schema.ts';
import { testsBeforeAfter } from '../src/test-runs.ts';

const SETTINGS = { fix_signals: ['label:bug', 'title:fix', 'branch:fix/'] };
const policyWith = (needs, kinds = {}) => ({ settings: SETTINGS, kinds, default: { risk: 'medium', needs } });

const met = async () => ({ status: 'met', details: {} });
const ALL_MET = { 'tests-before-after': met, 'failing-before': met, probe: met, mutation: met };

function input(policy, files = ['src/app.js'], extra = {}) {
  return {
    policy,
    policyFile: { path: 'evidence.yml', sha256: 'a'.repeat(64) },
    files,
    pr: { title: '', labels: [], branch: 'task/x' },
    signalsFrom: 'branch',
    repo: 'owner/name',
    prNumber: null,
    base: '1'.repeat(40),
    head: '2'.repeat(40),
    ...extra
  };
}

const options = (collectors) => ({ collectors, environment: { node: '20.x', os: 'linux' }, now: () => new Date('2026-11-19T10:00:00Z'), clock: () => 0 });

test('every requirement met gives meets_policy and exit 0', async () => {
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after', { probe: { name: 'p', run: 'x' } }])), options(ALL_MET));
  assert.equal(exhibit.verdict, 'meets_policy');
  assert.deepEqual(exhibit.gaps, []);
  assert.equal(EXIT_CODES[exhibit.verdict], 0);
  assert.deepEqual(checkExhibit(exhibit), []);
});

test('the environment names the Bun version without its patch number, and an exhibit made on Node still passes the schema', async () => {
  const environment = currentEnvironment();
  assert.deepEqual(environment, { bun: `${process.versions.bun.split('.').slice(0, 2).join('.')}.x`, os: process.platform });
  assert.match(environment.bun, /^\d+\.\d+\.x$/);
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after'])), { ...options(ALL_MET), environment });
  assert.deepEqual(exhibit.environment, environment);
  assert.deepEqual(checkExhibit(exhibit), []);
  // Stored exhibits from before the move to Bun name Node, and backtest still reads them.
  assert.deepEqual(checkExhibit({ ...exhibit, environment: { node: '20.x', os: 'linux' } }), []);
  assert.notDeepEqual(checkExhibit({ ...exhibit, environment: { os: 'linux' } }), []);
  assert.notDeepEqual(checkExhibit({ ...exhibit, environment: { bun: '1.4.x', node: '20.x', os: 'linux' } }), []);
});

test('a skipped requirement gives needs_person, not meets_policy', async () => {
  const collectors = { ...ALL_MET, probe: async () => ({ status: 'skipped', details: {}, how_to_fix: 'Run it.' }) };
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after', { probe: { name: 'p', run: 'x' } }])), options(collectors));
  assert.equal(exhibit.verdict, 'needs_person');
  assert.equal(EXIT_CODES[exhibit.verdict], 1);
  assert.deepEqual(exhibit.gaps, [{ type: 'probe', name: 'p', status: 'skipped', how_to_fix: 'Run it.' }]);
});

test('gaps that are all unknown give inconclusive and exit 1, and one gap of another status gives needs_person', async () => {
  const unknown = async () => ({ status: 'unknown', details: {}, how_to_fix: 'Fix the base.' });
  const needs = ['tests-before-after', { probe: { name: 'p', run: 'x' } }];
  const run = (collectors, files = undefined) => buildExhibit(input(policyWith(needs), files), options(collectors) as object);
  const only = await run({ ...ALL_MET, 'tests-before-after': unknown });
  assert.equal(only.verdict, 'inconclusive');
  assert.equal(EXIT_CODES[only.verdict], 1);
  assert.deepEqual(only.gaps, [{ type: 'tests-before-after', status: 'unknown', how_to_fix: 'Fix the base.' }]);
  assert.deepEqual(checkExhibit(only), []);
  // An unknown requirement never gives meets_policy, and with no gap there is nothing unknown.
  assert.equal((await run(ALL_MET)).verdict, 'meets_policy');
  // A missing requirement beside it: a person must look.
  const missing = async () => ({ status: 'missing', details: {}, how_to_fix: 'Run it.' });
  const mixed = await run({ ...ALL_MET, 'tests-before-after': unknown, probe: missing });
  assert.equal(mixed.verdict, 'needs_person');
  // A change to the policy file is a gap of another status too.
  const policyChange = await run({ ...ALL_MET, 'tests-before-after': unknown }, ['evidence.yml']);
  assert.equal(policyChange.verdict, 'needs_person');
  // An error wins over unknown.
  const failing = async () => { throw new Error('boom'); };
  const error = await run({ ...ALL_MET, 'tests-before-after': unknown, probe: failing });
  assert.equal(error.verdict, 'error');
  // The schema refuses a verdict or a status that Exhibit does not have.
  assert.notDeepEqual(checkExhibit({ ...only, verdict: 'maybe' }), []);
  assert.notDeepEqual(checkExhibit({ ...only, gaps: [{ ...only.gaps[0], status: 'maybe' }] }), []);
});

test('a person path or a size that needs a person gives needs_person with every requirement met', async () => {
  const policy = { ...policyWith(['tests-before-after']), person_paths: ['.github/workflows/**'], size: { tiers: [{ over: 500, person: true }] } };
  const run = (files: string[], lines: [string, number][]) => buildExhibit(input(policy, files, { lines: new Map(lines) }), options(ALL_MET) as object);

  const path = await run(['.github/workflows/ci.yml', 'src/app.js'], [['.github/workflows/ci.yml', 2], ['src/app.js', 3]]);
  assert.equal(path.verdict, 'needs_person');
  assert.deepEqual(path.requirements.map((item) => item.status), ['met']);
  assert.deepEqual(path.gaps.map((gap) => [gap.type, gap.status]), [['person-path', 'missing']]);
  assert.match(path.gaps[0].how_to_fix, /^This change touches a path that evidence\.yml says always needs a person \(person_paths\), whatever the evidence says: \.github\/workflows\/ci\.yml\. /);
  assert.deepEqual([path.classification.changed_lines, path.classification.size_tiers, path.classification.person_paths], [5, [], ['.github/workflows/ci.yml']]);
  assert.deepEqual(checkExhibit(path), []);

  const big = await run(['src/app.js'], [['src/app.js', 501]]);
  assert.equal(big.verdict, 'needs_person');
  assert.deepEqual(big.gaps.map((gap) => [gap.type, gap.status]), [['size', 'missing']]);
  assert.match(big.gaps[0].how_to_fix, /^This change has 501 changed lines, and evidence\.yml says a change with more than 500 always needs a person/);
  assert.match(renderSummary(big), /^- Changed lines: 501\. More than 500, so the policy's rules for that size apply\.$/m);
  assert.deepEqual(checkExhibit(big), []);
  // The exhibit does not hold the fields that are only for the verdict code.
  assert.equal('size_person' in big.classification, false);

  // 500 lines and no person path: nothing stops meets_policy.
  const fine = await run(['src/app.js'], [['src/app.js', 500]]);
  assert.equal(fine.verdict, 'meets_policy');
  assert.deepEqual(fine.gaps, []);
  assert.match(renderSummary(fine), /^- Changed lines: 500\.$/m);
});

test('a collector that throws gives verdict error and exit 2, never meets_policy', async () => {
  const collectors = { ...ALL_MET, 'tests-before-after': async () => { throw new Error('disk on fire'); } };
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after'])), options(collectors));
  assert.equal(exhibit.verdict, 'error');
  assert.equal(EXIT_CODES[exhibit.verdict], 2);
  assert.equal(exhibit.requirements[0].status, 'error');
  assert.match(exhibit.gaps[0].how_to_fix, /disk on fire/);
  assert.deepEqual(checkExhibit(exhibit), []);
});

test('a collector that gives back no valid status is an error too', async () => {
  const collectors = { ...ALL_MET, 'tests-before-after': async () => ({ status: 'great' }) };
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after'])), options(collectors));
  assert.equal(exhibit.verdict, 'error');
});

test('an error wins over a missing requirement', async () => {
  const collectors = { ...ALL_MET, 'tests-before-after': async () => ({ status: 'missing', details: {} }), mutation: async () => ({ status: 'error', details: {} }) };
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after', { mutation: { min: 0.5 } }])), options(collectors));
  assert.equal(exhibit.verdict, 'error');
});

test('a change to evidence.yml gives needs_person, with a gap that says why', async () => {
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after']), ['evidence.yml']), options(ALL_MET));
  assert.equal(exhibit.verdict, 'needs_person');
  assert.equal(exhibit.gaps.length, 1);
  assert.equal(exhibit.gaps[0].type, 'policy-change');
  assert.match(exhibit.gaps[0].how_to_fix, /evidence\.yml/);
});

test('with no test command in the policy, the built-in test collectors say missing', async () => {
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after', 'failing-before'])), { ...options(undefined), collectors: undefined });
  assert.equal(exhibit.verdict, 'needs_person');
  assert.deepEqual(exhibit.requirements.map((item) => item.status), ['missing', 'missing']);
  assert.match(exhibit.gaps[0].how_to_fix, /settings\.test_command/);
  assert.match(exhibit.gaps[1].how_to_fix, /settings\.test_command/);
});

test('the tests run once, however many collectors ask, and flaky tests from collectors are listed', async () => {
  let runs = 0;
  const runTests = async () => {
    runs += 1;
    return { base: new Map([['t > a', 'passed']]), head: new Map([['t > a', 'passed'], ['t > b', 'flaky']]) };
  };
  const reuse = async (requirement, context) => {
    await context.testRuns();
    return { status: 'met', details: {}, flaky_tests: ['t > z'] };
  };
  const collectors = { ...ALL_MET, 'tests-before-after': testsBeforeAfter, 'failing-before': reuse };
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after', 'failing-before'])), { ...options(collectors), runTests });
  assert.equal(runs, 1);
  assert.deepEqual(exhibit.requirements.map((item) => item.status), ['met', 'met']);
  assert.deepEqual(exhibit.flaky_tests, ['t > b', 't > z']);
});

test('a head where no test passes, only skipped or flaky ones, gives missing', async () => {
  const runTests = async () => ({ base: new Map([['t > a', 'passed']]), head: new Map([['t > a', 'skipped'], ['t > b', 'flaky']]) });
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after'])), { ...options({ ...ALL_MET, 'tests-before-after': testsBeforeAfter }), runTests });
  assert.equal(exhibit.requirements[0].status, 'missing');
  assert.deepEqual(exhibit.requirements[0].details.head, { passed: 0, failed: 0, skipped: 1, flaky: 1 });
  assert.match(exhibit.gaps[0].how_to_fix, /no test passed there/);
  assert.equal(exhibit.verdict, 'needs_person');
});

test('no matching kind and no default gives needs_person', async () => {
  const exhibit = await buildExhibit(input({ settings: SETTINGS, kinds: {} }), options(ALL_MET));
  assert.equal(exhibit.verdict, 'needs_person');
  assert.equal(exhibit.gaps[0].type, 'no-rule');
});

test('a kind that needs nothing gives meets_policy', async () => {
  const kinds = { notes: { match: ['notes/**'], risk: 'low', needs: [], merge_without_reading: 'allowed' } };
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after'], kinds), ['notes/a.md']), options(ALL_MET));
  assert.equal(exhibit.verdict, 'meets_policy');
  assert.deepEqual(exhibit.requirements, []);
});

test('checks_by_author counts the requirements of each author', async () => {
  const exhibit = await buildExhibit(input(policyWith(['tests-before-after', { probe: { name: 'h', run: 'x', author: 'hidden' } }])), options(ALL_MET));
  assert.deepEqual(exhibit.checks_by_author, { builder: 1, hidden: 1 });
});

test('the summary lists each gap with how to fix it, and says when only the branch was known', async () => {
  const skipped = async () => ({ status: 'skipped', details: {}, how_to_fix: 'Judge the tests.' });
  const exhibit = await buildExhibit(input(policyWith([{ mutation: { min: 0.7 } }]), ['evidence.yml']), options({ ...ALL_MET, mutation: skipped }));
  const summary = renderSummary(exhibit);
  assert.match(summary, /needs_person/);
  assert.match(summary, /exit code 1/);
  assert.match(summary, /mutation: skipped\. /);
  assert.match(summary, /policy-change/);
  assert.match(summary, /only the branch name/i);
  assert.match(summary, /--pr/);
});

test('the summary does not speak of default rules when the policy has none', async () => {
  const exhibit = await buildExhibit(input({ settings: SETTINGS, kinds: {} }), options(ALL_MET));
  const summary = renderSummary(exhibit);
  assert.match(summary, /has no default, so no rule covers this change/);
  assert.doesNotMatch(summary, /default rules apply/);
});
