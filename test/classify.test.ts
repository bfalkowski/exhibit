import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyChange, matchesGlob } from '../src/classify.ts';

// A policy shaped as readPolicy returns it: kinds filled in, bare names for bare items.
const POLICY = {
  version: 3,
  settings: { fix_signals: ['label:bug', 'title:fix', 'branch:fix/'] },
  kinds: {
    'relay-core': {
      match: ['relay/supervisor.js', 'relay/session-host.js'],
      risk: 'high',
      needs: ['tests-before-after', { 'failing-before': { when: ['fix', 'feature'] } }, { mutation: { min: 0.85 } }],
      merge_without_reading: 'never'
    },
    manual: {
      match: ['docs/manual/**'],
      risk: 'low',
      needs: [{ probe: { name: 'link-check', run: 'npm run check-links' } }],
      merge_without_reading: 'allowed'
    },
    notes: {
      match: ['notes/*.md'],
      risk: 'low',
      needs: [],
      merge_without_reading: 'allowed'
    }
  },
  default: { risk: 'medium', needs: ['tests-before-after', { mutation: { min: 0.7 } }] }
};

const NOT_FIX = { title: 'Add a page', labels: [], branch: 'task/page' };
const types = (result) => result.requirements.map((item) => item.type);

test('a change that matches one kind gets that kind, its risk and its needs', () => {
  const result = classifyChange(POLICY, ['docs/manual/install.md'], NOT_FIX);
  assert.deepEqual(result.classification.kinds, ['manual']);
  assert.equal(result.classification.risk, 'low');
  assert.equal(result.classification.merge_without_reading, 'allowed');
  assert.deepEqual(result.requirements, [
    { type: 'probe', params: { name: 'link-check', run: 'npm run check-links' }, author: 'builder', kinds: ['manual'] }
  ]);
});

test('a change that matches two kinds gets the union of their needs and the highest risk', () => {
  const result = classifyChange(POLICY, ['docs/manual/install.md', 'relay/supervisor.js'], NOT_FIX);
  assert.deepEqual(result.classification.kinds, ['manual', 'relay-core']);
  assert.equal(result.classification.risk, 'high');
  // failing-before stays, marked not needed: this change is neither a fix nor a feature.
  assert.deepEqual(types(result), ['probe', 'tests-before-after', 'failing-before', 'mutation']);
  assert.match(result.requirements[2].not_needed, /only on a fix or a feature/);
  assert.equal(result.requirements[1].not_needed, undefined);
});

test('the same need from two kinds is one requirement that names both kinds', () => {
  const policy = { ...POLICY, kinds: { a: { match: ['a/**'], risk: 'low', needs: ['tests-before-after'] }, b: { match: ['b/**'], risk: 'medium', needs: ['tests-before-after'] } } };
  const result = classifyChange(policy, ['b/x.js', 'a/x.js'], NOT_FIX);
  assert.deepEqual(result.requirements, [{ type: 'tests-before-after', params: {}, author: 'builder', kinds: ['a', 'b'] }]);
  assert.equal(result.classification.risk, 'medium');
});

test('a change that matches no kind uses default', () => {
  const result = classifyChange(POLICY, ['src/app.js'], NOT_FIX);
  assert.deepEqual(result.classification.kinds, []);
  assert.equal(result.classification.used_default, true);
  assert.equal(result.classification.risk, 'medium');
  assert.equal(result.classification.merge_without_reading, 'never');
  assert.deepEqual(types(result), ['tests-before-after', 'mutation']);
  assert.deepEqual(result.requirements[1].kinds, ['default']);
});

test('a file that matches no kind sends nothing to default when another file matches a kind', () => {
  const result = classifyChange(POLICY, ['src/app.js', 'docs/manual/a.md'], NOT_FIX);
  assert.deepEqual(result.classification.kinds, ['manual']);
  assert.equal(result.classification.used_default, false);
});

test('merge_without_reading is allowed only when every matched kind allows it', () => {
  assert.equal(classifyChange(POLICY, ['docs/manual/a.md', 'notes/n.md'], NOT_FIX).classification.merge_without_reading, 'allowed');
  assert.equal(classifyChange(POLICY, ['docs/manual/a.md', 'relay/supervisor.js'], NOT_FIX).classification.merge_without_reading, 'never');
  // A kind that does not say is not a kind that allows it.
  const policy = { ...POLICY, kinds: { ...POLICY.kinds, quiet: { match: ['quiet/**'], risk: 'low', needs: [] } } };
  assert.equal(classifyChange(policy, ['docs/manual/a.md', 'quiet/q.js'], NOT_FIX).classification.merge_without_reading, 'never');
});

