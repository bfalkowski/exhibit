import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { buildExhibit, COLLECTORS, exitCode, renderErrorSummary, renderSummary } from '../check.ts';
import { PAIRS_DIR } from '../condition-pairs.ts';
import { MUTATION_DIR } from '../mutation.ts';
import { TESTS_DIR } from '../test-runs.ts';
import { checkExhibit } from '../exhibit-schema.ts';
import { classifyWithTracker, withOldNames } from '../fix-signals.ts';
import { GITHUB_FORGE } from '../github.ts';
import { connectTracker, JIRA_TRACKER } from '../jira.ts';
import { DEFAULT_POLICY, missingPolicy, parsePolicy, policyPath } from '../policy.ts';
import { DEFAULT_PROBE_TIMEOUT_SECONDS, probeResult, runProbeRaw, stopAllGroups, stopped } from '../probe.ts';
import { readSkip, SKIP_LABEL, skipApplies } from '../skip.ts';
import { describeError, ToolError } from '../tool-error.ts';
import { worktreeOnDemand } from '../worktree.ts';

const run = promisify(execFile);
const OUTPUT = { evidence: '.exhibit/evidence.json', summary: '.exhibit/summary.md' };
// The folder for each probe's output and artifacts (spec 9.6).
const PROBES = '.exhibit/probes';
// The folder for the raw results of the collecting step (spec 9.17), and the folder in it for the
// probe records.
export const RAW_DIR = '.exhibit/raw';
const RAW_PROBES = 'probes';
// The file in the raw folder that says which commits the results are for.
const RAW_RUN = 'run.json';
const usage = (mode) => {
  const more = `${mode === 'judge' ? ' [--results DIR]' : ''}${mode === 'check' ? ' [--test-cache DIR]' : ''} [--policy FILE] [--shadow]${mode === 'collect' ? '' : ' [--json]'}`;
  return `Usage: exhibit ${mode} --base REF [--head REF] [--repo owner/name]${more}, or exhibit ${mode} --pr N --repo owner/name${more}`;
};

// `exhibit check --base REF [--head REF]`, or `exhibit check --pr N --repo owner/name`
// Classifies the change from base to head, works out what the policy needs, collects the evidence,
// and writes .exhibit/evidence.json and .exhibit/summary.md (spec 7, 8.2 and 9.8).
// It returns the exit code: 0 for meets_policy, 1 for needs_person and for inconclusive, 2 for
// error, and 0 for needs_person or inconclusive with a skip.
//
// The changed paths come from git, from the merge base of base and head to head, so both commits
// must be in the clone. With --pr, the forge gives the base, the head, and the PR's title, body,
// labels and branch for the fix signals. Without it, only the local branch name is known.
// With --pr and tracker:jira in the fix signals, it asks Jira whether the PR's ticket is a bug
// (spec 9.1), with the token in JIRA_API_TOKEN. With no token, or when Jira could not answer for
// that ticket, the signal does not match, and summary.md says why in one line. Then the PR may
// still be a fix, so a failing-before with `when: [fix]` that this left out gives the tracker
// gap, and the verdict is needs_person. A refused token or a rate limit stops the run with the
// verdict error.
//
// The policy comes from the base commit, not from the files on disk (spec 8.1). --policy FILE
// reads it from that path in the repo, in place of evidence.yml.
//
// It removes the old evidence.json, summary.md, probe files, test logs, mutation logs and condition-pairs logs first. So when the run fails before
// it can write them, no old file is left to be read as this run's verdict. Any failure that is not
// a verdict then writes a summary.md that says the verdict is error and why, and throws. The CLI
// prints it and exits 2.
//
// With --pr, a PR can carry a skip (src/skip.ts): the label exhibit-skip and a line in its body
// that gives the reason. The exhibit records it, with who added the label, and the verdict stays
// the same. Without --shadow, a skip on needs_person gives exit code 0 (spec 9.8).
//
// --shadow is shadow mode (spec 10): the run is the same, and the files say the same verdict, but
// the exit code is 0 for every verdict, error too. A failure that is not a verdict is printed here
// and gives 0 as well. So a CI step in shadow mode never fails on Exhibit, and summary.md shows
// what went wrong.
export function check(argv, io) {
  return runMode('check', argv, io);
}

