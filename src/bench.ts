// The bench (spec 9.18): the case file, the score and the report. This file runs nothing.
// src/bench-run.ts builds each case's commits and runs `exhibit check` on them.
//
// A case is one change with a known answer: `clean` (a good change) or `bug` (a change with a
// known bug that its tests miss). The bench gives two numbers:
// - the catch rate: of the cases with a bug, the share that Exhibit did not let through;
// - the false alarm rate: of the clean cases, the share that did not get meets_policy.
import { parse } from 'yaml';
import { clopperPearson } from './interval.ts';
import { ToolError } from './tool-error.ts';

export const CASES_VERSION = 1;
const ID = /^[a-z0-9][a-z0-9._-]*$/;
const TOP_KEYS = ['version', 'repo', 'policy', 'cases'];
const CASE_KEYS = ['id', 'expect', 'repo', 'policy', 'base', 'head', 'patch', 'branch', 'note', 'bug', 'tags', 'exhibit'];
const REPO_KEYS = ['tree', 'path', 'url', 'fetch'];

// Reads a case file (YAML). `path` is only for the messages. It returns { cases }, each case with
// the file's `repo` and `policy` filled in. A bad file throws a ToolError that names every
// problem, one on each line.
//
//   version: 1
//   repo: { tree: repo }          # or { path: ../clone } or { url: https://..., fetch: [refs/pull/7/head] }
//   policy: policy.yml            # a file beside the case file
//   cases:
//     - id: bug-off-by-one
//       expect: bug               # or clean
//       base: main                # a commit in the repo. Not for a tree repo, which has one commit.
//       patch: patches/x.patch    # the change, on top of the base. Or `head: <commit>`.
//       branch: fix/x             # the branch name that the fix signals see
//       bug: { note: "...", points: ["src/cart.js", "total > LIMIT"] }
//       tags: [tiny]
//       exhibit: exhibits/x.json  # an exhibit that a real run stored for this case (--stored)
export function parseCases(text, path = 'cases.yml') {
  let file;
  try {
    file = parse(text);
  } catch (error) {
    throw new ToolError(`${path} is not valid YAML: ${error.message}`);
  }
  const problems = [];
  const bad = (where, what) => problems.push(`${path} ${where} ${what}`);
  if (!isMap(file)) throw new ToolError(`${path} must be a mapping with version and cases.`);
  for (const key of Object.keys(file)) if (!TOP_KEYS.includes(key)) bad(key, `is not a key of a case file. The keys are ${TOP_KEYS.join(', ')}.`);
  if (file.version !== CASES_VERSION) bad('version', `must be ${CASES_VERSION}, not ${JSON.stringify(file.version)}.`);
  if (file.repo !== undefined) checkRepo(file.repo, 'repo', bad);
  if (file.policy !== undefined && !isText(file.policy)) bad('policy', 'must be the path of a policy file.');
  if (!Array.isArray(file.cases) || file.cases.length === 0) {
    bad('cases', 'must be a list of one or more cases.');
    throw new ToolError(problems.join('\n'));
  }
  const seen = new Set();
  const cases = file.cases.map((entry, i) => {
    const where = `cases[${i}]`;
    if (!isMap(entry)) {
      bad(where, 'must be a mapping.');
      return null;
    }
    for (const key of Object.keys(entry)) if (!CASE_KEYS.includes(key)) bad(`${where}.${key}`, `is not a key of a case. The keys are ${CASE_KEYS.join(', ')}.`);
    if (!isText(entry.id) || !ID.test(entry.id)) bad(`${where}.id`, 'must be a name of small letters, digits, dots, dashes and underscores.');
    else if (seen.has(entry.id)) bad(`${where}.id`, `is "${entry.id}", which an earlier case has too.`);
    else seen.add(entry.id);
    if (entry.expect !== 'clean' && entry.expect !== 'bug') bad(`${where}.expect`, `must be clean or bug, not ${JSON.stringify(entry.expect)}.`);
    const repo = entry.repo ?? file.repo;
    if (repo === undefined) bad(`${where}.repo`, 'is missing, and the file has no repo for every case.');
    else if (entry.repo !== undefined) checkRepo(entry.repo, `${where}.repo`, bad);
    const policy = entry.policy ?? file.policy;
    if (!isText(policy)) bad(`${where}.policy`, 'is missing, and the file has no policy for every case.');
    if ((entry.head === undefined) === (entry.patch === undefined)) bad(where, 'must have head or patch, and not both.');
    for (const key of ['base', 'head', 'patch', 'branch', 'note', 'exhibit']) {
      if (entry[key] !== undefined && !isText(entry[key])) bad(`${where}.${key}`, 'must be text.');
    }
    if (isText(entry.base) && entry.base.startsWith('-')) bad(`${where}.base`, 'must not start with "-".');
    if (isText(entry.head) && entry.head.startsWith('-')) bad(`${where}.head`, 'must not start with "-".');
    if (isMap(repo) && repo.tree === undefined && entry.base === undefined) bad(`${where}.base`, 'is missing. Only a tree repo needs no base.');
    if (entry.expect === 'bug') {
      if (!isMap(entry.bug) || !isText(entry.bug.note)) bad(`${where}.bug`, 'must have a note that says what the bug is.');
      else {
        for (const key of Object.keys(entry.bug)) if (key !== 'note' && key !== 'points') bad(`${where}.bug.${key}`, 'is not a key of a bug. The keys are note and points.');
        if (entry.bug.points !== undefined && !(Array.isArray(entry.bug.points) && entry.bug.points.length > 0 && entry.bug.points.every(isText))) bad(`${where}.bug.points`, 'must be a list of one or more texts.');
      }
    } else if (entry.bug !== undefined) {
      bad(`${where}.bug`, 'is only for a case that expects a bug.');
    }
    if (entry.tags !== undefined && !(Array.isArray(entry.tags) && entry.tags.every(isText))) bad(`${where}.tags`, 'must be a list of texts.');
    return { ...entry, repo, policy, tags: entry.tags ?? [] };
  });
  if (problems.length > 0) throw new ToolError(problems.join('\n'));
  return { cases };
}