test('failing-before with when is needed only for a change of that kind, fix or feature', () => {
  const fix = classifyChange(POLICY, ['relay/supervisor.js'], { title: 'Fix the restart', labels: [], branch: 'x' });
  assert.equal(fix.classification.fix, true);
  assert.equal(fix.classification.fix_signal, 'title:fix');
  assert.deepEqual(types(fix), ['tests-before-after', 'failing-before', 'mutation']);
  assert.deepEqual(fix.requirements[1].params, { when: ['fix', 'feature'] });

  const feature = classifyChange(POLICY, ['relay/supervisor.js'], { title: 'Add restart', labels: ['Feature'], branch: 'x' });
  assert.equal(feature.classification.feature, true);
  // The label rule matches in any case, and the signal names the rule.
  assert.equal(feature.classification.feature_signal, 'label:feature');
  assert.equal(fix.classification.feature_signal, null);
  assert.deepEqual(types(feature), ['tests-before-after', 'failing-before', 'mutation']);
  assert.equal(fix.requirements[1].not_needed, undefined);
  assert.equal(feature.requirements[1].not_needed, undefined);
});

test('settings.feature_labels names the labels that mark a feature, in place of the label feature', () => {
  const policy = { ...POLICY, settings: { ...POLICY.settings, feature_labels: ['kind:feature', 'enhancement'] } };
  const labeled = (labels, rules: typeof POLICY = policy) => classifyChange(rules, ['relay/supervisor.js'], { title: 'Add restart', labels, branch: 'x' });
  // The label matches in any case, and the signal names it as the policy writes it.
  const feature = labeled(['Kind:Feature']);
  assert.equal(feature.classification.feature, true);
  assert.equal(feature.classification.feature_signal, 'label:kind:feature');
  assert.equal(feature.requirements.find((item) => item.type === 'failing-before').not_needed, undefined);
  // With two of them, the first in the policy's list is the signal.
  assert.equal(labeled(['enhancement', 'kind:feature']).classification.feature_signal, 'label:kind:feature');
  assert.equal(labeled(['enhancement']).classification.feature_signal, 'label:enhancement');
  // A label that the policy does not name marks no feature, and with a list, the label feature is
  // one of those.
  const other = labeled(['kind:bug', 'feature']);
  assert.equal(other.classification.feature, false);
  assert.equal(other.classification.feature_signal, null);
  assert.match(other.requirements.find((item) => item.type === 'failing-before').not_needed, /not needed/);
  // The policy with no list keeps the one label feature, and does not take kind:feature.
  assert.equal(labeled(['kind:feature'], POLICY).classification.feature, false);
  assert.equal(labeled(['feature'], POLICY).classification.feature_signal, 'label:feature');
});

test('a change that adds a file under a source path is a feature, with no label', () => {
  const policy = { ...POLICY, settings: { ...POLICY.settings, source_paths: ['relay/**', 'lib/*.js'] } };
  const added = classifyChange(policy, ['relay/new.js', 'relay/supervisor.js'], NOT_FIX, 'evidence.yml', ['relay/new.js']);
  assert.equal(added.classification.feature, true);
  assert.equal(added.classification.feature_signal, 'added:relay/new.js');
  assert.equal(added.requirements.find((item) => item.type === 'failing-before').not_needed, undefined);
  // A file that only changes is no feature, and neither is a new file outside the source paths.
  assert.equal(classifyChange(policy, ['relay/supervisor.js'], NOT_FIX, 'evidence.yml', []).classification.feature, false);
  assert.equal(classifyChange(policy, ['docs/manual/new.md'], NOT_FIX, 'evidence.yml', ['docs/manual/new.md']).classification.feature, false);
  // A glob matches the whole path, as for kinds: lib/*.js does not reach into lib/deep/.
  assert.equal(classifyChange(policy, ['lib/deep/x.js'], NOT_FIX, 'evidence.yml', ['lib/deep/x.js']).classification.feature, false);
  assert.equal(classifyChange(policy, ['lib/x.js'], NOT_FIX, 'evidence.yml', ['lib/x.js']).classification.feature, true);
  // With no source_paths, a new file is never a feature.
  assert.equal(classifyChange(POLICY, ['relay/new.js'], NOT_FIX, 'evidence.yml', ['relay/new.js']).classification.feature, false);
  // The signal names the first added path, in path order, that a source glob matches.
  assert.equal(classifyChange(policy, [], NOT_FIX, 'evidence.yml', ['relay/z.js', 'docs/a.md', 'lib/b.js']).classification.feature_signal, 'added:lib/b.js');
  // The label comes first: with both, the signal is the label.
  assert.equal(classifyChange(policy, [], { ...NOT_FIX, labels: ['feature'] }, 'evidence.yml', ['relay/new.js']).classification.feature_signal, 'label:feature');
  // No feature, no signal.
  assert.equal(classifyChange(policy, ['relay/supervisor.js'], NOT_FIX, 'evidence.yml', []).classification.feature_signal, null);
  // Without the list of added files, as before, only the label counts.
  assert.equal(classifyChange(policy, ['relay/new.js'], NOT_FIX).classification.feature, false);
});

