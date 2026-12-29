// The scorecard (spec 9.15): did the verdicts that Exhibit stored say anything about what happened
// to each PR after it merged? The backtest asks what the policy would have said. The scorecard
// reads what Exhibit did say, in the stored exhibits, and sets it beside whether a later fix PR
// was traced back to the PR. It runs nothing and asks no forge.
import { prSize, share } from './backtest.ts';
import { WEAK_HISTORY } from './report.ts';

// A PR merged less than this many days before the newest merge in the history is too new to
// count: a fix for it may not have come yet, so it is "not yet known", not clean.
export const DEFAULT_WAIT_DAYS = 30;

// The sizes that a PR is counted under, by its changed lines. They are fixed, not taken from the
// data, so two scorecards of one repo can be compared.
export const SIZE_BUCKETS = [
  { name: '0 to 50 lines', max: 50 },
  { name: '51 to 200 lines', max: 200 },
  { name: '201 to 500 lines', max: 500 },
  { name: 'more than 500 lines', max: Infinity }
];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Builds the scorecard. It returns plain data, which the report and --json both show.
 *
 * - `lines`: the history lines (spec 8.3).
 * - `labels`: the labels lines (spec 8.4), or [] when there is no labels file.
 * - `exhibits`: a Map from PR number to the PR's stored exhibit at its head commit (spec 8.2).
 * - `waitDays`: a PR merged less than this many days before the newest merge is not counted.
 * - `minConfidence`: an SZZ link of a fix that nobody labeled counts when it is this sure.
 * - `bars`: the bar of each kind that has one in the policy, as { kind: { prs, wait_days,
 *   later_fixed } }. The key `default` is the bar of the PRs that match no kind.
 *
 * A PR was "later fixed" when a person kept a link from a labeled defect to it, or when a fix PR
 * that nobody labeled has an SZZ link to it of `minConfidence` or more. "Any link" also counts a
 * weaker SZZ link, so it is the upper reading of the same question. A link that a person rejected
 * counts for neither, and neither does a deferral: review saw that defect.
 *
 * `bars` in the result has one row for each bar, by kind: { kind, bar, prs, later_fixed, met,
 * short }. It counts the PRs of the kind with the verdict meets_policy that merged at least the
 * bar's own `wait_days` before the newest merge, whatever `waitDays` is. The bar is met when there
 * are at least `bar.prs` of them, and the high end of the 95% interval of their later-fixed rate
 * is `bar.later_fixed` or less. `short` says in words what is short, and is empty when the bar is
 * met. The scorecard only reports this. It changes no rung.
 */
export function scorecard({ lines, labels = [], exhibits = new Map(), waitDays = DEFAULT_WAIT_DAYS, minConfidence = WEAK_HISTORY.strongConfidence, bars = {} }) {
  const outcomes = outcomesOf(lines, labels, minConfidence);
  const newest = lines.reduce((latest, line) => Math.max(latest, Date.parse(line.merged_at)), -Infinity);
  // Every PR with a stored exhibit, with its age. A bar has a wait of its own.
  const stored = [];
  const left = { no_exhibit: 0, too_new: 0 };
  for (const line of [...lines].sort((a, b) => a.number - b.number)) {
    const exhibit = exhibits.get(line.number);
    if (!exhibit) {
      left.no_exhibit += 1;
      continue;
    }
    const age = newest - Date.parse(line.merged_at);
    if (age < waitDays * DAY_MS) left.too_new += 1;
    const outcome = outcomes.get(line.number) ?? { fixed: false, any: false, basis: null };
    const size = prSize(line);
    stored.push({
      age,
      number: line.number,
      verdict: exhibit.verdict,
      kinds: exhibit.classification.kinds.length > 0 ? [...exhibit.classification.kinds].sort() : ['default'],
      size: SIZE_BUCKETS.find((bucket) => size <= bucket.max).name,
      requirements: exhibit.requirements.map((item) => ({ name: requirementName(item), status: item.status })),
      ...outcome
    });
  }
  const prs = stored.filter((pr) => pr.age >= waitDays * DAY_MS);

  const verdicts = [...new Set(prs.map((pr) => pr.verdict))].sort();
  const sizes = SIZE_BUCKETS.map((bucket) => bucket.name);
  const kinds = [...new Set(prs.flatMap((pr) => pr.kinds))].sort();
  const byVerdict = verdicts.map((verdict) => ({ verdict, ...count(prs.filter((pr) => pr.verdict === verdict)) }));
  const bySize = sizes.map((size) => ({ size, ...count(prs.filter((pr) => pr.size === size)) }));
  return {
    wait_days: waitDays,
    min_confidence: minConfidence,
    merged_prs: lines.length,
    counted: prs.length,
    left_out: left,
    basis: { label: prs.filter((pr) => pr.basis === 'label').length, szz: prs.filter((pr) => pr.basis === 'szz').length },
    all: count(prs),
    by_verdict: byVerdict,
    verdict_separates: separates(byVerdict.find((row) => row.verdict === 'meets_policy'), byVerdict.find((row) => row.verdict === 'needs_person')),
    by_size: bySize,
    size_separates: separates(bySize.find((row) => row.prs > 0), bySize.findLast((row) => row.prs > 0)),
    by_size_and_verdict: sizes.flatMap((size) => verdicts.map((verdict) => ({ size, verdict, ...count(prs.filter((pr) => pr.size === size && pr.verdict === verdict)) }))).filter((row) => row.prs > 0),
    by_kind_and_verdict: kinds.flatMap((kind) => verdicts.map((verdict) => ({ kind, verdict, ...count(prs.filter((pr) => pr.kinds.includes(kind) && pr.verdict === verdict)) }))).filter((row) => row.prs > 0),
    by_requirement: byRequirement(prs),
    bars: Object.keys(bars).sort().map((kind) => barRow(kind, bars[kind], stored)),
    prs: prs.map(({ number, verdict, fixed, any, basis }) => ({ number, verdict, later_fixed: fixed, any_link: any, basis }))
  };
}