function checkRepo(repo, where, bad) {
  if (!isMap(repo)) return bad(where, 'must be a mapping with tree, path or url.');
  for (const key of Object.keys(repo)) if (!REPO_KEYS.includes(key)) bad(`${where}.${key}`, `is not a key of a repo. The keys are ${REPO_KEYS.join(', ')}.`);
  const kinds = ['tree', 'path', 'url'].filter((key) => repo[key] !== undefined);
  if (kinds.length !== 1 || !isText(repo[kinds[0]])) bad(where, 'must have one of tree, path and url, as text.');
  if (repo.fetch !== undefined && !(Array.isArray(repo.fetch) && repo.fetch.every((ref) => isText(ref) && !ref.startsWith('-')))) bad(`${where}.fetch`, 'must be a list of refs.');
  return undefined;
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';

// The cases that `only` picks. Each word of `only` is a case id, a tag, or an id with `*` for any
// run of characters, such as `bug-*`. With no words, every case is picked. A word that picks no
// case throws, so a typo does not give an empty run that looks clean.
export function selectCases(cases, only = []) {
  if (only.length === 0) return cases;
  const picked = new Set();
  for (const word of only) {
    const pattern = new RegExp(`^${word.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    const hits = cases.filter((item) => pattern.test(item.id) || item.tags.includes(word));
    if (hits.length === 0) throw new ToolError(`"${word}" names no case and no tag. The cases are ${cases.map((item) => item.id).join(', ')}.`);
    for (const hit of hits) picked.add(hit.id);
  }
  return cases.filter((item) => picked.has(item.id));
}

// The verdicts that let a change through, and the ones that stop it with a finding. `error` is
// neither: Exhibit itself failed.
const STOPS = ['needs_person', 'inconclusive'];

// The result of one case from its verdict and its exhibit (null when the check wrote none).
// - A bug case is `caught` when the verdict is needs_person or inconclusive, and `missed` when it
//   is meets_policy.
// - A clean case is `passed` when the verdict is meets_policy, and `false_alarm` when it is
//   needs_person or inconclusive.
// - `error` is its own result for both. It counts against both rates (score): an error is not a
//   catch (docs/field/canaries.md), and a clean change with an error did not get meets_policy.
// `points` is true when a gap points at the bug (pointsAt), false when none does, and null when
// the case names no texts or has no bug.
export function outcome(item, verdict, exhibit) {
  const gaps = gapNames(exhibit);
  if (item.expect === 'bug') {
    const result = STOPS.includes(verdict) ? 'caught' : verdict === 'meets_policy' ? 'missed' : 'error';
    const points = item.bug?.points ? result === 'caught' && pointsAt(exhibit, item.bug.points) : null;
    return { result, points, gaps };
  }
  return { result: verdict === 'meets_policy' ? 'passed' : STOPS.includes(verdict) ? 'false_alarm' : 'error', points: null, gaps };
}

// True when one requirement that is not met holds every text of `points` in its details or in its
// gap. A catch for another reason, such as a flaky test, is then told apart from a catch that
// names the bug's file and line. The texts are matched as they are, with no patterns.
export function pointsAt(exhibit, points) {
  if (!exhibit) return false;
  const gapTexts = (requirement) => (exhibit.gaps ?? []).filter((gap) => gap.type === requirement.type && (gap.name === undefined || gap.name === requirement.params?.name)).flatMap(strings);
  return (exhibit.requirements ?? []).some((requirement) => {
    if (requirement.status === 'met') return false;
    const text = [...strings(requirement.details), ...gapTexts(requirement)].join('\n');
    return points.every((point) => text.includes(point));
  });
}

// Every text and number in a value, at any depth, with the keys of its mappings.
function strings(value) {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [String(value)];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isMap(value)) return Object.entries(value).flatMap(([key, inner]) => [key, ...strings(inner)]);
  return [];
}

// The gaps of an exhibit as short names, such as `mutation:failed` or `probe links:missing`.
export function gapNames(exhibit) {
  return (exhibit?.gaps ?? []).map((gap) => `${gap.type}${gap.name ? ` ${gap.name}` : ''}${gap.status ? `:${gap.status}` : ''}`);
}

// The score of a run, from its results: [{ id, expect, verdict, result, points, gaps, seconds }].
// Each rate is { k, n, rate, low, high }, with the exact 95% interval, and `rate` null when n is 0.
export function score(results) {
  const bugs = results.filter((item) => item.expect === 'bug');
  const clean = results.filter((item) => item.expect === 'clean');
  const withPoints = bugs.filter((item) => item.points !== null);
  const gapsOnClean: Record<string, number> = {};
  for (const item of clean) {
    if (item.result === 'passed') continue;
    for (const gap of new Set<string>(item.gaps.length > 0 ? item.gaps : ['no verdict'])) gapsOnClean[gap] = (gapsOnClean[gap] ?? 0) + 1;
  }
  return {
    cases: results.length,
    catch_rate: share(bugs.filter((item) => item.result === 'caught').length, bugs.length),
    points_rate: share(withPoints.filter((item) => item.points === true).length, withPoints.length),
    false_alarm_rate: share(clean.filter((item) => item.result !== 'passed').length, clean.length),
    errors: results.filter((item) => item.result === 'error').length,
    gaps_on_clean: gapsOnClean,
    seconds: results.reduce((sum, item) => sum + (item.seconds ?? 0), 0)
  };
}

function share(k, n) {
  if (n === 0) return { k, n, rate: null, low: null, high: null };
  const { low, high } = clopperPearson(k, n);
  return { k, n, rate: k / n, low, high };
}

const RESULT_WORDS = { caught: 'caught', missed: 'MISSED', passed: 'ok', false_alarm: 'FALSE ALARM', error: 'ERROR' };

// The report as text: one line for each case, then the two rates, the errors and the run time.
// `wallSeconds` is the time of the whole run, which is less than the sum with more than one job.
export function renderReport(results, { title = 'Exhibit bench', wallSeconds = null } = {}) {
  const totals = score(results);
  const width = (pick) => Math.max(0, ...results.map((item) => pick(item).length));
  const idWidth = width((item) => item.id);
  const verdictWidth = width((item) => item.verdict);
  const lines = [`${title}: ${results.length} ${results.length === 1 ? 'case' : 'cases'}`, ''];
  for (const item of results) {
    const notes = [];
    if (item.gaps.length > 0) notes.push(item.gaps.join(', '));
    if (item.points === true) notes.push('points at the bug');
    if (item.points === false && item.result === 'caught') notes.push('does not point at the bug');
    if (item.reason) notes.push(item.reason);
    lines.push(`${RESULT_WORDS[item.result].padEnd(11)}  ${item.expect.padEnd(5)}  ${item.id.padEnd(idWidth)}  ${item.verdict.padEnd(verdictWidth)}  ${(item.stored ? 'stored' : time(item.seconds)).padStart(8)}${item.from_cache ? '  cached' : ''}  ${notes.join('; ')}`.trimEnd());
  }
  lines.push('');
  lines.push(`Catch rate: ${rate(totals.catch_rate, 'cases with a bug')}`);
  if (totals.points_rate.n > 0) lines.push(`A gap points at the bug: ${rate(totals.points_rate, 'cases with a bug that name texts')}`);
  lines.push(`False alarm rate: ${rate(totals.false_alarm_rate, 'clean cases')}`);
  const causes = Object.entries(totals.gaps_on_clean).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (causes.length > 0) lines.push(`Gaps on clean cases: ${causes.map(([gap, count]) => `${gap} (${count})`).join(', ')}`);
  lines.push(`Errors: ${totals.errors}`);
  if (results.every((item) => item.stored)) lines.push('Nothing ran: each line is the exhibit that a real run stored.');
  else lines.push(`Run time: ${time(wallSeconds ?? totals.seconds)}${wallSeconds !== null && results.length > 1 ? `, and ${time(totals.seconds)} as the sum of the cases` : ''}`);
  return lines.join('\n') + '\n';
}

function rate({ k, n, rate: value, low, high }, what) {
  if (n === 0) return `no ${what} in this run`;
  return `${k} of ${n} ${what} (${value.toFixed(2)}, 95% interval ${low.toFixed(2)} to ${high.toFixed(2)})`;
}

function time(seconds) {
  if (seconds === null || seconds === undefined) return '';
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}
