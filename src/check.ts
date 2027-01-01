import { readFileSync } from 'node:fs';
import { classifyChange } from './classify.ts';
import { conditionPairs, describeConditionPairs } from './condition-pairs.ts';
import { describeTests, failingBefore } from './failing-before.ts';
import { describeMutation, mutation } from './mutation.ts';
import { describeSkip, skipApplies } from './skip.ts';
import { describeAloneRun, describeBaseError, describeTestsKept, runTestsOnBaseAndHead, runTestsOnBaseWithPrTests, testsBaseOf, testsBeforeAfter, testsKept } from './test-runs.ts';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const STATUSES = ['met', 'missing', 'failed', 'skipped', 'unknown', 'error'];

// The exit code of exhibit check for each verdict (spec 7 and 9.8).
export const EXIT_CODES = Object.freeze({ meets_policy: 0, needs_person: 1, inconclusive: 1, error: 2 });

// The exit code of exhibit check for an exhibit (spec 9.8 and 10). In shadow mode it is always
// 0. In enforce mode it is the verdict's code, except that a skip (src/skip.ts) turns
// needs_person or inconclusive into 0. The verdict itself stays as it is.
export function exitCode(exhibit, { shadow = false } = {}) {
  if (shadow) return 0;
  return skipApplies(exhibit) ? 0 : EXIT_CODES[exhibit.verdict];
}

// A collector gets one requirement and the run's context, and gives back { status, details,
// how_to_fix }, and `flaky_tests` when it ran tests. These are the built-in ones. The mutation
// collector runs Stryker and mutmut in a worktree of the head of its own (src/mutation.ts), and the
// condition-pairs collector runs the tests with a recorder in a worktree of its own
// (src/condition-pairs.ts). The probe
// collector shares the head worktree of the check command, so the command adds it (src/probe.ts).
export const COLLECTORS = Object.freeze({
  'tests-before-after': testsBeforeAfter,
  'tests-kept': testsKept,
  'failing-before': failingBefore,
  mutation,
  'condition-pairs': conditionPairs
});