// The name a requirement is counted under: its type, and for a probe its own name too.
export function requirementName(item) {
  return item.type === 'probe' && typeof item.params?.name === 'string' ? `probe ${item.params.name}` : item.type;
}

// For each PR that a fix points at: { fixed, any, basis }. `basis` is 'label' when a person kept
// the link, 'szz' when only SZZ made it and it is sure enough, and null for a weaker link.
function outcomesOf(lines, labels, minConfidence) {
  const first = new Map();
  for (const label of labels) if (!first.has(label.fix_pr)) first.set(label.fix_pr, label);
  const outcomes = new Map();
  const mark = (pr, basis) => {
    const old = outcomes.get(pr) ?? { fixed: false, any: false, basis: null };
    const fixed = old.fixed || basis !== null;
    outcomes.set(pr, { fixed, any: true, basis: old.basis === 'label' || basis === 'label' ? 'label' : (old.basis ?? basis) });
  };
  for (const line of lines) {
    if (!line.classification.fix || line.classification.escaped === false || !(line.szz?.links.length > 0)) continue;
    const label = first.get(line.number);
    if (label) {
      // A person labeled this defect, so only the links they kept count. A deferral counts for
      // nothing: review saw the defect and left it for later.
      if (label.known_at_review !== true) for (const pr of label.introducing_prs) mark(pr, 'label');
      continue;
    }
    for (const link of line.szz.links) mark(link.pr, link.confidence >= minConfidence ? 'szz' : null);
  }
  return outcomes;
}

// One bar beside the PRs that count for it.
function barRow(kind, bar, stored) {
  const group = stored.filter((pr) => pr.kinds.includes(kind) && pr.verdict === 'meets_policy' && pr.age >= bar.wait_days * DAY_MS);
  const laterFixed = share(group.filter((pr) => pr.fixed).length, group.length);
  const short = [];
  if (group.length < bar.prs) short.push(`it has ${group.length} of the ${bar.prs} PRs that the bar needs`);
  if (laterFixed !== null && laterFixed.high > bar.later_fixed) short.push(`the high end of the interval is ${percent(laterFixed.high)}, above the ${percent(bar.later_fixed)} that the bar allows`);
  return { kind, bar: { prs: bar.prs, wait_days: bar.wait_days, later_fixed: bar.later_fixed }, prs: group.length, later_fixed: laterFixed, met: short.length === 0, short };
}

// A share as a percent with one decimal when it is not whole, so 0.5% does not read as 1%.
function percent(value) {
  const rounded = Math.round(value * 1000) / 10;
  return `${rounded}%`;
}

// { prs, later_fixed, any_link } for a group of PRs. Each share has its 95% interval, and is null
// for an empty group.
function count(prs) {
  return { prs: prs.length, later_fixed: share(prs.filter((pr) => pr.fixed).length, prs.length), any_link: share(prs.filter((pr) => pr.any).length, prs.length) };
}

// Says whether the second group's rate of later fixes is above the first group's, beyond chance:
// true when the whole 95% interval of `worse` lies above the whole interval of `better`. It is
// null when a group is missing or empty, so there is nothing to compare.
function separates(better, worse) {
  if (!better?.later_fixed || !worse?.later_fixed || better === worse) return null;
  return worse.later_fixed.low > better.later_fixed.high;
}

// One row for each requirement and status that a counted PR has, by name, then by status.
function byRequirement(prs) {
  const groups = new Map();
  for (const pr of prs) {
    for (const key of new Set(pr.requirements.map((item) => `${item.name}\n${item.status}`))) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(pr);
    }
  }
  return [...groups.keys()].sort().map((key) => {
    const [requirement, status] = key.split('\n');
    return { requirement, status, ...count(groups.get(key)) };
  });
}