test('a failing-before with no when applies to every change', () => {
  const policy = { kinds: {}, settings: POLICY.settings, default: { risk: 'low', needs: ['failing-before'] } };
  assert.deepEqual(types(classifyChange(policy, ['a.js'], NOT_FIX)), ['failing-before']);
});

test('a hidden probe has the author hidden', () => {
  const policy = { kinds: {}, settings: POLICY.settings, default: { risk: 'low', needs: [{ probe: { name: 'suite', run: 'x', author: 'hidden' } }] } };
  assert.equal(classifyChange(policy, ['a.js'], NOT_FIX).requirements[0].author, 'hidden');
});

test('a change to evidence.yml is marked, even when it also matches a kind', () => {
  assert.equal(classifyChange(POLICY, ['evidence.yml', 'docs/manual/a.md'], NOT_FIX).classification.policy_changed, true);
  assert.equal(classifyChange(POLICY, ['docs/manual/a.md'], NOT_FIX).classification.policy_changed, false);
  // Only the policy at the top of the repo is the policy.
  assert.equal(classifyChange(POLICY, ['docs/evidence.yml'], NOT_FIX).classification.policy_changed, false);
});

test('a policy with no default gives risk high and no requirements when no kind matches', () => {
  const result = classifyChange({ settings: POLICY.settings, kinds: POLICY.kinds }, ['src/app.js'], NOT_FIX);
  assert.equal(result.classification.used_default, true);
  assert.equal(result.classification.has_default, false);
  assert.equal(result.classification.risk, 'high');
  assert.deepEqual(result.requirements, []);
});

test('globs: * stays in one folder, ** crosses folders, ? is one character', () => {
  assert.equal(matchesGlob('notes/a.md', 'notes/*.md'), true);
  assert.equal(matchesGlob('notes/deep/a.md', 'notes/*.md'), false);
  assert.equal(matchesGlob('docs/manual/a/b.md', 'docs/manual/**'), true);
  assert.equal(matchesGlob('docs/manual', 'docs/manual/**'), false);
  assert.equal(matchesGlob('x.js', '**/x.js'), true);
  assert.equal(matchesGlob('a/b/x.js', '**/x.js'), true);
  assert.equal(matchesGlob('src/a/b/c.test.js', 'src/**/*.test.js'), true);
  assert.equal(matchesGlob('src/c.test.js', 'src/**/*.test.js'), true);
  assert.equal(matchesGlob('a1.js', 'a?.js'), true);
  assert.equal(matchesGlob('a/.js', 'a?.js'), false);
  assert.equal(matchesGlob('a+b.js', 'a+b.js'), true);
  assert.equal(matchesGlob('aab.js', 'a+b.js'), false);
});

// A policy with rules by size and paths that always need a person (spec 9.1).
const SIZED = {
  version: 3,
  settings: { fix_signals: ['label:bug'] },
  kinds: { code: { match: ['src/**', 'bun.lock', '.github/**'], risk: 'low', needs: ['tests-before-after'], merge_without_reading: 'allowed' } },
  person_paths: ['.github/workflows/**', 'src/auth/*.ts'],
  size: {
    ignore: ['bun.lock'],
    tiers: [
      { over: 500, person: true },
      { over: 200, risk: 'high', needs: ['tests-before-after', { mutation: { min: 0.8 } }] }
    ]
  }
};
const sized = (lines: Record<string, number> | null, rules: object = SIZED) =>
  classifyChange(rules, lines === null ? ['src/a.ts'] : Object.keys(lines), NOT_FIX, 'evidence.yml', [], undefined, lines === null ? null : new Map(Object.entries(lines)));