// Builds the exhibit, the content of evidence.json (spec 8.2), for one change.
//
// `change` holds the policy (as readPolicy returns it), `policyFile` ({ path, sha256 }), the
// changed paths `files`, the paths the change adds `added` (new files, not moved ones), what is known of the PR (`pr`: number, title, body, labels, branch, repo), where the fix
// signals came from (`signalsFrom`: `pr` or `branch`), `repo`, `prNumber`, and the `base` and
// `head` SHAs, and `cwd`, the clone, and `env` for the test command. `fixed` is { fix, fix_signal }
// when the caller asked the tracker already (spec 9.1). Without it, the fix signals classify `pr`. `skip` is the skip record
// from src/skip.ts, or null. It goes into the exhibit as it is, and never changes the verdict.
// `unanswered` is null, or { tracker, signal, key, reason } when the tracker could not say
// whether the PR's ticket is a bug (classifyWithTracker in src/fix-signals.ts).
//
// Each collector gets a context: `cwd`, `env`, `base`, `head`, the changed `files`, the policy's
// `settings` and `equivalentMutants`, and `testRuns()`, which runs the tests on the base and the
// head the first time it is called and gives back the same per-test results after that. So a later
// collector, such as failing-before, uses the same results and does not run the tests again.
// `runTests` makes those results. `baseWithPrTests(paths)` runs the tests on the base with those
// paths as they are on the head (spec 9.4). `runBaseWithPrTests` makes that run. It runs once for
// each set of paths, so two failing-before requirements share one run.
//
// A failing-before whose `when` names neither fix nor feature of this change is not needed
// (spec 8.1). It gets `skipped` with the reason, and no collector runs. This skip is no gap, so it
// does not stop meets_policy, and it does not count in checks_by_author. But when the tracker
// could not answer (`unanswered`) and the change is no fix, the PR may be a fix that only the
// tracker shows. So a failing-before skipped for want of a fix gives the tracker gap, and the
// verdict is needs_person, not a silent meets_policy (spec 9.1).
//
// Each requirement goes to the collector for its type. A collector that throws, or gives back no
// valid status, makes that requirement `error`, and the verdict `error`. The verdict is
// `meets_policy` only when every requirement is `met` and nothing else needs a person: a change
// to evidence.yml always needs a person (spec 15), and so does a change that no rule covers.
// It is `inconclusive` when every gap is `unknown`: nothing is missing and nothing failed, but
// Exhibit could not tell (spec 9.8). One gap of another status makes it `needs_person`.
//
// The base side of the test runs uses the merge base of `base` and `head`, the commit where the
// change's branch started (testsBaseOf in src/test-runs.ts), and `base` when git gives none. When
// a test run used a commit other than `base`, the exhibit names it in `tests_base`. The policy
// still comes from `base`. `change.testsBase` gives that commit instead: the judging step passes
// the one that the collecting step used (spec 9.17).
//
// `change.raw` is null, or the raw folder of the two steps (spec 9.17): { mode: 'record', dir }
// when the run also keeps raw results, and { mode: 'replay', dir } when it reads them and runs no
// command of the repo.
//
// `clock` gives milliseconds for duration_ms, and `now` the time for created_at. These and
// `environment` are the only parts of the result that can differ between two runs on the same
// commits.
export async function buildExhibit(change, { collectors = COLLECTORS, runTests = runTestsOnBaseAndHead, runBaseWithPrTests = runTestsOnBaseWithPrTests, clock = () => performance.now(), now = () => new Date(), environment = currentEnvironment() } = {}) {
  const files = [...new Set(change.files)].sort();
  const { classification, requirements } = classifyChange(change.policy, files, change.pr, change.policyFile.path, change.added ?? [], change.fixed, change.lines ?? null);
  const policyName = change.policyFile.path;
  const { has_default: hasDefault, size_person: sizePerson, ...shown } = classification;

  let testRuns;
  const raw = change.raw ?? null;
  const withPrTests = new Map();
  // The commit for the base side of the test runs, found when the first run asks for it.
  let testsBase;
  const baseForTests = () => (testsBase ??= change.testsBase ? Promise.resolve(change.testsBase) : change.cwd ? testsBaseOf(change.cwd, change.base, change.head) : Promise.resolve(change.base));
  const context = {
    cwd: change.cwd,
    env: change.env ?? process.env,
    base: change.base,
    head: change.head,
    files,
    settings: change.policy?.settings ?? {},
    // The mutants that a person marked as equivalent in the policy (spec 9.5).
    equivalentMutants: change.policy?.equivalent_mutants ?? [],
    // null, or { mode, dir }: the raw folder of the collecting and judging steps (spec 9.17).
    raw,
    testRuns: () => (testRuns ??= baseForTests().then((base) => runTests({ cwd: change.cwd, base, head: change.head, settings: change.policy?.settings ?? {}, env: change.env ?? process.env, raw }))),
    baseWithPrTests: (paths) => {
      const key = paths.join('\0');
      // Each set of paths has runs of its own in the raw folder: base-pr-tests, base-pr-tests-2.
      const name = withPrTests.size === 0 ? 'base-pr-tests' : `base-pr-tests-${withPrTests.size + 1}`;
      if (!withPrTests.has(key)) withPrTests.set(key, baseForTests().then((base) => runBaseWithPrTests({ cwd: change.cwd, base, head: change.head, paths, settings: change.policy?.settings ?? {}, env: change.env ?? process.env, raw: raw ? { ...raw, name } : null })));
      return withPrTests.get(key);
    }
  };

  const collected = [];
  const gaps = [];
  const flaky = new Set();
  const notNeeded = new Set();
  // Skipped only because the change is no fix, while the tracker could not say if it is one.
  const unanswered = change.unanswered ?? null;
  const waitsOnTracker = (requirement) => unanswered !== null && !classification.fix && requirement.not_needed && requirement.params.when.includes('fix');
  const trackerGap = requirements.some(waitsOnTracker);
  for (const requirement of requirements) {
    const started = clock();
    const reason = waitsOnTracker(requirement) ? requirement.not_needed.replace('This does not stop meets_policy.', `But ${unanswered.tracker} could not say whether ${unanswered.key} is a bug, so the tracker gap needs a person.`) : requirement.not_needed;
    const result = requirement.not_needed
      ? { status: 'skipped', details: { reason }, flaky_tests: [] }
      : await collect(collectors, requirement, context);
    for (const name of result.flaky_tests) flaky.add(name);
    const item = {
      type: requirement.type,
      params: requirement.params,
      kinds: requirement.kinds,
      status: result.status,
      details: result.details,
      author: requirement.author,
      duration_ms: Math.max(0, Math.round(clock() - started))
    };
    collected.push(item);
    if (requirement.not_needed) notNeeded.add(item);
    else if (item.status !== 'met') {
      gaps.push({
        type: item.type,
        ...(item.type === 'probe' ? { name: item.params.name } : {}),
        status: item.status,
        how_to_fix: result.how_to_fix ?? defaultHowToFix(item)
      });
    }
  }

  if (classification.policy_changed) {
    gaps.push({
      type: 'policy-change',
      status: 'missing',
      how_to_fix: `This change edits ${policyName}, the policy that Exhibit checks changes against. A change to the policy always needs a person, so that a builder cannot change the rules to pass its own PR. Ask a maintainer to review the policy change.`
    });
  }
  if (classification.used_default && !hasDefault) {
    gaps.push({
      type: 'no-rule',
      status: 'missing',
      how_to_fix: `No kind in ${policyName} matches the changed files, and ${policyName} has no default, so the policy says nothing about this change. Add a default, or a kind that matches these files, or ask a person to review it.`
    });
  }

  if (classification.person_paths.length > 0) {
    const paths = classification.person_paths;
    const shown = paths.slice(0, PATHS_LISTED).join(', ');
    const more = paths.length > PATHS_LISTED ? `, and ${paths.length - PATHS_LISTED} more` : '';
    gaps.push({
      type: 'person-path',
      status: 'missing',
      how_to_fix: `This change touches ${paths.length === 1 ? 'a path' : 'paths'} that ${policyName} says always ${paths.length === 1 ? 'needs' : 'need'} a person (person_paths), whatever the evidence says: ${shown}${more}. Ask a maintainer to review the change.`
    });
  }
  if (sizePerson !== null) {
    gaps.push({
      type: 'size',
      status: 'missing',
      how_to_fix: `This change has ${classification.changed_lines} changed lines, and ${policyName} says a change with more than ${sizePerson} always needs a person (size.tiers). Ask a maintainer to review the change, or split it into smaller PRs.`
    });
  }

  if (trackerGap) {
    gaps.push({
      type: 'tracker',
      status: 'missing',
      how_to_fix: `${unanswered.tracker} could not say whether ${unanswered.key} is a bug, so Exhibit cannot tell whether this PR is a fix, and the failing-before for fixes did not run. ${unanswered.reason} Fix the cause named above, and run exhibit check again, or ask a person to check whether the PR fixes a bug and, if it does, that a test in it fails before the change.`
    });
  }

  const statuses = collected.map((item) => item.status);
  // Every gap is `unknown`: nothing is missing and nothing failed, but Exhibit could not tell.
  const onlyUnknown = gaps.length > 0 && gaps.every((gap) => gap.status === 'unknown');
  const verdict = statuses.includes('error') ? 'error' : gaps.length === 0 ? 'meets_policy' : onlyUnknown ? 'inconclusive' : 'needs_person';

  // Set only when a test run asked for its base commit, and that commit is not `base`.
  const ranOn = testsBase ? await testsBase : change.base;

  return {
    exhibit_version: pkg.version,
    policy: change.policyFile,
    repo: change.repo,
    pr: change.prNumber,
    base: change.base,
    head: change.head,
    ...(ranOn !== change.base ? { tests_base: ranOn } : {}),
    classification: { ...shown, signals_from: change.signalsFrom },
    requirements: collected,
    verdict,
    gaps,
    skip: change.skip ?? null,
    checks_by_author: {
      builder: collected.filter((item) => item.author === 'builder' && !notNeeded.has(item)).length,
      hidden: collected.filter((item) => item.author === 'hidden' && !notNeeded.has(item)).length
    },
    flaky_tests: [...flaky].sort(),
    environment,
    created_at: now().toISOString()
  };
}