// `exhibit collect`, the first of the two steps (spec 9.17). It takes the arguments of
// `exhibit check`, runs the test command and the probes as check does, and keeps their raw
// results in .exhibit/raw: for each run of the test command its JUnit file and how the command
// ended, and for each probe how its command ended and which artifacts it wrote. It writes no
// evidence.json and no summary.md, so it gives no verdict, and its exit code is 0 unless the run
// itself fails. It does not run mutation or condition-pairs: the judging step cannot read those.
export function collect(argv, io) {
  return runMode('collect', argv, io);
}

// `exhibit judge`, the second step (spec 9.17). It takes the arguments of `exhibit check`, and
// --results DIR, the raw folder of `exhibit collect`, .exhibit/raw when left out. It reads the
// policy from the base commit, classifies the change from git, and judges each requirement from
// the raw results. It runs no command of the repo and makes no worktree. It writes evidence.json
// and summary.md, and gives the exit codes of check. An evidence.json that is there already is
// removed first and never read.
export function judge(argv, io) {
  return runMode('judge', argv, io);
}

async function runMode(mode, argv, { env, cwd, fetch, stdout, stderr = process.stderr, collectors }) {
  // Remove the old files before anything can fail, a bad argument too. The judging step keeps
  // the files of the collecting step, and removes only an old verdict.
  const old = mode === 'judge' ? Object.values(OUTPUT) : [...Object.values(OUTPUT), PROBES, TESTS_DIR, MUTATION_DIR, PAIRS_DIR, ...(mode === 'collect' ? [RAW_DIR] : [])];
  await Promise.all(old.map((file) => rm(join(cwd, file), { recursive: true, force: true })));
  // Read before the other arguments, so a bad argument in shadow mode gives 0 too.
  const shadow = argv.includes('--shadow');
  try {
    return await runCheck(argv, { env, cwd, fetch, stdout, collectors, shadow, mode });
  } catch (error) {
    // A stop came (spec 9.6). The signal handler ends the run, so write no summary for it.
    if (stopped()) return waitForever();
    const message = describeError(error);
    // The collecting step gives no verdict, so it writes no summary.
    if (mode === 'collect') {
      if (!shadow) throw error;
      stderr.write(`exhibit: ${message}\nexhibit: shadow mode, so the exit code is 0. The raw results are not complete.\n`);
      return 0;
    }
    await mkdir(join(cwd, '.exhibit'), { recursive: true })
      .then(() => writeFile(join(cwd, OUTPUT.summary), renderErrorSummary(message, { shadow })))
      // The error that stopped the run says more than one about the summary, so it wins.
      .catch(() => {});
    if (!shadow) throw error;
    stderr.write(`exhibit: ${message}\nexhibit: verdict: error\nexhibit: shadow mode, so the exit code is 0. ${OUTPUT.summary} says why.\n`);
    return 0;
  }
}

