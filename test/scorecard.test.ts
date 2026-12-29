import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scorecard } from '../src/scorecard.ts';
import { barsText, buildScorecardReport, headline } from '../src/scorecard-report.ts';

// The scorecard (spec 9.15): the stored verdict of each PR beside whether a later fix was traced
// back to it.

const day = (n) => `2026-03-${String(n).padStart(2, '0')}T00:00:00Z`;

// A merged PR of `size` changed lines. `fixes` makes it a fix PR with those SZZ links.
function pr(number, { merged = day(1), size = 10, fixes = null, escaped = undefined } = {}) {
  return {
    number,
    merged_at: merged,
    head_sha: `head${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    files: [{ path: 'src/a.js', additions: size, deletions: 0 }],
    classification: { kinds: ['code'], fix: fixes !== null, fix_signal: fixes ? 'label:bug' : null, ...(escaped === undefined ? {} : { escaped }) },
    szz: fixes === null ? null : { links: fixes.map(([target, confidence]) => ({ pr: target, confidence })) }
  };
}

function exhibit(verdict, { kinds = ['code'], requirements = [{ type: 'tests-before-after', params: {}, status: verdict === 'meets_policy' ? 'met' : 'failed' }] } = {}) {
  return { verdict, classification: { kinds }, requirements };
}

const label = (fixPr, introducing, more = {}) => ({ fix_pr: fixPr, introducing_prs: introducing, rejected_prs: [], known_at_review: null, ...more });

// A newest PR far in the future of the others, so every other PR is old enough to count.
const LAST = pr(999, { merged: day(31) });

test('a PR counts as later fixed for a sure SZZ link, and only as any link for a weak one', () => {
  const lines = [pr(1), pr(2), pr(3), pr(10, { fixes: [[1, 0.9], [2, 0.2]] }), LAST];
  const exhibits = new Map([[1, exhibit('meets_policy')], [2, exhibit('meets_policy')], [3, exhibit('meets_policy')]]);
  const result = scorecard({ lines, exhibits, waitDays: 1 });
  assert.equal(result.counted, 3);
  assert.deepEqual(result.prs, [
    { number: 1, verdict: 'meets_policy', later_fixed: true, any_link: true, basis: 'szz' },
    { number: 2, verdict: 'meets_policy', later_fixed: false, any_link: true, basis: null },
    { number: 3, verdict: 'meets_policy', later_fixed: false, any_link: false, basis: null }
  ]);
  assert.equal(result.all.later_fixed.k, 1);
  assert.equal(result.all.any_link.k, 2);
  assert.deepEqual(result.basis, { label: 0, szz: 1 });
});

test('with a label, only the links that the person kept count, and a deferral counts for nothing', () => {
  const lines = [pr(1), pr(2), pr(3), pr(10, { fixes: [[1, 0.9], [2, 0.9]] }), pr(11, { fixes: [[3, 0.9]] }), LAST];
  const exhibits = new Map([1, 2, 3].map((number) => [number, exhibit('meets_policy')]));
  // The person kept the link to PR 2 and rejected the one to PR 1. Review saw the defect of fix 11.
  const labels = [label(10, [2], { rejected_prs: [1] }), label(11, [3], { known_at_review: true })];
  const result = scorecard({ lines, labels, exhibits, waitDays: 1 });
  assert.deepEqual(result.prs.map((each) => [each.number, each.later_fixed, each.basis]), [[1, false, null], [2, true, 'label'], [3, false, null]]);
  // Without the labels, SZZ alone counts all three.
  assert.equal(scorecard({ lines, exhibits, waitDays: 1 }).all.later_fixed.k, 3);
});

test('a fix whose bug the tracker found before release is no escaped defect, so it marks no PR', () => {
  const exhibits = new Map([[1, exhibit('meets_policy')]]);
  assert.equal(scorecard({ lines: [pr(1), pr(10, { fixes: [[1, 0.9]], escaped: false }), LAST], exhibits, waitDays: 1 }).all.later_fixed.k, 0);
  assert.equal(scorecard({ lines: [pr(1), pr(10, { fixes: [[1, 0.9]] }), LAST], exhibits, waitDays: 1 }).all.later_fixed.k, 1);
});

test('a PR with no stored exhibit, or one merged too near the newest merge, is left out and counted as such', () => {
  const lines = [pr(1, { merged: day(1) }), pr(2, { merged: day(20) }), pr(3, { merged: day(1) }), pr(4, { merged: day(31) })];
  const exhibits = new Map([[1, exhibit('meets_policy')], [2, exhibit('meets_policy')], [4, exhibit('meets_policy')]]);
  const result = scorecard({ lines, exhibits, waitDays: 14 });
  assert.deepEqual(result.prs.map((each) => each.number), [1]);
  assert.deepEqual(result.left_out, { no_exhibit: 1, too_new: 2 });
  // With no wait, the two newer PRs count too.
  assert.deepEqual(scorecard({ lines, exhibits, waitDays: 0 }).prs.map((each) => each.number), [1, 2, 4]);
});

// 40 PRs of each verdict. `bad` of the needs_person PRs and `good` of the meets_policy PRs were
// later fixed.
function twoGroups(bad, good) {
  const lines = [LAST];
  const exhibits = new Map();
  const fixes = [];
  for (let i = 1; i <= 80; i += 1) {
    lines.push(pr(i));
    exhibits.set(i, exhibit(i <= 40 ? 'needs_person' : 'meets_policy'));
    if (i <= bad || (i > 40 && i <= 40 + good)) fixes.push([i, 0.9]);
  }
  lines.push(pr(500, { fixes }));
  return { lines, exhibits, waitDays: 1 };
}

test('the verdict separates the PRs only when the needs_person PRs were later fixed more often, beyond chance', () => {
  const apart = scorecard(twoGroups(30, 1));
  assert.equal(apart.verdict_separates, true);
  assert.match(headline(apart), /^The verdict separates the PRs: .*meets_policy 1 of 40, 3% \(0% to 13%\), needs_person 30 of 40, 75% \(59% to 87%\)\.$/);

  const same = scorecard(twoGroups(3, 3));
  assert.equal(same.verdict_separates, false);
  assert.match(headline(same), /^The verdict does not separate the PRs: /);

  // A little worse is still within chance at this n, so it is no proof.
  assert.equal(scorecard(twoGroups(6, 3)).verdict_separates, false);
});

test('with one verdict only, there is nothing to compare, and the scorecard says so', () => {
  const result = scorecard({ lines: [pr(1), LAST], exhibits: new Map([[1, exhibit('meets_policy')]]), waitDays: 1 });
  assert.equal(result.verdict_separates, null);
  assert.match(headline(result), /nothing to compare yet/);
  assert.match(headline(scorecard({ lines: [pr(1)], exhibits: new Map(), waitDays: 1 })), /^No PR could be counted/);
});

test('size has its own rows, so a reader sees whether a verdict says more than a line count', () => {
  const lines = [LAST];
  const exhibits = new Map();
  const fixes = [];
  for (let i = 1; i <= 60; i += 1) {
    const big = i > 30;
    lines.push(pr(i, { size: big ? 900 : 5 }));
    exhibits.set(i, exhibit('meets_policy'));
    if (big && i <= 55) fixes.push([i, 0.9]);
  }
  lines.push(pr(500, { fixes }));
  const result = scorecard({ lines, exhibits, waitDays: 1 });
  assert.deepEqual(result.by_size.map((row) => [row.size, row.prs, row.later_fixed?.k ?? null]), [['0 to 50 lines', 30, 0], ['51 to 200 lines', 0, null], ['201 to 500 lines', 0, null], ['more than 500 lines', 30, 25]]);
  assert.equal(result.size_separates, true);
  assert.deepEqual(result.by_size_and_verdict.map((row) => `${row.size}, ${row.verdict}: ${row.later_fixed.k} of ${row.prs}`), ['0 to 50 lines, meets_policy: 0 of 30', 'more than 500 lines, meets_policy: 25 of 30']);

  // The same PRs, all small: one size, so nothing to compare.
  const small = scorecard({ lines: lines.map((line) => ({ ...line, files: [{ path: 'a', additions: 1, deletions: 0 }] })), exhibits, waitDays: 1 });
  assert.equal(small.size_separates, null);
});

test('a PR counts under each of its kinds, and under each requirement by its status', () => {
  const lines = [pr(1), pr(2), pr(10, { fixes: [[1, 0.9]] }), LAST];
  const probe = (status) => ({ type: 'probe', params: { name: 'load' }, status });
  const exhibits = new Map([
    [1, exhibit('needs_person', { kinds: ['code', 'docs'], requirements: [{ type: 'tests-before-after', params: {}, status: 'met' }, probe('failed')] })],
    [2, exhibit('meets_policy', { kinds: [], requirements: [{ type: 'tests-before-after', params: {}, status: 'met' }, probe('met')] })]
  ]);
  const result = scorecard({ lines, exhibits, waitDays: 1 });
  assert.deepEqual(result.by_kind_and_verdict.map((row) => `${row.kind}, ${row.verdict}: ${row.later_fixed.k} of ${row.prs}`), ['code, needs_person: 1 of 1', 'default, meets_policy: 0 of 1', 'docs, needs_person: 1 of 1']);
  assert.deepEqual(result.by_requirement.map((row) => `${row.requirement}, ${row.status}: ${row.later_fixed.k} of ${row.prs}`), ['probe load, failed: 1 of 1', 'probe load, met: 0 of 1', 'tests-before-after, met: 1 of 2']);
});

test('the report holds the same facts in markdown and in HTML, and no time', () => {
  const result = scorecard(twoGroups(30, 1));
  const report = buildScorecardReport(result, { repo: 'acme/widgets' });
  assert.ok(report.markdown.startsWith('# Scorecard of the stored verdicts on acme/widgets\n'));
  assert.match(report.markdown, /\| needs\\_person \| 40 \| 30 of 40, 75% \(59% to 87%\) \|/);
  assert.match(report.html, /<title>Scorecard of the stored verdicts on acme\/widgets<\/title>/);
  assert.match(report.html, /30 of 40, 75% \(59% to 87%\)/);
  assert.deepEqual(buildScorecardReport(scorecard(twoGroups(30, 1)), { repo: 'acme/widgets' }), report);
});

test('an inconclusive verdict has a row of its own, and is not in the needs_person rate', () => {
  const lines = [pr(1), pr(2), pr(3), pr(50, { merged: day(20), fixes: [[2, 0.9], [3, 0.9]] }), LAST];
  const exhibits = new Map([[1, exhibit('meets_policy')], [2, exhibit('needs_person')], [3, exhibit('inconclusive')]]);
  const result = scorecard({ lines, exhibits, waitDays: 5 });
  const row = (verdict) => result.by_verdict.find((item) => item.verdict === verdict);
  assert.deepEqual([row('inconclusive').prs, row('inconclusive').later_fixed.k], [1, 1]);
  // PR 3 was later fixed too, but it does not count for needs_person.
  assert.deepEqual([row('needs_person').prs, row('needs_person').later_fixed.k], [1, 1]);
  assert.deepEqual([row('meets_policy').prs, row('meets_policy').later_fixed.k], [1, 0]);
});

// The bar of a kind (spec 9.15): the PRs of the kind with meets_policy, old enough for the bar.
const BAR = { prs: 40, wait_days: 1, later_fixed: 0.1 };
const numbers = (from, count) => Array.from({ length: count }, (unused, index) => from + index);
const manyWith = (list, verdict, kinds) => list.map((number) => [number, exhibit(verdict, { kinds })] as const);

test('a bar is met with enough clean PRs, and not met with too few or with an upper bound above the bar', () => {
  const clean = numbers(1, 40);
  const lines = [...clean.map((number) => pr(number)), LAST];
  const exhibits = new Map(manyWith(clean, 'meets_policy', ['docs']));
  const [row] = scorecard({ lines, exhibits, bars: { docs: BAR } }).bars;
  // 0 of 40 later fixed: the high end of the 95% interval is 8.8%, under the 10% of the bar.
  assert.deepEqual({ ...row, later_fixed: [row.later_fixed.k, row.later_fixed.n, Math.round(row.later_fixed.high * 1000)] },
    { kind: 'docs', bar: BAR, prs: 40, later_fixed: [0, 40, 88], met: true, short: [] });

  // The same PRs against a bar of 5%: the upper bound is above it.
  const strict = scorecard({ lines, exhibits, bars: { docs: { ...BAR, later_fixed: 0.05 } } }).bars[0];
  assert.deepEqual([strict.met, strict.short], [false, ['the high end of the interval is 8.8%, above the 5% that the bar allows']]);

  // One PR short of the count.
  const fewer = scorecard({ lines, exhibits, bars: { docs: { ...BAR, prs: 41 } } }).bars[0];
  assert.deepEqual([fewer.met, fewer.short], [false, ['it has 40 of the 41 PRs that the bar needs']]);

  // Three of the 40 were later fixed: 3 of 40 has a high end of 20.4%.
  const fixed = scorecard({ lines: [...lines.slice(0, -1), pr(500, { fixes: [[1, 0.9], [2, 0.9], [3, 0.9]] }), LAST], exhibits, bars: { docs: BAR } }).bars[0];
  assert.deepEqual([fixed.met, fixed.later_fixed.k, fixed.short], [false, 3, ['the high end of the interval is 20.4%, above the 10% that the bar allows']]);

  // Both can be short at once, and a kind with no PR is not met.
  const both = scorecard({ lines: [pr(1), pr(2), pr(500, { fixes: [[1, 0.9]] }), LAST], exhibits, bars: { docs: BAR, other: BAR } }).bars;
  assert.deepEqual(both.map((each) => [each.kind, each.met, each.prs, each.short.length]), [['docs', false, 2, 2], ['other', false, 0, 1]]);
  assert.equal(both[1].later_fixed, null);
});

test('a bar counts only meets_policy PRs of its kind, default counts the PRs of no kind, and the bar has a wait of its own', () => {
  const lines = [...numbers(1, 12).map((number) => pr(number)), ...numbers(20, 3).map((number) => pr(number, { merged: day(25) })), LAST];
  const exhibits = new Map([
    ...manyWith(numbers(1, 4), 'meets_policy', ['docs']),
    ...manyWith(numbers(5, 2), 'needs_person', ['docs']),
    ...manyWith(numbers(7, 3), 'meets_policy', ['code']),
    ...manyWith(numbers(10, 1), 'meets_policy', ['code', 'docs']),
    ...manyWith(numbers(11, 2), 'meets_policy', []),
    // Merged 6 days before the newest merge.
    ...manyWith(numbers(20, 3), 'meets_policy', ['docs'])
  ]);
  const bar = (waitDays) => ({ prs: 1, wait_days: waitDays, later_fixed: 1 });
  const rows = (waitDays, more = {}) => Object.fromEntries(scorecard({ lines, exhibits, bars: { docs: bar(waitDays), code: bar(waitDays), default: bar(waitDays) }, ...more }).bars.map((row) => [row.kind, row.prs]));
  // docs: PRs 1 to 4 and PR 10, not the two with needs_person. A PR of two kinds counts for both.
  assert.deepEqual(rows(10), { code: 4, default: 2, docs: 5 });
  // With a wait of 5 days, the three newer docs PRs count too.
  assert.deepEqual(rows(5), { code: 4, default: 2, docs: 8 });
  // The command's own wait changes the tables, and not what a bar counts.
  assert.deepEqual(rows(5, { waitDays: 40 }), { code: 4, default: 2, docs: 8 });
  assert.equal(scorecard({ lines, exhibits, bars: { docs: bar(5) }, waitDays: 40 }).counted, 0);
  assert.deepEqual(scorecard({ lines, exhibits, waitDays: 10 }).left_out, { no_exhibit: 1, too_new: 3 });
});

test('the report has the bars only when the policy has one, and says that a person decides', () => {
  const clean = numbers(1, 40);
  const lines = [...clean.map((number) => pr(number)), LAST];
  const exhibits = new Map(manyWith(clean, 'meets_policy', ['docs']));
  const none = scorecard({ lines, exhibits, waitDays: 1 });
  assert.deepEqual(none.bars, []);
  assert.equal(barsText(none), null);
  assert.doesNotMatch(buildScorecardReport(none, { repo: 'acme/widgets' }).markdown, /bar of each kind/);

  const result = scorecard({ lines, exhibits, waitDays: 1, bars: { docs: BAR, code: { prs: 20, wait_days: 30, later_fixed: 0.02 } } });
  assert.equal(barsText(result), 'Bars met: 1 of 2. Met: docs. Not met: code (it has 0 of the 20 PRs that the bar needs).');
  const { markdown } = buildScorecardReport(result, { repo: 'acme/widgets' });
  assert.match(markdown, /\n## The bar of each kind\n\nA person wrote each bar in the policy\..* Exhibit only reports this\. A person decides the rung\.\n/);
  assert.match(markdown, /\n\| Kind \| Bar \| PRs \| Later fixed \| Met \|\n/);
  assert.match(markdown, /\n\| code \| 20 PRs, 30 days, at most 2% \| 0 \| none \| no: it has 0 of the 20 PRs that the bar needs \|\n/);
  assert.match(markdown, /\n\| docs \| 40 PRs, 1 day, at most 10% \| 40 \| 0 of 40, 0% \(0% to 9%\) \| yes \|\n/);
});