// Runs one collector. Any throw, or a reply with no valid status, is an `error`: Exhibit failed,
// so the requirement must not count as met.
async function collect(collectors, requirement, context) {
  const collector = collectors[requirement.type];
  try {
    if (typeof collector !== 'function') throw new Error(`no collector for ${requirement.type}`);
    const result = await collector(requirement, context);
    if (!result || !STATUSES.includes(result.status)) throw new Error(`the ${requirement.type} collector gave back no valid status (${JSON.stringify(result?.status)})`);
    return { status: result.status, details: result.details ?? {}, how_to_fix: result.how_to_fix, flaky_tests: result.flaky_tests ?? [] };
  } catch (error) {
    return {
      status: 'error',
      details: { message: error.message },
      flaky_tests: [],
      how_to_fix: `Exhibit failed while it collected this evidence: ${error.message}. Fix the cause and run exhibit check again. If the cause is in Exhibit, report it as an Exhibit issue.`
    };
  }
}

function defaultHowToFix(item) {
  const what = item.type === 'probe' ? `the probe ${item.params.name}` : item.type;
  if (item.status === 'failed') return `The evidence for ${what} failed. Fix the change so that it passes, and run exhibit check again.`;
  if (item.status === 'error') return `Exhibit failed while it collected ${what}. Run exhibit check again.`;
  return `The evidence for ${what} is ${item.status}. Add it, and run exhibit check again.`;
}