async function runCheck(argv, { env, cwd, fetch, stdout, collectors, shadow, mode }) {
  // GitHub is the only forge today, so the command picks its module first and asks it the rest.
  const forgeModule = GITHUB_FORGE;
  const options = parseOptions(argv, forgeModule, mode);

  let refs;
  if (options.pr !== null) {
    const token = env[forgeModule.tokenEnv];
    if (!token) throw new ToolError(`${forgeModule.tokenEnv} is not set. --pr reads the PR from ${forgeModule.displayName}, so set it to a token that can read the repo, for example ${forgeModule.tokenExample}.`);
    const forge = forgeModule.connect({ repo: options.repo, token, fetch });
    const pull = await forge.pull(options.pr);
    const prNumber = options.pr;
    refs = {
      base: pull.baseSha,
      head: pull.headSha,
      pr: { number: options.pr, title: pull.title ?? '', body: pull.body, labels: pull.labels, branch: pull.headRef ?? '', repo: options.repo },
      signalsFrom: 'pr',
      hint: `Fetch it first, for example with git fetch origin pull/${options.pr}/head ${pull.baseRef ?? ''}`.trimEnd() + '.',
      labelAddedBy: () => forge.labelAddedBy(prNumber, SKIP_LABEL),
      // A revert body can name the repo by an old name, so the revert signal asks the forge.
      withOldNames: (pr, signals) => withOldNames(pr, signals, forge)
    };
  } else {
    refs = { base: options.base, head: options.head, pr: { number: null, title: '', labels: [], branch: await localBranch(cwd, options) }, signalsFrom: 'branch', hint: 'Check the name, or fetch it first.' };
  }

  const base = await commitSha(cwd, refs.base, refs.hint);
  const head = await commitSha(cwd, refs.head, refs.hint);
  // Only a PR can carry a skip: without --pr, Exhibit knows no labels and no body.
  const skip = refs.labelAddedBy ? await readSkip(refs.pr, { head, labelAddedBy: refs.labelAddedBy }) : null;
  const { policy, policyFile } = await policyAtBase(cwd, { base, head }, options.policy, options.policyGiven);
  const files = (await git(cwd, ['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`])).split('\0').filter((path) => path !== '');
  // The new files, for the feature rule (spec 9.1). Here git looks for renames, so a file that
  // only moves is not a new file.
  const added = (await git(cwd, ['diff', '--name-only', '--find-renames', '--diff-filter=A', '-z', `${base}...${head}`])).split('\0').filter((path) => path !== '');
  // The changed lines of each file, added plus removed, for the rules by size (spec 9.1). git
  // gives "-" for a binary file, which counts as 0.
  const lines = new Map();
  const numstat = (await git(cwd, ['diff', '--numstat', '--no-renames', '-z', `${base}...${head}`])).split('\0').filter((record) => record !== '');
  for (const record of numstat) {
    const [addedLines, removedLines, ...path] = record.split('\t');
    lines.set(path.join('\t'), (Number(addedLines) || 0) + (Number(removedLines) || 0));
  }
  // Only with --pr: without it, the title is unknown, and the branch alone is no PR (spec 9.1).
  const notes = [];
  let fixed;
  let unanswered = null;
  if (options.pr !== null) {
    const { tracker: connected, note } = connectTracker(policy.settings, { env, fetch });
    if (note) notes.push(note);
    // With no token, a tracker that cannot ask, so the classifier can say which key it could not check.
    const tracker = connected ?? (note ? JIRA_TRACKER.connect({ settings: policy.settings.jira, fetch }) : null);
    const pr = await refs.withOldNames(refs.pr, policy.settings.fix_signals);
    const result = await classifyWithTracker(pr, policy.settings.fix_signals, tracker);
    if (result.problem) notes.push(result.problem);
    fixed = result.classification;
    if (result.unanswered) unanswered = { ...result.unanswered, tracker: tracker.displayName };
  }

  // The raw folder of the two steps (spec 9.17). The judging step reads it only when its run.json
  // names these two commits, so the results of another change are never judged as this one.
  // With --test-cache, exhibit check keeps each run of the test command, and reads a kept run in
  // place of a new one (spec 9.3). The key leaves out the policy file.
  const testCache = options.testCache === null ? null : { mode: 'cache', dir: resolve(cwd, options.testCache), policyPath: policyFile.path, stats: { read: 0, kept: 0 } };
  const raw = mode === 'collect' ? { mode: 'record', dir: join(cwd, RAW_DIR) } : mode === 'judge' ? { mode: 'replay', dir: resolve(cwd, options.results) } : testCache;
  // The judging step names the commit that the collecting step ran the base tests on.
  const testsBase = mode === 'judge' ? await checkCollectedFor(raw.dir, options.results, { base, head }) : null;

  // The head worktree for probes is made only when a probe asks for it, and removed at the end.
  const headWorktree = worktreeOnDemand(cwd, head);
  const stopOnSignal = onStopSignal(() => headWorktree.remove());
  let exhibit;
  try {
    const timeoutSeconds = policy.settings.probe_timeout_seconds ?? DEFAULT_PROBE_TIMEOUT_SECONDS;
    const own = mode === 'judge'
      ? { probe: probeFromRaw({ dir: raw.dir, shownDir: options.results, timeoutSeconds }), mutation: notFromRaw('mutation'), 'condition-pairs': notFromRaw('condition-pairs') }
      : mode === 'collect'
        ? { probe: probeCollector({ cwd, headWorktree, timeoutSeconds, rawDir: raw.dir }), mutation: notCollected, 'condition-pairs': notCollected }
        : { probe: probeCollector({ cwd, headWorktree, timeoutSeconds }) };
    const all = collectors ?? { ...COLLECTORS, ...own };
    exhibit = await buildExhibit({ cwd, env, policy, policyFile, files, added, lines, pr: refs.pr, fixed, signalsFrom: refs.signalsFrom, repo: options.repo, prNumber: options.pr, base, head, skip, unanswered, raw, testsBase }, { collectors: all });
  } finally {
    stopOnSignal.off();
    await headWorktree.remove();
  }
  // A stop can come after the last probe has ended, while the other collectors still finish. The
  // signal handler then removes the head worktree and exits, so this run writes nothing (spec 9.6).
  if (stopped()) return waitForever();
  if (mode === 'collect') {
    // The exhibit of this step is dropped: only the judging step gives a verdict.
    await mkdir(raw.dir, { recursive: true });
    await writeFile(join(raw.dir, RAW_RUN), JSON.stringify({ base, head, ...(exhibit.tests_base ? { tests_base: exhibit.tests_base } : {}) }, null, 2) + '\n');
    stdout.write(`Collected the raw results for ${base.slice(0, 7)}...${head.slice(0, 7)} in ${RAW_DIR}. They hold no verdict. Run exhibit judge to get it.\n`);
    return 0;
  }
  const problems = checkExhibit(exhibit);
  if (problems.length > 0) throw new ToolError(`the exhibit does not fit its schema, so ${OUTPUT.evidence} was not written:\n  ${problems.join('\n  ')}\nReport this as an Exhibit issue.`);

  await writeTogether(cwd, [
    [OUTPUT.evidence, JSON.stringify(exhibit, null, 2) + '\n'],
    [OUTPUT.summary, renderSummary(exhibit, { shadow, notes })]
  ]);

  const code = exitCode(exhibit, { shadow });
  if (options.json) {
    stdout.write(JSON.stringify({ verdict: exhibit.verdict, exit_code: code, gaps: exhibit.gaps.length, evidence: OUTPUT.evidence, summary: OUTPUT.summary, ...(testCache ? { test_cache: testCache.stats } : {}) }) + '\n');
  } else {
    const gaps = exhibit.gaps.length === 0 ? 'No gaps.' : `${exhibit.gaps.length} ${exhibit.gaps.length === 1 ? 'gap' : 'gaps'}, listed with how to fix ${exhibit.gaps.length === 1 ? 'it' : 'them'} in ${OUTPUT.summary}.`;
    stdout.write(`Verdict: ${exhibit.verdict}. ${gaps}\nWrote ${OUTPUT.evidence} and ${OUTPUT.summary}.\n`);
    if (testCache) stdout.write(`Test cache: read ${runs(testCache.stats.read)} of the test command from ${options.testCache}, and made and kept ${runs(testCache.stats.kept)}.\n`);
    if (shadow) stdout.write('Shadow mode: nothing waits on this verdict, so the exit code is 0.\n');
    else if (skipApplies(exhibit)) stdout.write(`The PR carries a skip, so the exit code is 0. Reason: ${exhibit.skip.reason}\n`);
  }
  return code;
}

const runs = (n) => `${n} ${n === 1 ? 'run' : 'runs'}`;

// While the collectors run, a Ctrl-C (SIGINT), a SIGTERM or a closing terminal (SIGHUP) stops
// Exhibit in a clean way (spec 9.6). A probe, a test run, settings.mutation_setup, Stryker and mutmut each
// run in a process group of their own, so the signal does not reach them. src/probe.ts kills those
// groups on its own, but it then ends Exhibit by the signal at once, and no finally block runs. So
// this handler kills every group that runInGroup started (stopAllGroups), and runs `cleanUp`,
// which removes the head worktree of the probes. Then it removes its listeners and sends the
// signal to Exhibit again, so Exhibit ends by that signal, and a shell shows the usual code: 130
// for SIGINT, 143 for SIGTERM and 129 for SIGHUP. A second signal while it cleans up changes
// nothing. `off()` removes the handlers.
export function onStopSignal(cleanUp) {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let stopping = false;
  const off = () => signals.forEach((signal) => process.off(signal, handler));
  function handler(signal) {
    if (stopping) return;
    stopping = true;
    stopAllGroups();
    cleanUp()
      .catch(() => {})
      .finally(() => {
        off();
        process.kill(process.pid, signal);
      });
  }
  for (const signal of signals) process.on(signal, handler);
  return { off };
}

// A promise that never settles. After a stop, the run waits on it, and the signal handler exits.
function waitForever() {
  return new Promise(() => {});
}

// The collector for probe requirements. Each probe runs in the head worktree, made clean again
// before each probe, so no probe sees the files of the one before it. Each keeps its files in its
// own folder under .exhibit/probes, named after the probe. Each gets the run's env, as the test
// command does, but with a fresh folder of its own as TMPDIR, TMP, TEMP and HOME (runProbe).
// With `rawDir`, the collecting step, each probe also leaves its raw result in that folder, as
// probes/NAME.json, for the judging step (spec 9.17).
export function probeCollector({ cwd, headWorktree, timeoutSeconds, rawDir = null }) {
  const used = new Set();
  return async (requirement, context) => {
    const folder = folderName(requirement.params.name, used);
    const outPath = `${PROBES}/${folder}`;
    const probe = { ...requirement.params, hidden: requirement.author === 'hidden' };
    const options = { worktree: await headWorktree.fresh(), outDir: join(cwd, outPath), outPath, timeoutSeconds, env: context.env };
    const record = await runProbeRaw(probe, options);
    if (rawDir !== null) {
      await mkdir(join(rawDir, RAW_PROBES), { recursive: true });
      await writeFile(join(rawDir, RAW_PROBES, `${folder}.json`), JSON.stringify(record, null, 2) + '\n');
    }
    return probeResult(probe, record, options);
  };
}

// The collector for probe requirements in the judging step. It runs nothing. It reads the record
// that the collecting step kept for the probe, and judges it as probeResult does. Only how the
// command ended and the names of the missing artifacts come from the record. The artifacts are
// the ones that the base's policy names, so no other text from the record reaches the exhibit.
export function probeFromRaw({ dir, shownDir, timeoutSeconds }) {
  const used = new Set();
  return async (requirement) => {
    const folder = folderName(requirement.params.name, used);
    const outPath = `${PROBES}/${folder}`;
    const shown = `${shownDir}/${RAW_PROBES}/${folder}.json`;
    const cannot = (why) => ({
      status: 'error',
      details: { message: `${shown} ${why}` },
      how_to_fix: `Exhibit judges from collected results, and ${shown} ${why}, so it cannot judge the probe ${requirement.params.name}. Run exhibit collect again on the same commits, and give its folder to exhibit judge.`
    });
    let record;
    try {
      record = JSON.parse(await readFile(join(dir, RAW_PROBES, `${folder}.json`), 'utf8'));
    } catch (error) {
      return cannot(error.code === 'ENOENT' ? 'is not there' : `cannot be read: ${error.message}`);
    }
    const exit = record?.exit;
    const fits = exit !== null && typeof exit === 'object' && (exit.code === null || Number.isInteger(exit.code)) && typeof exit.timedOut === 'boolean'
      && Array.isArray(record.missing_artifacts);
    if (!fits) return cannot('is not a probe record');
    const hidden = requirement.author === 'hidden';
    const declared = requirement.params.artifacts ?? [];
    const missing = declared.filter((path) => record.missing_artifacts.includes(path));
    const copied = hidden ? [] : declared.filter((path) => !missing.includes(path)).map((path) => ({ path, copy: `${outPath}/artifacts/${posix.normalize(path)}` }));
    return probeResult(
      { ...requirement.params, hidden },
      { exit: { code: exit.code, signal: typeof exit.signal === 'string' ? exit.signal : null, timedOut: exit.timedOut }, artifacts: copied, missing_artifacts: missing },
      { outPath, timeoutSeconds }
    );
  };
}

// In the collecting step, mutation and condition-pairs do not run. The exhibit of that step is
// dropped, so this status reaches no file.
async function notCollected() {
  return { status: 'skipped', details: { reason: 'The collecting step does not run this.' } };
}

// In the judging step, mutation and condition-pairs give error: their raw results are not kept
// yet, and the judging step must not run them, because they run the code of the PR.
function notFromRaw(type) {
  return async () => ({
    status: 'error',
    details: { message: `exhibit judge cannot judge ${type} from collected results.` },
    how_to_fix: `exhibit judge runs no code of the PR, and ${type} needs to run it. exhibit collect does not keep raw results for ${type} yet. Use exhibit check for a change that needs ${type}, or take ${type} out of the policy for the repos that judge in a step of their own.`
  });
}

// Stops the judging step when the raw folder is not there, or is for other commits. It gives back
// the commit that the collecting step ran the base tests on: `tests_base` in run.json, or `base`
// when run.json has none.
async function checkCollectedFor(dir, shown, { base, head }) {
  let run;
  try {
    run = JSON.parse(await readFile(join(dir, RAW_RUN), 'utf8'));
  } catch (error) {
    const why = error.code === 'ENOENT' ? 'is not there' : `cannot be read: ${error.message}`;
    throw new ToolError(`${shown}/${RAW_RUN} ${why}, so ${shown} holds no collected results. Run exhibit collect first, and give its folder with --results.`);
  }
  if (run?.base !== base || run?.head !== head) {
    const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 7) : 'no commit');
    throw new ToolError(`the results in ${shown} were collected for ${short(run?.base)}...${short(run?.head)}, and this change is ${base.slice(0, 7)}...${head.slice(0, 7)}. Run exhibit collect again on these commits.`);
  }
  if (run.tests_base === undefined) return base;
  if (typeof run.tests_base !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(run.tests_base)) {
    throw new ToolError(`${shown}/${RAW_RUN} has a tests_base that is not a commit SHA, so Exhibit cannot tell which commit the base tests ran on. Run exhibit collect again on these commits.`);
  }
  return run.tests_base;
}

// A folder name from a probe name: letters, digits, dot, dash and underscore only, never "." or
// "..", and not one that an earlier probe in this run took. Case does not count, because on
// macOS a folder named A is the same folder as a.
function folderName(name, used) {
  let base = name.replace(/[^A-Za-z0-9._-]/g, '-');
  if (/^\.*$/.test(base)) base = `probe${base}`;
  let folder = base;
  for (let i = 2; used.has(folder.toLowerCase()); i += 1) folder = `${base}-${i}`;
  used.add(folder.toLowerCase());
  return folder;
}

// The branch name for the fix signals, when only git is known: the --head ref when it names a
// local branch, or the checked-out branch when the head is HEAD. Otherwise no branch is known.
async function localBranch(cwd, options) {
  try {
    if (options.head !== 'HEAD') {
      await git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${options.head}`]);
      return options.head;
    }
    return (await git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim();
  } catch {
    return '';
  }
}

async function commitSha(cwd, ref, hint) {
  // A ref that starts with "-" would reach git as an option.
  if (ref.startsWith('-')) throw new ToolError(`${ref} is not a commit name.`);
  try {
    return (await git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
  } catch {
    throw new ToolError(`${ref} is not a commit in this clone. ${hint}`);
  }
}

async function git(cwd, args) {
  try {
    const { stdout } = await run('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const reason = String(error.stderr ?? '').trim().split('\n')[0] || error.message;
    throw new ToolError(`git ${args[0]} failed: ${reason}`);
  }
}

// The policy as the base commit has it, not as the files on disk have it, so a change cannot
// change the rules that check it (spec 8.1 and 15). A change to the policy file is still a
// policy-change gap. It returns the policy, as parsePolicy gives it, and policyFile: the path and
// the SHA-256 of the file's bytes in the base commit, or null when the base has no such file.
// A file that --policy names must be in the base or the head commit. Only in the head, the PR
// adds the policy, so it gets the policy-change gap. In neither, the path is most likely a typo.
async function policyAtBase(cwd, { base, head }, path, given) {
  const short = base.slice(0, 7);
  let bytes = null;
  const entry = await treeEntry(cwd, base, path);
  if (entry !== null) {
    if (entry.type !== 'blob') throw new ToolError(`${path} in the base commit ${short} is a ${entry.type === 'tree' ? 'folder' : entry.type}, not a file. Give --policy the path of the policy file.`);
    // A link is refused, not followed. A change to the file it points to would not show as a
    // change to the policy file, so the policy-change gap would miss it (spec 8.1).
    if (entry.mode === '120000') throw new ToolError(`${path} in the base commit ${short} is a symlink. Exhibit does not follow it. Give --policy the path of the real file.`);
    bytes = await gitBytes(cwd, ['cat-file', 'blob', entry.blob]);
  } else {
    // git finds no file at a path that goes through a linked folder. Say that the link is the
    // cause, so the run does not go on as if the base had no policy.
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const folder = parts.slice(0, i).join('/');
      const parent = await treeEntry(cwd, base, folder);
      if (parent === null) break;
      if (parent.mode === '120000') throw new ToolError(`${folder} in the base commit ${short} is a symlink, so ${path} goes through it. Exhibit does not follow it. Give --policy the path of the real file.`);
    }
    if (given && (await treeEntry(cwd, head, path)) === null) {
      throw new ToolError(missingPolicy(path, `neither the base commit ${short} nor the head commit ${head.slice(0, 7)} has such a file`));
    }
  }
  try {
    const policy = parsePolicy(bytes === null ? null : bytes.toString('utf8'), path);
    return { policy, policyFile: { path, sha256: bytes === null ? null : createHash('sha256').update(bytes).digest('hex') } };
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    throw new ToolError(`${error.message}\nExhibit reads ${path} from the base commit ${short}, not from the files on disk. Fix the policy on the base branch.`);
  }
}

// The entry at `path` in `commit`: its mode, type and blob, or null when there is none. ls-tree
// reads the path as it is, with no globs, and --full-tree reads it from the top of the repo.
async function treeEntry(cwd, commit, path) {
  const line = (await git(cwd, ['ls-tree', '-z', '--full-tree', commit, '--', path])).split('\0').find((item) => item.endsWith(`\t${path}`));
  if (line === undefined) return null;
  const [mode, type, blob] = line.slice(0, line.indexOf('\t')).split(' ');
  return { mode, type, blob };
}

async function gitBytes(cwd, args) {
  try {
    const { stdout } = await run('git', args, { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const reason = String(error.stderr ?? '').trim().split('\n')[0] || error.message;
    throw new ToolError(`git ${args[0]} failed: ${reason}`);
  }
}

// Writes each file to a temporary file first, and renames them only when every write worked.
async function writeTogether(cwd, files) {
  await mkdir(join(cwd, '.exhibit'), { recursive: true }).catch((error) => {
    throw new ToolError(`could not make the folder .exhibit: ${error.message}`);
  });
  const temps = files.map(([path]) => join(cwd, `${path}.tmp-${process.pid}`));
  try {
    await Promise.all(files.map(([, text], i) => writeFile(temps[i], text)));
    for (const [i, [path]] of files.entries()) await rename(temps[i], join(cwd, path));
  } catch (error) {
    await Promise.all(temps.map((temp) => rm(temp, { force: true })));
    throw new ToolError(`could not write ${files.map(([path]) => path).join(' and ')}: ${error.message}`);
  }
}

function parseOptions(argv, forgeModule, mode = 'check') {
  const USAGE = usage(mode);
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { base: { type: 'string' }, head: { type: 'string' }, pr: { type: 'string' }, repo: { type: 'string' }, policy: { type: 'string' }, shadow: { type: 'boolean' }, ...(mode === 'collect' ? {} : { json: { type: 'boolean' } }), ...(mode === 'judge' ? { results: { type: 'string' } } : {}), ...(mode === 'check' ? { 'test-cache': { type: 'string' } } : {}) },
      strict: true,
      allowPositionals: false
    }));
  } catch (error) {
    throw new ToolError(`${error.message}. ${USAGE}`);
  }
  if (values.repo !== undefined && !forgeModule.isRepoName(values.repo)) throw new ToolError(`--repo must look like owner/name, not "${values.repo}".`);
  let pr = null;
  if (values.pr !== undefined) {
    if (!/^[1-9]\d*$/.test(values.pr)) throw new ToolError(`--pr must be a PR number, such as 12, not "${values.pr}".`);
    if (values.base !== undefined || values.head !== undefined) throw new ToolError(`--pr takes the base and head from the PR, so leave out --base and --head. ${USAGE}`);
    if (values.repo === undefined) throw new ToolError(`--pr needs --repo owner/name. ${USAGE}`);
    pr = Number(values.pr);
  } else if (values.base === undefined) {
    throw new ToolError(`give --base REF, the commit the change starts from, such as main, or --pr N. ${USAGE}`);
  }
  return { base: values.base, head: values.head ?? 'HEAD', pr, repo: values.repo ?? null, policy: policyPath(values.policy ?? DEFAULT_POLICY), policyGiven: values.policy !== undefined, json: values.json === true, results: values.results ?? RAW_DIR, testCache: values['test-cache'] ?? null };
}