test('a size tier holds only for a change with more changed lines than its over', () => {
  // 200 lines is not more than 200: no tier, the kind's risk, and only the kind's needs.
  const at = sized({ 'src/a.ts': 150, 'src/b.ts': 50 });
  assert.deepEqual([at.classification.changed_lines, at.classification.size_tiers, at.classification.risk, at.classification.size_person], [200, [], 'low', null]);
  assert.deepEqual(types(at), ['tests-before-after']);
  assert.equal(at.classification.merge_without_reading, 'allowed');

  // 201 lines: the tier raises the risk and adds its needs under its own name. A need that the
  // kind has too is one requirement, and names both.
  const over = sized({ 'src/a.ts': 150, 'src/b.ts': 51 });
  assert.deepEqual([over.classification.changed_lines, over.classification.size_tiers, over.classification.risk, over.classification.size_person], [201, [200], 'high', null]);
  assert.deepEqual(over.requirements.map((item) => [item.type, item.kinds]), [['tests-before-after', ['code', 'size over 200']], ['mutation', ['size over 200']]]);
  assert.equal(over.classification.merge_without_reading, 'allowed');

  // 501 lines: both tiers hold, lowest first, and the change needs a person.
  const big = sized({ 'src/a.ts': 501 });
  assert.deepEqual([big.classification.size_tiers, big.classification.size_person, big.classification.merge_without_reading], [[200, 500], 500, 'never']);
});

test('the paths in size.ignore do not count, and with no line counts no tier holds', () => {
  // The lock file's 5,000 lines do not count, so the change has 10 lines.
  const lock = sized({ 'src/a.ts': 10, 'bun.lock': 5000 });
  assert.deepEqual([lock.classification.changed_lines, lock.classification.size_tiers], [10, []]);
  // Without ignore, the same change is over both tiers.
  const counted = sized({ 'src/a.ts': 10, 'bun.lock': 5000 }, { ...SIZED, size: { tiers: SIZED.size.tiers } });
  assert.deepEqual([counted.classification.changed_lines, counted.classification.size_tiers], [5010, [200, 500]]);
  // The size is not known: no tier holds, and changed_lines says so.
  const unknown = sized(null);
  assert.deepEqual([unknown.classification.changed_lines, unknown.classification.size_tiers, unknown.classification.size_person], [null, [], null]);
  // A policy with no size rules still gives the size.
  const plain = sized({ 'src/a.ts': 900 }, { ...SIZED, size: undefined });
  assert.deepEqual([plain.classification.changed_lines, plain.classification.size_tiers, plain.classification.risk], [900, [], 'low']);
});

test('a changed path that person_paths matches is listed, and stops merge without reading', () => {
  const touched = sized({ 'src/auth/token.ts': 1, '.github/workflows/ci.yml': 2, 'src/a.ts': 3 });
  assert.deepEqual(touched.classification.person_paths, ['.github/workflows/ci.yml', 'src/auth/token.ts']);
  assert.equal(touched.classification.merge_without_reading, 'never');
  // A glob matches the whole path: src/auth/*.ts does not reach into a folder below, and
  // .github/dependabot.yml is not under workflows.
  const near = sized({ 'src/auth/deep/token.ts': 1, '.github/dependabot.yml': 2, 'src/a.ts': 3 });
  assert.deepEqual(near.classification.person_paths, []);
  assert.equal(near.classification.merge_without_reading, 'allowed');
  // A policy with no person_paths names none.
  assert.deepEqual(sized({ 'src/auth/token.ts': 1 }, { ...SIZED, person_paths: undefined }).classification.person_paths, []);
});

test('a bar in a kind or in default changes nothing in the classification or the requirements', () => {
  const bar = { prs: 50, wait_days: 30, later_fixed: 0.05 };
  const withBars = { ...POLICY, kinds: Object.fromEntries(Object.entries(POLICY.kinds).map(([name, rule]) => [name, { ...(rule as object), bar }])), default: { ...POLICY.default, bar } };
  for (const files of [['docs/manual/install.md'], ['relay/supervisor.js'], ['src/app.js']]) {
    assert.deepEqual(classifyChange(withBars, files, NOT_FIX), classifyChange(POLICY, files, NOT_FIX));
  }
  // The classifier does read the fields of a kind: another risk does change the result.
  const riskier = { ...POLICY, default: { ...POLICY.default, risk: 'high' } };
  assert.notDeepEqual(classifyChange(riskier, ['src/app.js'], NOT_FIX), classifyChange(POLICY, ['src/app.js'], NOT_FIX));
});