// The Bun version without its patch number, and the OS, so two runs on the same machine give the
// same text. Exhibits made before Exhibit moved to Bun name the Node major version in node instead.
export function currentEnvironment() {
  return { bun: `${process.versions.bun.split('.').slice(0, 2).join('.')}.x`, os: process.platform };
}

// How many person paths a gap names. The exhibit lists them all in classification.person_paths.
const PATHS_LISTED = 5;

export const VERDICT_WORDS = {
  meets_policy: 'meets the policy',
  needs_person: 'needs a person',
  inconclusive: 'cannot tell',
  error: 'Exhibit failed'
};

// The summary.md for an exhibit: the verdict, the change, each requirement, and each gap with how
// to fix it, in plain words. It holds no time, so two runs on the same commits give the same file.
// With `shadow`, it says that the check exits 0 whatever the verdict (spec 10). Each of `notes` is
// one more line under the change, such as why the tracker:jira signal could not match (spec 9.1).
export function renderSummary(exhibit, { shadow = false, notes = [] } = {}) {
  const c = exhibit.classification;
  const lines = [];
  lines.push(`# Exhibit check: ${VERDICT_WORDS[exhibit.verdict]}`, '');
  lines.push(...verdictLines(exhibit, shadow));
  const skip = describeSkip(exhibit, { enforce: !shadow });
  if (skip.length > 0) lines.push(...skip.flatMap((line) => [line, '']));
  const pr = exhibit.pr === null ? '' : ` PR ${exhibit.pr}${exhibit.repo ? ` in ${exhibit.repo}` : ''}.`;
  // The base branch moved on after the change's branch started, so the base tests ran on the start.
  const testsBase = exhibit.tests_base ? ` The tests of the base ran on ${exhibit.tests_base.slice(0, 7)}, the commit where this change's branch started.` : '';
  lines.push(`Base ${exhibit.base.slice(0, 7)}, head ${exhibit.head.slice(0, 7)}.${pr}${testsBase}`, '');

  lines.push('## The change', '');
  if (c.kinds.length > 0) lines.push(`- Kinds of change: ${c.kinds.join(', ')}.`);
  else if (exhibit.gaps.some((gap) => gap.type === 'no-rule')) lines.push('- No kind of change matched the changed files, and the policy has no default, so no rule covers this change.');
  else lines.push('- No kind of change matched the changed files, so the default rules apply.');
  lines.push(`- Risk: ${c.risk}.`);
  if (typeof c.changed_lines === 'number') {
    const tiers = (c.size_tiers ?? []).length === 0 ? '' : ` More than ${c.size_tiers.join(' and ')}, so the policy's rules for that size apply.`;
    lines.push(`- Changed lines: ${c.changed_lines}.${tiers}`);
  }
  lines.push(`- Fix: ${c.fix ? `yes, from the signal ${c.fix_signal}` : 'no'}. Feature: ${c.feature ? `yes, from the signal ${c.feature_signal}` : 'no'}.`);
  for (const note of notes) lines.push(`- ${note.charAt(0).toUpperCase()}${note.slice(1)}`);
  if (c.signals_from === 'branch') {
    lines.push('- Exhibit knew only the branch name, not the PR\'s title, body or labels, so a fix or feature that only they show was not seen. Run exhibit check with --pr N to read them from the forge.');
  }
  lines.push(`- Merge without reading: ${c.merge_without_reading}.`, '');

  lines.push('## Requirements', '');
  if (exhibit.requirements.length === 0) lines.push('The policy asks for no evidence for this change.');
  for (const item of exhibit.requirements) {
    const name = item.type === 'probe' ? ` ${item.params.name}` : '';
    const hidden = item.author === 'hidden' ? ', hidden check' : '';
    lines.push(`- ${item.type}${name} (from ${item.kinds.join(', ')}${hidden}): ${item.status}.${probeFiles(item)}${otherDetails(item)}`);
  }
  if (exhibit.requirements.some((item) => probeFiles(item) !== '')) {
    lines.push('', 'The probe files are in .exhibit in the repo. In GitHub Actions, they are in the workflow artifact named exhibit.');
  }
  lines.push('');

  lines.push('## Gaps', '');
  if (exhibit.gaps.length === 0) lines.push('None. Every requirement is met.');
  exhibit.gaps.forEach((gap, i) => {
    const name = gap.name ? ` ${gap.name}` : '';
    lines.push(`${i + 1}. ${gap.type}${name}: ${gap.status}. ${gap.how_to_fix}`);
  });
  if (exhibit.gaps.some((gap) => gap.status === 'unknown')) {
    lines.push('', 'An unknown requirement counts as not met: Exhibit ran the check and could not tell. The verdict is inconclusive when every gap is unknown, and needs_person when one is not.');
  }
  if (exhibit.gaps.some((gap) => gap.status === 'skipped')) {
    lines.push('', 'A skipped requirement counts as not met: the verdict is meets_policy only when every requirement is met.');
  }
  return lines.join('\n') + '\n';
}

// More words for a requirement's line in summary.md: the tests that failing-before found, why
// a requirement was not needed, the catch rate and the surviving mutants, the cases that no test
// tries, or that the base gave no test results.
function otherDetails(item) {
  if (item.type === 'mutation') return describeMutation(item.details);
  if (item.type === 'tests-before-after') return describeBaseError(item.details, item.status) + describeAloneRun(item.details);
  if (item.type === 'tests-kept') return describeTestsKept(item.details);
  if (item.type === 'condition-pairs') return describeConditionPairs(item.details);
  if (item.type !== 'failing-before') return '';
  if (item.status === 'skipped' && typeof item.details.reason === 'string') return ` ${item.details.reason}`;
  return describeTests(item.details);
}

// The paths of a probe's output and artifacts, for its line in summary.md. They are plain paths,
// not links: in the GitHub job summary, a relative link leads nowhere, because the files are in the
// workflow artifact. A line after the list says where to find them. A hidden probe has none.
function probeFiles(item) {
  if (item.type !== 'probe' || item.author === 'hidden') return '';
  const parts = [];
  if (item.details.output) parts.push(` Output: ${codePath(item.details.output)}.`);
  const artifacts = item.details.artifacts ?? [];
  if (artifacts.length > 0) parts.push(` Artifacts: ${artifacts.map((artifact) => codePath(artifact.copy)).join(', ')}.`);
  return parts.join('');
}

// A path as inline code, with more backticks around it than any run inside it.
function codePath(path) {
  const longest = Math.max(0, ...(path.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = longest > 0 ? ' ' : '';
  return `${fence}${pad}${path}${pad}${fence}`;
}

// The summary.md for a check that failed before it had a verdict, such as a bad argument, a bad
// policy or a commit that is not in the clone. The verdict is error, and `message` says why. In
// CI, this is the job summary, so a broken setup shows there, in shadow mode too.
export function renderErrorSummary(message, { shadow = false } = {}) {
  const lines = [`# Exhibit check: ${VERDICT_WORDS.error}`, ''];
  lines.push(...verdictLines({ verdict: 'error', skip: null }, shadow));
  lines.push(REASON_LINE, '');
  lines.push(...message.split('\n').map((line) => (line === '' ? '' : `${REASON_INDENT}${line}`)));
  return lines.join('\n') + '\n';
}

const REASON_LINE = 'Exhibit could not finish the check, so it wrote no evidence.json. The reason:';
const REASON_INDENT = '    ';

// The reason in a summary.md that renderErrorSummary wrote, as it was given, or null when the text
// is not such a summary. exhibit publish reads it, to post the reason on the PR.
export function readErrorReason(summary) {
  const lines = summary.split('\n');
  const start = lines.indexOf(REASON_LINE);
  if (start === -1) return null;
  const reason = lines.slice(start + 1).map((line) => (line.startsWith(REASON_INDENT) ? line.slice(REASON_INDENT.length) : line)).join('\n').trim();
  return reason === '' ? null : reason;
}

// The verdict line, with the exit code that exhibit check gives for `exhibit`, and in shadow mode a line that
// says why that code is 0.
function verdictLines(exhibit, shadow) {
  const lines = [`Verdict: **${exhibit.verdict}** (exit code ${exitCode(exhibit, { shadow })}).`, ''];
  if (shadow) lines.push('Shadow mode: nothing waits on this verdict, so the check exits 0 whatever it is.', '');
  return lines;
}
