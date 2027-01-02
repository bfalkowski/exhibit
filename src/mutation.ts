import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BUN_FLAGS } from './bun-flags.ts';
import { matchesGlob } from './classify.ts';
import { lostErrorPaths } from './error-paths.ts';
import { isTestPath } from './failing-before.ts';
import { clopperPearson } from './interval.ts';
import { mutantKey } from './mutant-key.ts';
import { NOT_SAMPLED } from './mutant-order.ts';
import { DEFAULT_MUTATION_PYTHON, MUTMUT_VERSION, PYTHON_FILE, pythonProjects, runMutmutProcess } from './mutmut.ts';
import { DEFAULT_PROBE_TIMEOUT_SECONDS, runInGroup } from './probe.ts';
import { ToolError } from './tool-error.ts';
import { runTwinsProcess } from './twin-values.ts';
import { worktreeOnDemand } from './worktree.ts';

const run = promisify(execFile);
const require = createRequire(import.meta.url);

// The time budget of one mutation run when the policy does not set settings.mutation_budget_seconds.
export const DEFAULT_MUTATION_BUDGET_SECONDS = 600;
// The folder for the mutation run's logs, beside evidence.json.
export const MUTATION_DIR = '.exhibit/mutation';
const LISTED = 20;
// The files the Stryker adapter mutates: JavaScript and TypeScript.
const STRYKER_FILE = /\.(js|mjs|cjs|jsx|ts|mts|cts|tsx)$/;
// Code in a language that no adapter covers yet. A change to such a file cannot be checked, so the
// requirement is skipped, never met. Other files, such as docs and config, hold no code to mutate.
// The mutmut adapter mutates Python (src/mutmut.ts).
const NO_ADAPTER = /\.(go|rb|java|kt|kts|scala|rs|cs|php|swift|c|cc|cpp|cxx|h|hpp|m|mm|vue|svelte|astro|sh|bash|zsh|fish|ps1|sql|lua|ex|exs|erl|dart|hs|clj|cljs|groovy|pl|pm|r|jl|zig|nim|fs|vb|sol)$/i;
const STRYKER_BIN = join(dirname(require.resolve('@stryker-mutator/core/package.json')), 'bin', 'stryker.js');
const BUN_RUNNER = fileURLToPath(new URL('./bun-test-runner.ts', import.meta.url));
const BUN_SHIM = fileURLToPath(new URL('./stryker-bun-shim.ts', import.meta.url));
const REPORTER = fileURLToPath(new URL('./stryker-reporter.ts', import.meta.url));

// The statuses that Stryker gives a mutant, and how Exhibit counts each one (spec 9.5). A timeout
// counts as killed. A mutant that no test reaches counts as survived, and is listed apart. A
// mutant that does not compile or breaks the code at load is not a valid mutant, so it does not
// count. Neither does one that Stryker ignored.
// TestRunnerCrash is not Stryker's: it is a mutmut mutant whose test run crashed mutmut's test
// runner (src/mutmut.ts). It counts as survived, so a crash never raises the catch rate.
const COUNTED = { Killed: 'killed', Timeout: 'timeout', Survived: 'survived', TestRunnerCrash: 'survived', NoCoverage: 'no_coverage', CompileError: 'not_valid', RuntimeError: 'not_valid', Ignored: 'ignored' };

// The mutation collector (spec 8.1 and 9.5). It runs Stryker on the lines that the change added or
// changed, on the head commit, and gives the catch rate: killed mutants divided by killed plus
// survived ones.
//
// One run serves every mutation requirement of a check, because only `min` differs between them.
//
// A change that takes a call out of a `try` with a `catch` makes no mutant for the lost error path,
// so Exhibit looks for such calls apart from Stryker (src/error-paths.ts). When it finds one, a
// requirement that would be met is missing: a person must read the call.
//
// Stryker has no mutator that puts one name in place of another, so the run also looks for twin
// values on the changed lines (src/twin-values.ts). When it finds them, a requirement that would
// be met is missing too: a person must judge whether the tests try enough inputs.
export function mutationCollector({ runStryker = runStrykerProcess, runMutmut = runMutmutProcess, runTwins = runTwinsProcess } = {}) {
  const runs = new WeakMap();
  const lost = new WeakMap();
  return async (requirement, context) => {
    if (!runs.has(context)) runs.set(context, mutationRun(context, { runStryker, runMutmut, runTwins }));
    if (!lost.has(context)) lost.set(context, lostInChange(context));
    const runResult = await runs.get(context);
    const judged = judge(runResult, requirement.params.min, context.equivalentMutants ?? []);
    const result = withTwinValues(withLostErrorPaths(judged, await lost.get(context)), runResult.twins ?? []);
    // A test that failed in the coverage run of Exhibit's first Stryker run, and passed in the
    // coverage run of the second, is flaky (spec 9.3 and 9.5).
    return passedInSecondCoverageRun(result.details) ? { ...result, flaky_tests: runResult.failedInFirstRun.map((failure) => failure.test) } : result;
  };
}

// A file path as an entry of Stryker's `mutate` option, which Stryker reads as a glob. A path from
// the change can hold glob characters, as app/[id]/page.tsx does, and then the glob would match no
// file, Stryker would make no mutant, and the requirement would look met. Stryker turns each
// backslash into a slash, so a backslash cannot escape. Each of [ ] ( ) * ? goes in a bracket
// class of its own, which matches only that character. A brace becomes ?, which matches any one
// character: braces expand before brackets are read, so a bracket class cannot hold one.
export function strykerPattern(path) {
  return path.replace(/[[\]()*?]/g, (character) => `[${character}]`).replace(/[{}]/g, '?');
}

// True for a path that Exhibit never mutates: a test file (spec 9.4), or one that
// settings.mutation_test_files matches.
function testFileMatcher(settings) {
  const testGlobs = settings.mutation_test_files ?? [];
  return (path) => isTestPath(path) || testGlobs.some((glob) => matchesGlob(path, glob));
}

// The lost error paths of the change (spec 9.5): for each JavaScript or TypeScript file outside the
// tests that is on both the merge base and the head, the calls that a try with a catch covered on
// the merge base and that no try covers on the head. It reads the files from git, not from
// changedLines, so a change that only deletes the try and catch lines is read too.
async function lostInChange({ cwd, base, head, settings }) {
  const isTest = testFileMatcher(settings);
  const mergeBase = (await gitText(cwd, ['merge-base', base, head])).trim();
  const status = await gitText(cwd, ['diff', '--name-status', '--no-renames', '--no-color', '--no-ext-diff', '-z', mergeBase, head]);
  const fields = status.split('\0');
  const lost = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [kind, path] = [fields[i], fields[i + 1]];
    if (kind !== 'M' || !STRYKER_FILE.test(path) || isTest(path)) continue;
    const [before, after] = await Promise.all([gitText(cwd, ['show', `${mergeBase}:${path}`]), gitText(cwd, ['show', `${head}:${path}`])]);
    lost.push(...lostErrorPaths(path, before, after));
  }
  return lost;
}

// Adds the lost error paths to a requirement's result. A result that would be met is missing,
// because no mutant can stand for a removed catch, so a person must read each call. A result that
// already has a gap keeps its status, and its how_to_fix names the calls too.
export function withLostErrorPaths(result, lost) {
  if (lost.length === 0) return result;
  const named = lost.map((path) => `${path.file}:${path.line} (\`${path.call}\` in ${path.function})`).join('; ');
  const help = `On the base a try with a catch covered these calls, and on the head no try covers them: ${named}. When such a call throws, the head may now throw where the base gave a handled result, and no mutant can show it, because the catch is code that the change removed. Add a test that makes each call throw and checks what the code does then, and ask a person to read the change: the catch may have moved to a caller on purpose.`;
  const details = { ...result.details, lost_error_paths: lost };
  if (result.status === 'met') return { ...result, status: 'missing', details, how_to_fix: help };
  return { ...result, details, how_to_fix: result.how_to_fix ? `${result.how_to_fix} ${help}` : help };
}

// Adds the twin values of the run to a requirement's result (spec 9.5). A result that would be
// met is missing, because no mutant puts one name in place of another, so a person must judge
// whether the tests try enough inputs. A result that already has a gap keeps its status, and its
// how_to_fix names the twins too.
export function withTwinValues(result, twins) {
  if (twins.length === 0) return result;
  const named = twins.slice(0, LISTED).map((twin) => `${twin.file}:${twin.line} \`${twin.used}\` was always equal to ${twin.twins.map((other) => `\`${other}\``).join(', ')}`).join('; ');
  const more = twins.length > LISTED ? `, and ${twins.length - LISTED} more listed in evidence.json` : '';
  const help = `Each time the tests ran these changed lines, a value that the line reads was equal to another value in scope that the line does not read: ${named}${more}. So no test can tell the two apart there, and if the line reads the wrong one, every test still passes. Add a test with inputs where the two differ, or ask a person to read the line.`;
  const details = { ...result.details, twin_values: twins };
  if (result.status === 'met') return { ...result, status: 'missing', details, how_to_fix: help };
  return { ...result, details, how_to_fix: result.how_to_fix ? `${result.how_to_fix} ${help}` : help };
}

// Does the run for one check, and gives back either `{ fixed }`, a result that does not depend on
// `min`, or what judge needs: `{ mutants, complete, budgetSeconds, mutated }`, with
// `testFiles`, `testSelection` and `output` when Stryker ran, and `mutmut` when mutmut ran.
//
// 1. The changed lines are the lines of the head that `git diff` shows as added, from the merge
//    base of base and head. A test file is never mutated: one that isTestPath names, or that
//    settings.mutation_test_files matches.
// 2. A changed code file in a language that no adapter covers makes the requirement skipped.
//    With no changed line of JavaScript, TypeScript or Python, it is met: there is nothing to
//    mutate.
// 3. In a clean worktree of the head, it runs settings.mutation_setup, such as `bun install --frozen-lockfile`.
// 4. Stryker mutates the JavaScript and TypeScript files (strykerRun), in a random order that the
//    head SHA fixes, and mutmut the Python files (mutmutRun). Each run stops when
//    settings.mutation_budget_seconds runs out.
// 5. The mutants of both count together.
// 6. It runs the test files that Stryker got once more, and records the values on the changed
//    JavaScript lines, to find twin values (src/twin-values.ts).
async function mutationRun({ cwd, base, head, settings, env }, { runStryker, runMutmut, runTwins }) {
  const testGlobs = settings.mutation_test_files ?? [];
  const isTest = testFileMatcher(settings);
  const mutated = [];
  const noAdapter = [];
  // Code files that count as tests only by their name or folder (spec 9.4), and that the policy's
  // own test globs do not match. Code that is not a test can hide under such a name, so the
  // result names these files, and a person can see that they were not mutated.
  const leftOutAsTests = [];
  // The test files that the change added or changed. They are the change's own proof, so they
  // come first when the policy asks for the nearest test files only.
  const changedTests = [];
  for (const [path, ranges] of await changedLines(cwd, base, head)) {
    if (isTest(path)) {
      changedTests.push(path);
      if ((STRYKER_FILE.test(path) || PYTHON_FILE.test(path)) && !testGlobs.some((glob) => matchesGlob(path, glob))) leftOutAsTests.push(path);
      continue;
    }
    if (STRYKER_FILE.test(path) || PYTHON_FILE.test(path)) mutated.push({ path, lines: ranges });
    else if (NO_ADAPTER.test(path)) noAdapter.push(path);
  }
  if (noAdapter.length > 0) {
    return fixed('skipped', { reason: `Exhibit has mutation adapters only for JavaScript, TypeScript and Python, and this change has code in ${noAdapter.join(', ')}.`, no_adapter: noAdapter },
      `Exhibit cannot mutate ${noAdapter.join(', ')}: it has mutation adapters only for JavaScript and TypeScript (Stryker) and Python (mutmut). A person must judge how strong the tests are.`);
  }
  if (mutated.length === 0) {
    return fixed('met', { reason: 'The change has no added or changed lines of JavaScript, TypeScript or Python outside the tests, so there is nothing to mutate.', ...counts([]), mutated: [], ...(leftOutAsTests.length > 0 ? { left_out_as_tests: leftOutAsTests } : {}) });
  }
  const forStryker = mutated.filter((file) => STRYKER_FILE.test(file.path));
  const forMutmut = mutated.filter((file) => PYTHON_FILE.test(file.path));
  if (forStryker.length > 0 && testGlobs.length === 0) {
    return fixed('missing', { reason: 'The policy has no settings.mutation_test_files.', mutated },
      'The policy needs mutation evidence, but evidence.yml does not say where the tests are. Set settings.mutation_test_files to globs of the test files, such as ["test/**/*.test.js"], and settings.mutation_setup to the command that installs what they need, such as "bun install --frozen-lockfile".');
  }

  const budgetSeconds = settings.mutation_budget_seconds ?? DEFAULT_MUTATION_BUDGET_SECONDS;
  const outDir = join(cwd, MUTATION_DIR);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const worktree = worktreeOnDemand(cwd, head);
  try {
    const root = await worktree.fresh();
    if (settings.mutation_setup) {
      const timeoutSeconds = settings.probe_timeout_seconds ?? DEFAULT_PROBE_TIMEOUT_SECONDS;
      const setup = await runInGroup(settings.mutation_setup, { cwd: root, env, logFile: join(outDir, 'setup.log'), timeoutMs: timeoutSeconds * 1000 });
      if (setup.timedOut || setup.code !== 0) {
        const why = setup.timedOut ? `ran past the time limit of ${timeoutSeconds} seconds (settings.probe_timeout_seconds)` : setup.code === null ? `was stopped by the signal ${setup.signal}` : `exited with code ${setup.code}`;
        return fixed('error', { reason: `settings.mutation_setup ${why}.`, setup_log: `${MUTATION_DIR}/setup.log`, mutated },
          `Exhibit ran settings.mutation_setup ("${settings.mutation_setup}") in the head worktree, and it ${why}, so the mutation tools could not run. Read ${MUTATION_DIR}/setup.log, fix the command or the change, and run exhibit check again.`);
      }
    }
    const parts = [];
    const shared = { root, settings, budgetSeconds, outDir, env, mutated, changedTests };
    if (forStryker.length > 0) parts.push(await strykerRun({ ...shared, files: forStryker, seed: head, runStryker }));
    if (forMutmut.length > 0 && !parts.some((part) => part.fixed)) parts.push(await mutmutRun({ ...shared, files: forMutmut, runMutmut }));
    const stopped = parts.find((part) => part.fixed);
    if (stopped) return stopped;
    // 6. The test files that Stryker got run once more, with the twin capture. The pass has a
    // budget of its own, the same as a Stryker run, so a slow test cannot make it long.
    const testFiles = parts.find((part) => part.testFiles)?.testFiles ?? [];
    const twins = forStryker.length === 0 ? [] : await runTwins({ root, files: forStryker, testFiles, env, budgetMs: budgetSeconds * 1000, logDir: join(outDir, 'twins') });
    return Object.assign({ budgetSeconds, mutated, leftOutAsTests }, ...parts, {
      twins,
      lineTexts: await lineTextsOf(root, mutated),
      mutants: parts.flatMap((part) => part.mutants),
      complete: parts.every((part) => part.complete)
    });
  } finally {
    await worktree.remove();
  }
}

// The Stryker part of a run, on the JavaScript and TypeScript `files`. Gives back `{ fixed }`, or
// `{ mutants, complete, testFiles, testSelection, output }`.
//
// It picks the test files that reach a changed file (testsThatReach), and runs Stryker with only
// those, and with per-test coverage, so each mutant runs only the test files that ran its line.
// When no test file reaches the changed files, it gives Stryker every test file.
async function strykerRun({ root, settings, budgetSeconds, outDir, env, mutated, changedTests = [], files, seed, runStryker }) {
  const testGlobs = settings.mutation_test_files;
  // Only the JavaScript and TypeScript files that the globs match are Stryker's test files. The
  // globs can also match a Python file, such as a conftest.py, to keep it out of mutation, and
  // node cannot run that.
  const allTests = (await gitLines(root, ['ls-files', '-z'])).filter((path) => STRYKER_FILE.test(path) && testGlobs.some((glob) => matchesGlob(path, glob))).sort();
  if (allTests.length === 0) {
    return fixed('missing', { reason: 'No JavaScript or TypeScript file in the head matches settings.mutation_test_files.', mutated },
      `No JavaScript or TypeScript file in the head commit matches settings.mutation_test_files (${testGlobs.join(', ')}), so no test can kill a mutant in the changed JavaScript or TypeScript. Stryker needs JavaScript or TypeScript test files: files that the globs match in another language, such as Python, only stay out of mutation. Fix the globs in evidence.yml, or add tests.`);
  }
  const byDistance = await testsByDistance(root, allTests, files.map((file) => file.path));
  const reaching = byDistance.map(({ test }) => test);
  // settings.mutation_nearest_tests keeps only the nearest of them (spec 9.5).
  const nearest = reaching.length > 0 && settings.mutation_nearest_tests ? nearestTests(byDistance, changedTests, settings.mutation_nearest_tests, files.map((file) => file.path)) : null;
  const testFiles = nearest ?? (reaching.length > 0 ? reaching : allTests);
  const picked = nearest && nearest.length < reaching.length ? { test_files_reaching: reaching.length, nearest_tests: settings.mutation_nearest_tests } : {};
  const mutate = files.flatMap(({ path, lines }) => lines.map(([from, to]) => `${strykerPattern(path)}:${from}-${to}`));
  const sample = sampleOf(settings);
  const coverageMinutes = coverageRunMinutes(budgetSeconds);
  // settings.mutation_every_test: each mutant runs every one of these test files (spec 9.5).
  const everyTest = settings.mutation_every_test === true;
  // settings.mutation_leave_out: the kinds of mutant that Stryker does not test (spec 9.5).
  const leaveOut = settings.mutation_leave_out?.length > 0 ? settings.mutation_leave_out : null;
  const run = (log) => runStryker({ root, mutate, testFiles, budgetSeconds, seed, logFile: join(outDir, log), env, dryRunTimeoutMinutes: coverageMinutes, ...(sample ? { sample } : {}), ...(everyTest ? { everyTest } : {}), ...(leaveOut ? { leaveOut } : {}) });
  const firstOutput = `${MUTATION_DIR}/output.log`;
  let outcome = await run('output.log');
  let output = firstOutput;
  // Stryker starts with its coverage run, which runs every test file once and records which
  // lines each one reaches. It stops when a test fails there, when a test file gives an error,
  // and when the run times out. Each of these can happen now and then, for example under load,
  // so Exhibit runs Stryker a second time, as it runs the test command once more (spec 9.3). A
  // test that fails only in the first run's coverage run is flaky.
  const firstStop = coverageStop(outcome);
  if (firstStop) {
    outcome = await run('output-again.log');
    output = `${MUTATION_DIR}/output-again.log`;
  }
  const failedFirst = firstStop?.failed ?? [];
  const firstRunDetails = firstStop ? { firstOutput, ...(failedFirst.length > 0 ? { failedInFirstRun: failedFirst } : { firstRunStop: firstStop.stop }) } : {};
  // Stryker says how many files it found to mutate. Fewer than Exhibit gave it means that Stryker
  // did not see a changed file, so a run with no mutant for that file says nothing about its tests.
  const first = firstDetails(firstRunDetails);
  if (typeof outcome.filesFound === 'number' && outcome.filesFound < files.length) {
    const paths = files.map((file) => file.path);
    return fixed('error', { reason: `Stryker found ${outcome.filesFound} of the ${files.length} changed JavaScript and TypeScript files to mutate.`, output, mutated, test_files: testFiles, ...picked, ...first },
      `Exhibit gave Stryker ${files.length} changed ${files.length === 1 ? 'file' : 'files'} to mutate (${paths.slice(0, LISTED).join(', ')}${paths.length > LISTED ? `, and ${paths.length - LISTED} more` : ''}), and Stryker found ${outcome.filesFound}, so Exhibit has no catch rate for the rest. Stryker does not read a file that its ignore rules leave out, such as one in node_modules or in a folder that .gitignore names. Read ${output}. A person must judge how strong the tests are.`);
  }
  if (!outcome.complete && !outcome.timedOut) {
    const why = outcome.code === null ? `was stopped by the signal ${outcome.signal}` : `exited with code ${outcome.code}`;
    const details = { reason: `Stryker ${why} before it finished.`, output, mutated, test_files: testFiles, ...picked, ...first };
    if (firstStop) {
      const secondStop = coverageStop(outcome);
      let what;
      if (failedFirst.length > 0 && secondStop !== null && secondStop.failed.length > 0) {
        // A test of the repo fails on the head in both runs. That is not a failure of Exhibit, so
        // the requirement is `unknown`, not `error` (ticket 495): Exhibit cannot tell how strong
        // the tests are until they pass. With tests-before-after in the policy, that requirement
        // is `failed` for the same tests, and the verdict is needs_person.
        return fixed('unknown', details,
          `A test fails on the head, so Stryker stopped before it tested a mutant, and Exhibit has no catch rate. Exhibit ran Stryker twice, and both times a test failed in Stryker's coverage run, the run that records which lines each test reaches. In the first run: ${nameFailures(failedFirst)}. In the second run: ${nameFailures(secondStop.failed)}. Fix the test on the head, or the code it tests, and run exhibit check again. Read ${firstOutput} and ${output}.`);
      } else if (secondStop) {
        what = `Exhibit ran Stryker twice, and both times Stryker stopped in its coverage run, the run that records which lines each test reaches. In the first run, ${nameStop(firstStop)}. In the second run, ${nameStop(secondStop)}. Fix the test on the head, or the code it tests. A coverage run that times out both times often holds a test that never ends.${tooManyTests(firstStop, secondStop, testFiles.length, settings, coverageMinutes)}`;
      } else {
        const stop = failedFirst.length > 0
          ? `a test failed in Stryker's coverage run, the run that records which lines each test reaches: ${nameFailures(failedFirst)}`
          : `Stryker stopped in its coverage run because ${nameStop(firstStop)}`;
        what = `In Exhibit's first run of Stryker, ${stop}. Exhibit ran Stryker a second time, and it ${why} again, for another reason.`;
      }
      return fixed('error', details,
        `Stryker ${why} before it had tested every mutant, so Exhibit has no catch rate. ${what} Read ${firstOutput} and ${output}, and run exhibit check again.`);
    }
    return fixed('error', details,
      `Stryker ${why} before it had tested every mutant, so Exhibit has no catch rate. A failing test on the head stops it, and so does a broken setup. Read ${output}, fix the cause, and run exhibit check again.`);
  }
  // The mutants that the sample left out were not tested, so they are no result. Only their
  // number is kept.
  const tested = outcome.mutants.filter((mutant) => mutant.status !== NOT_SAMPLED);
  return {
    mutants: await describeMutants(root, tested),
    ...(sample ? { sample: { per_line: sample.perLine, limit: sample.limit, not_tested: outcome.mutants.length - tested.length } } : {}),
    complete: outcome.complete,
    testFiles,
    testSelection: reaching.length > 0 ? 'reach' : 'all',
    ...(picked.nearest_tests ? { nearestTests: picked } : {}),
    ...(everyTest ? { everyTest } : {}),
    ...(leaveOut ? { leaveOut } : {}),
    output,
    ...firstRunDetails
  };
}

// How long Stryker's coverage run may take, in minutes (spec 9.5): half the budget, and at least
// Stryker's own default of 5 minutes. So the default budget of 600 seconds gives 5 minutes, and a
// repo with slow tests gets more time by raising settings.mutation_budget_seconds.
export function coverageRunMinutes(budgetSeconds) {
  return Math.max(5, budgetSeconds / 120);
}

// The nearest `count` of the test files that reach a changed file (spec 9.5), in path order.
// `byDistance` is the result of testsByDistance, and `targets` are the changed files. The order
// of choice:
// 1. A test file that the change itself added or changed, because it is the change's own proof.
// 2. A test file named after a changed file, such as pause-gate.test.ts for pause.ts.
// 3. The test files with the fewest steps to a changed file.
// 4. The path, between two that are equal in the rest.
export function nearestTests(byDistance, changedTests, count, targets = []) {
  const changed = new Set(changedTests);
  const stems = [...new Set(targets.map((path) => posix.basename(path).replace(/\.[^.]+$/, '')))].filter((stem) => stem !== '');
  const named = (test) => stems.some((stem) => posix.basename(test).startsWith(stem));
  const rank = ({ test, steps }) => [changed.has(test) ? 0 : 1, named(test) ? 0 : 1, steps];
  return [...byDistance]
    .sort((a, b) => {
      const [x, y] = [rank(a), rank(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (a.test < b.test ? -1 : a.test > b.test ? 1 : 0);
    })
    .slice(0, count)
    .map(({ test }) => test)
    .sort();
}

// What to add to the gap when Stryker's coverage run timed out both times: with many test files,
// the cause is more often their number than a test that never ends.
const MANY_TEST_FILES = 50;
function tooManyTests(firstStop, secondStop, count, settings, minutes) {
  const timedOut = (stop) => stop.failed.length === 0 && stop.stop?.cause === 'timeout';
  if (!timedOut(firstStop) || !timedOut(secondStop) || count < MANY_TEST_FILES) return '';
  const setting = settings.mutation_nearest_tests
    ? `Lower settings.mutation_nearest_tests, which is ${settings.mutation_nearest_tests}`
    : 'Set settings.mutation_nearest_tests in evidence.yml, for example to 20';
  return ` Here the coverage run got ${count} test files, and it must run each of them once in ${minutes} minutes, so their number can be the cause. ${setting}, so that Stryker gets only the test files nearest to the changed files. Or raise settings.mutation_budget_seconds: the coverage run may take half of it.`;
}

// The sample that the policy asks for (spec 9.5): { perLine, limit }, each a number or null, or
// null when the policy sets neither settings.mutation_per_line nor settings.mutation_limit.
function sampleOf(settings) {
  const perLine = settings.mutation_per_line ?? null;
  const limit = settings.mutation_limit ?? null;
  return perLine === null && limit === null ? null : { perLine, limit };
}

// The mutmut part of a run, on the Python `files`. Gives back `{ fixed }`, or
// `{ mutants, complete, mutmut }`, where `mutmut` lists each Python project with its log and
// whether its run is complete.
//
// mutmut runs once in each Python project (pythonProjects), with the project's Python
// (pythonCommand). It finds the tests itself, from the project's pytest and mutmut config, and
// runs each mutant only against the tests that ran its function. Each project's run has the whole
// budget.
async function mutmutRun({ root, settings, budgetSeconds, outDir, env, mutated, files, runMutmut }) {
  const mutants = [];
  const runs = [];
  const logs = new Set();
  for (const [project, projectFiles] of await pythonProjects(root, files)) {
    const log = mutmutLog(project, logs);
    const output = `${MUTATION_DIR}/${log}`;
    const where = project === '' ? 'the root of the repo' : project;
    const { python, setting } = pythonCommand(settings, project);
    const outcome = await runMutmut({ root, project, files: projectFiles, python, budgetSeconds, logFile: join(outDir, log), env });
    const details = { output, mutated, project: project === '' ? '.' : project };
    if (outcome.error) {
      return fixed('error', { ...details, reason: outcome.error },
        `${outcome.error} The command is ${setting} ("${python}"). Install mutmut in settings.mutation_setup, or set ${setting} to a command that starts the project's Python with it, such as "uv run --with mutmut==${MUTMUT_VERSION} python". Then run exhibit check again.`);
    }
    if (outcome.leftOut) {
      const leftOut = outcome.leftOut.map((path) => (project === '' ? path : `${project}/${path}`));
      return fixed('missing', { ...details, reason: `mutmut would not mutate ${leftOut.join(', ')}.`, left_out: leftOut, source_paths: outcome.sourcePaths },
        `The change has Python code in ${leftOut.join(', ')}, but mutmut's config in ${where} leaves those files out: its source_paths are ${outcome.sourcePaths.join(', ')}, and do_not_mutate or only_mutate can leave files out too. Change [tool.mutmut] in pyproject.toml, or [mutmut] in setup.cfg, so that mutmut mutates them. When a file is not code under test, such as a conftest.py, setup.py or noxfile.py, add it to settings.mutation_test_files in evidence.yml instead: Exhibit never mutates a file that those globs match. Then run exhibit check again.`);
    }
    if (!outcome.complete && !outcome.timedOut) {
      const why = outcome.code === null ? `was stopped by the signal ${outcome.signal}` : `exited with code ${outcome.code}`;
      const hint = setting === 'settings.mutation_python'
        ? ` A project that needs a command of its own gets it in settings.mutation_python_by_project["${details.project}"].`
        : '';
      return fixed('error', { ...details, reason: `mutmut ${why} before it finished.` },
        `mutmut ${why} in ${where} before it had tested every mutant, so Exhibit has no catch rate. A failing test on the head stops it, and so does a Python without the project's packages, or a ${setting} ("${python}") that does not start Python in ${where}.${hint} Read ${output}, fix the cause, and run exhibit check again.`);
    }
    // Each mutant gets the text of its line, as a Stryker mutant does, so a mark of an equivalent
    // mutant can find it again (spec 9.5).
    const texts = new Map();
    for (const mutant of outcome.mutants) {
      const file = project === '' ? mutant.file : `${project}/${mutant.file}`;
      if (!texts.has(file)) texts.set(file, await readFile(join(root, file), 'utf8').then((text) => text.split('\n'), () => []));
      const lineText = oneLine(texts.get(file)[mutant.line - 1] ?? '');
      mutants.push({ ...mutant, file, line_text: lineText, original: oneLine(mutant.original), replacement: oneLine(mutant.replacement) });
    }
    runs.push({ project: details.project, output, complete: outcome.complete });
  }
  return { mutants, complete: runs.every((run) => run.complete), mutmut: runs };
}

// The command that starts the Python of `project` ('' for the root), and the setting it came
// from, for the gap to name: the project's own key in settings.mutation_python_by_project ('.' for
// the root), or else settings.mutation_python, or else python3. One command does not fit every
// project: a command that sets PYTHONPATH from $PWD, or picks an extra of one pyproject.toml,
// breaks in another folder.
function pythonCommand(settings, project) {
  const key = project === '' ? '.' : project;
  // Only the policy's own keys count: a folder named constructor or __proto__ must not get the
  // value that every JavaScript object has under that name.
  const commands = settings.mutation_python_by_project ?? {};
  if (Object.hasOwn(commands, key)) return { python: commands[key], setting: `settings.mutation_python_by_project["${key}"]` };
  return { python: settings.mutation_python ?? DEFAULT_MUTATION_PYTHON, setting: 'settings.mutation_python' };
}

// The name of a project's mutmut log: mutmut.log for the root, and mutmut-FOLDER.log for another
// project, with each / in the folder as -. Two folders can give the same name, such as a/b and
// a-b. So when `used` already has the name, the log gets the first number from 2 up that makes it
// new, such as mutmut-a-b-2.log, and one run never writes over the log of another.
function mutmutLog(project, used) {
  const stem = project === '' ? 'mutmut' : `mutmut-${project.replaceAll('/', '-')}`;
  let log = `${stem}.log`;
  for (let n = 2; used.has(log); n += 1) log = `${stem}-${n}.log`;
  used.add(log);
  return log;
}

// Why Stryker stopped in its coverage run: { failed } with the tests that failed there, or
// { failed: [], stop } with a timeout or an error (coverageRunStop). Gives null when Stryker did
// not stop there, or when the budget stopped it: the budget is Exhibit's own timeout, not
// Stryker's, so it is no chance stop.
function coverageStop(outcome) {
  if (outcome.complete || outcome.timedOut) return null;
  if ((outcome.failedInFirstRun?.length ?? 0) > 0) return { failed: outcome.failedInFirstRun };
  return outcome.coverageRunStop ? { failed: [], stop: outcome.coverageRunStop } : null;
}

// Words for a coverage stop, such as "it timed out".
function nameStop({ failed, stop }) {
  if (failed.length > 0) return `these tests failed: ${nameFailures(failed)}`;
  return describeStop(stop);
}

// Words for a timeout or an error, with no period at the end. A message that Stryker ends with a
// period loses it, so the words fit inside a sentence.
function describeStop(stop) {
  if (stop.cause === 'timeout') return 'it timed out';
  const message = stop.message.replace(/\.$/, '');
  return message === '' ? 'a test file gave an error, and Stryker\'s log gives no text for it' : `a test file gave an error: ${message}`;
}

// The details of a first run that stopped in its coverage run.
function firstDetails({ firstOutput, failedInFirstRun, firstRunStop }) {
  if (!firstOutput) return {};
  return { first_output: firstOutput, ...(failedInFirstRun ? { failed_in_first_run: failedInFirstRun } : { first_run_stop: firstRunStop }) };
}

// True when a requirement's details show that the second Stryker run got past its coverage run:
// the run is complete, or it tested a mutant. A second run that the budget stopped in its
// coverage run did not show that the failed tests pass, so they are not flaky.
function passedInSecondCoverageRun(details) {
  if (!details?.failed_in_first_run || details.n === undefined) return false;
  return details.complete === true || details.n + details.not_valid + details.ignored > 0;
}

// The failed tests as "test/a.test.js (what failed)", joined for a gap.
function nameFailures(failures) {
  return failures.map(({ test, message }) => (message ? `${test} (${message})` : test)).join('; ');
}

function fixed(status, details, howToFix) {
  return { fixed: { status, details, ...(howToFix ? { how_to_fix: howToFix } : {}) } };
}

// The requirement's result for a run and the policy's `min`.
//
// `marks` are the mutants that a person marked as equivalent in the policy (spec 9.5). A mutant
// that survived, or that no test reached, and that has the key of a mark, does not count: it is
// listed apart in equivalent_mutants, with the mark's reason. A killed mutant counts as killed,
// mark or not. After a complete run, unmatched_marks lists the marks that matched no mutant.
//
// After a complete run, the catch rate is the rate of every mutant on the changed lines, so it is
// met when the catch rate reaches min. After a partial run, the mutants are a sample, so it is met
// only when the lower bound of the 95% interval reaches min. It is failed when the upper bound is
// below min too, and missing when the interval holds min: the sample is too small to tell.
//
// Stryker tests the mutants in a random order (src/mutant-order.ts), so its partial sample is a
// random sample of the mutants on the changed lines, as the interval needs. mutmut tests the
// mutants with the fastest tests first, so its partial sample is not random: the interval holds
// only as well as those mutants stand for the rest.
export function judge(runResult, min, marks = []) {
  if (runResult.fixed) return runResult.fixed;
  const { complete, budgetSeconds } = runResult;
  const reasons = new Map(marks.map((mark) => [mutantKey(mark), mark.reason]));
  const isEquivalent = (mutant) => MARKABLE.has(mutant.status) && reasons.has(mutantKey(mutant));
  const mutants = runResult.mutants.filter((mutant) => !isEquivalent(mutant));
  const equivalent = listed(runResult.mutants.filter(isEquivalent), null).map((mutant) => ({ ...mutant, reason: reasons.get(mutantKey(mutant)) }));
  const tally = { ...counts(mutants), equivalent: equivalent.length };
  const details = {
    ...tally,
    complete,
    budget_seconds: budgetSeconds,
    mutated: runResult.mutated,
    ...(runResult.leftOutAsTests?.length > 0 ? { left_out_as_tests: runResult.leftOutAsTests } : {}),
    test_files: runResult.testFiles,
    test_selection: runResult.testSelection,
    ...(runResult.nearestTests ?? {}),
    ...(runResult.everyTest ? { every_test: true } : {}),
    ...(runResult.leaveOut ? { left_out_kinds: runResult.leaveOut } : {}),
    output: runResult.output,
    ...(runResult.sample ? { sample: runResult.sample } : {}),
    ...(runResult.mutmut ? { mutmut: runResult.mutmut } : {}),
    ...firstDetails(runResult),
    survivors: listed(mutants, 'Survived'),
    no_coverage_mutants: listed(mutants, 'NoCoverage'),
    timeout_mutants: listed(mutants, 'Timeout'),
    test_runner_crash_mutants: listed(mutants, 'TestRunnerCrash'),
    equivalent_mutants: equivalent,
    // A mark can match a mutant that a sample left out, so only a run of every mutant can say
    // that a mark matched none.
    ...(complete && !(runResult.sample?.not_tested > 0) ? { unmatched_marks: unmatchedMarks(runResult, marks) } : {})
  };
  const { n, killed, timeout } = tally;
  const sampled = runResult.sample?.not_tested > 0 ? ` ${describeSample(runResult.sample)}` : '';
  const partial = `${complete ? '' : ` The budget of ${budgetSeconds} seconds ran out after ${n} mutants, so they are a sample.`}${sampled}`;
  if (n === 0) {
    const none = equivalent.length > 0 ? 'No mutant on the changed lines counts: each one that survived is marked as equivalent in the policy.' : 'The mutation tools made no mutant on the changed lines.';
    if (complete) return { status: 'met', details: { ...details, reason: none } };
    return { status: 'missing', details, how_to_fix: `The budget of ${budgetSeconds} seconds (settings.mutation_budget_seconds) ran out before Stryker or mutmut had tested one mutant that counts, so Exhibit has no catch rate. Raise the budget, or make the tests that reach the changed files faster, and run exhibit check again.` };
  }
  const rate = (killed + timeout) / n;
  const { low, high } = clopperPearson(killed + timeout, n);
  const shown = `${n - killed - timeout} of ${n} mutants on the changed lines survived, so the catch rate is ${fixedRate(rate)}, with the 95% interval ${fixedRate(low)} to ${fixedRate(high)}.${partial}`;
  // A test cannot fix a crash of mutmut's test runner, so the advice to add tests is only there
  // when a mutant survived the tests, or no test reached it.
  const crashes = details.test_runner_crash_mutants.length;
  const crashHelp = `mutmut's test runner crashed on ${crashes} of the mutants that survived, and summary.md lists them apart. Read the mutmut log named in details.mutmut, fix the cause, and run exhibit check again.`;
  const testHelp = 'For each surviving mutant listed in summary.md, add a test that fails on the mutant and passes on the code. A survivor that cannot change what the code does (an equivalent mutant) needs a person to judge it: a person can mark it under equivalent_mutants in the policy, and later runs on the same code then leave it out (spec 9.5).';
  const onlyCrashes = crashes > 0 && n - killed - timeout === crashes;
  // A mutant that no test file ran in its own process was not tested at all. A test that starts
  // another process, such as a server, can still run that code, so the gap names the setting.
  const unseen = details.no_coverage;
  const unseenHelp = unseen > 0 && !details.every_test
    ? ` ${unseen} of them ${unseen === 1 ? 'was' : 'were'} not tested, because no test file ran ${unseen === 1 ? 'its' : 'their'} code in its own process. When the tests reach the code through a process that they start, such as a server, set settings.mutation_every_test to true in evidence.yml, and each mutant then runs every test file.`
    : '';
  const survivorsHelp = (onlyCrashes ? crashHelp : crashes > 0 ? `${testHelp} ${crashHelp}` : testHelp) + unseenHelp;
  if (complete ? rate >= min : low >= min) return { status: 'met', details };
  if (complete || high < min) {
    return { status: 'failed', details, how_to_fix: `${shown} The policy's min is ${min}. ${survivorsHelp}` };
  }
  return { status: 'missing', details, how_to_fix: `${shown} The policy's min is ${min}, and the interval holds it, so the sample is too small to tell. Raise settings.mutation_budget_seconds so that more mutants get tested, or make the tests that reach the changed files faster. ${survivorsHelp}` };
}

// A sentence that says which mutants a sample holds, and how many it left out.
function describeSample({ per_line: perLine, limit, not_tested: notTested }) {
  const rules = [perLine === null ? null : `at most ${perLine} for each changed line`, limit === null ? null : `at most ${limit} in all`].filter(Boolean).join(' and ');
  return `Exhibit tested a sample of the JavaScript and TypeScript mutants, ${rules}, so ${notTested} ${notTested === 1 ? 'mutant was' : 'mutants were'} not tested.`;
}

// The counts of a set of mutants, with the catch rate and its 95% interval, rounded to 4 places.
// The interval rounds outward, so it never looks narrower than it is.
function counts(mutants) {
  const tally = { killed: 0, timeout: 0, survived: 0, no_coverage: 0, not_valid: 0, ignored: 0 };
  for (const mutant of mutants) {
    // Stryker is pinned, so a status it did not have when Exhibit was written means an upgrade
    // that Exhibit does not understand yet. Fail loudly rather than count the mutant wrong.
    if (!Object.hasOwn(COUNTED, mutant.status)) throw new ToolError(`Stryker or mutmut gave a mutant the status "${mutant.status}", which Exhibit does not know. Report this as an Exhibit issue.`);
    tally[COUNTED[mutant.status]] += 1;
  }
  const n = tally.killed + tally.timeout + tally.survived + tally.no_coverage;
  if (n === 0) return { ...tally, n, catch_rate: null, interval_95: null };
  const { low, high } = clopperPearson(tally.killed + tally.timeout, n);
  return { ...tally, n, catch_rate: Math.round(((tally.killed + tally.timeout) / n) * 1e4) / 1e4, interval_95: [Math.floor(low * 1e4) / 1e4, Math.ceil(high * 1e4) / 1e4] };
}

function fixedRate(value) {
  return value.toFixed(2);
}

// The marks that matched no mutant of a complete run, so a person can fix or remove them (spec
// 9.5). A mark can only miss where the run made mutants: in a mutated file, on a changed line. So
// a mark is listed when its file is mutated, no mutant has its key, and its line_text is on a
// changed line or on no line of the file. That takes in a mark whose line changed, or that has a
// typo, and leaves out a mark for a line that only the lines this change did not touch have.
function unmatchedMarks({ mutants, mutated, lineTexts }, marks) {
  const keys = new Set(mutants.map(mutantKey));
  const files = new Set(mutated.map((file) => file.path));
  return marks.filter((mark) => {
    if (!files.has(mark.file) || keys.has(mutantKey(mark))) return false;
    const { changed, unchanged } = lineTexts.get(mark.file);
    return changed.has(mark.line_text) || !unchanged.has(mark.line_text);
  });
}

// The texts of the lines of each mutated file, as a mutant's line_text gives them, read from the
// head worktree: a Map from the path to { changed, unchanged }, a Set of texts each, for the lines
// that the change added or changed and for the lines it left as they were.
async function lineTextsOf(root, mutated) {
  const texts = new Map();
  for (const { path, lines: ranges } of mutated) {
    const lines = await readFile(join(root, path), 'utf8').then((text) => text.split('\n'), () => []);
    const changed = new Set();
    const unchanged = new Set();
    lines.forEach((text, i) => (ranges.some(([first, last]) => i + 1 >= first && i + 1 <= last) ? changed : unchanged).add(oneLine(text)));
    texts.set(path, { changed, unchanged });
  }
  return texts;
}

// The statuses of the mutants that a mark can drop: those that count as survived, but not a test
// runner crash. A crash says nothing about the mutant, so a mark must not hide it.
const MARKABLE = new Set(['Survived', 'NoCoverage']);

// The mutants with one status, as { file, line, column, line_text, mutator, original,
// replacement }, sorted. A null status keeps every mutant, with its status.
function listed(mutants, status) {
  return mutants
    .filter((mutant) => status === null || mutant.status === status)
    .map(({ file, line, column, line_text: lineText, mutator, original, replacement, status: was }) => ({ file, line, column, line_text: lineText, mutator, original, replacement, ...(status === null ? { status: was } : {}) }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.mutator.localeCompare(b.mutator) || a.replacement.localeCompare(b.replacement));
}

// Gives each mutant from Stryker its path relative to the repo, its line and column, the text of
// its first line, and the code it replaced, read from the head worktree. Long code is cut short,
// and runs of white space become one space, so each mutant fits on one line of summary.md.
async function describeMutants(root, mutants) {
  const roots = [root, await realpath(root)];
  const texts = new Map();
  const described = [];
  for (const mutant of mutants) {
    const file = toRepoPath(roots, mutant.fileName);
    if (!texts.has(file)) texts.set(file, await readFile(join(root, file), 'utf8').then((text) => text.split('\n'), () => []));
    const lines = texts.get(file);
    const { start, end } = mutant.location;
    // Stryker's lines and columns start at 1, and the end column is just past the code.
    const original = lines.slice(start.line - 1, end.line).map((text, i, all) => text.slice(i === 0 ? start.column - 1 : 0, i === all.length - 1 ? end.column - 1 : undefined)).join('\n');
    described.push({ file, line: start.line, column: start.column, line_text: oneLine(lines[start.line - 1] ?? ''), mutator: mutant.mutatorName, original: oneLine(original), replacement: oneLine(mutant.replacement), status: mutant.status });
  }
  return described;
}

function toRepoPath(roots, fileName) {
  for (const root of roots) {
    const inside = relative(root, fileName);
    if (!inside.startsWith('..') && !isAbsolute(inside)) return inside.split(sep).join('/');
  }
  return fileName;
}

function oneLine(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

// The lines that the change added or changed, for each file of the head: a Map from the path to a
// list of [first, last] line ranges, from `git diff -U0` between the merge base and the head. A
// file that the change deleted has no lines on the head, so it is not in the Map. The prefixes
// are set, so a user's diff.noprefix cannot change what git prints.
export async function changedLines(cwd, base, head) {
  const diff = await gitText(cwd, ['diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', `${base}...${head}`]);
  const files = new Map();
  let current = null;
  // A file's header runs from its "diff --git" line to its first hunk. An added line whose text
  // starts with "++ " prints as "+++ ...", so a "+++ " line names a file only in the header.
  let inHeader = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      current = null;
      continue;
    }
    if (line.startsWith('@@ ')) inHeader = false;
    if (inHeader && line.startsWith('+++ ')) {
      const target = line.slice(4);
      current = target === '/dev/null' ? null : unquote(target).replace(/^b\//, '');
      continue;
    }
    const hunk = current !== null && /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const from = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count === 0) continue;
    if (!files.has(current)) files.set(current, []);
    files.get(current).push([from, from + count - 1]);
  }
  return files;
}

// git quotes a path with unusual characters, such as "b/a\tb.js", in C style.
function unquote(path) {
  if (!path.startsWith('"')) return path;
  const bytes = [];
  const text = path.slice(1, -1);
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '\\') {
      bytes.push(...Buffer.from(text[i]));
      continue;
    }
    const next = text[i + 1];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(text.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push({ n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 }[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

// The test files, of `tests`, that reach one of the `targets`: the test file loads a target through
// a chain of relative `import` or `require` calls, or a file in that chain names a target's file
// name in a string, as a test does that starts a server with `node relay/server.js`. A test that
// reaches no changed file cannot kill a mutant there, so Stryker does not run it, and its first
// run with every test file stays short. Paths are relative to `root`.
export async function testsThatReach(root, tests, targets) {
  return (await testsByDistance(root, tests, targets)).map(({ test }) => test);
}

// The same test files, each with `steps`: the fewest steps from the test file to a target. One
// step is one relative import or require, or a target's file name in a string of the file. So a
// test file that imports a target has 1 step, and one that reaches it through a helper has 2. A
// test with few steps is written for the target. A test with many steps only passes through it,
// as a test does that starts the whole server. Gives back [{ test, steps }] in the order of `tests`.
export async function testsByDistance(root, tests, targets) {
  const wanted = new Set(targets);
  const names = [...new Set(targets.map((path) => posix.basename(path)))];
  const files = new Map();
  // What one file says: whether it names a target in a string, and the files it loads.
  const read = async (path) => {
    if (files.has(path)) return files.get(path);
    let text = null;
    try {
      text = await readFile(join(root, path), 'utf8');
    } catch {
      // A file that cannot be read loads nothing.
    }
    const named = text !== null && names.some((name) => ['\'', '"', '`'].some((quote) => text.includes(`${name}${quote}`)));
    const info = { named, imports: text === null || named ? [] : await relativeImports(root, path, text) };
    files.set(path, info);
    return info;
  };
  const stepsFrom = async (test) => {
    const seen = new Set([test]);
    let layer = [test];
    for (let steps = 0; layer.length > 0; steps += 1) {
      const next = [];
      for (const path of layer) {
        if (wanted.has(path)) return steps;
        const info = await read(path);
        if (info.named) return steps + 1;
        for (const loaded of info.imports) {
          if (seen.has(loaded)) continue;
          seen.add(loaded);
          next.push(loaded);
        }
      }
      layer = next;
    }
    return null;
  };
  const result = [];
  for (const test of tests) {
    const steps = await stepsFrom(test);
    if (steps !== null) result.push({ test, steps });
  }
  return result;
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\1/g;
const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '/index.js', '/index.ts'];

// The files that `path` loads with a relative import or require, as paths relative to `root`.
async function relativeImports(root, path, text) {
  const found = [];
  for (const match of text.matchAll(IMPORT)) {
    const target = posix.normalize(posix.join(posix.dirname(path), match[2]));
    if (target.startsWith('..')) continue;
    for (const extension of EXTENSIONS) {
      const candidate = target + extension;
      if (STRYKER_FILE.test(candidate) && (await isFile(join(root, candidate)))) {
        found.push(candidate);
        break;
      }
    }
  }
  return found;
}

async function isFile(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

// Stryker's timeoutFactor: a mutant may take this many times the normal time of its test files.
// Exhibit's reporter uses it for the test files that settings.mutation_every_test adds.
const TIMEOUT_FACTOR = 2.5;

// Runs Stryker on Bun in `root` on the `mutate` ranges, such as "src/a.js:3-5", with Exhibit's Bun
// test runner on `testFiles`, and per-test coverage. The runner runs each test file with bun test
// in a process of its own (src/bun-test-runner.ts), and per-test coverage records which test files
// ran each mutant's code, so a mutant runs only those files. A test file counts as one test.
// Stryker starts with src/stryker-bun-shim.ts as a preload, for the two steps that need it on Bun.
//
// Exhibit's reporter puts the mutants in a random order that `seed` fixes, after Stryker's
// coverage run, so one coverage run serves the whole order.
//
// With `sample`, { perLine, limit }, the reporter then takes a sample of the mutants (spec 9.5):
// at most `perLine` for each line and at most `limit` in all, the first ones in the random order.
// Stryker does not test the others. They come back with the status NotSampled.
//
// It stops Stryker, with every process it started, when `budgetSeconds` runs out. Exhibit's
// reporter writes each mutant to a file as soon as it is done, so a stopped run still gives the
// mutants it finished. Gives back
// { mutants, complete, timedOut, code, signal, failedInFirstRun, coverageRunStop }.
// `complete` is true when Stryker exited 0 and wrote its done line. `failedInFirstRun` lists the
// tests that failed in Stryker's coverage run, and `coverageRunStop` says when that run timed out
// or gave an error, both from its log.
//
// `concurrency` is how many test processes Stryker runs at once. It is half the cores unless a
// caller sets it. A test that needs the test processes to start in Stryker's order sets it to 1.
// `leaveOut` lists kinds of mutant, by Stryker's mutator names, that Stryker does not test
// (settings.mutation_leave_out, spec 9.5). Such a mutant comes back with the status Ignored.
// With `everyTest`, each mutant that Stryker tests runs every test file of `testFiles`, the ones
// that ran its code first, and not only those (settings.mutation_every_test, spec 9.5). A mutant
// whose code no test file ran in its own process is then tested too, and is no longer NoCoverage.
// `dryRunTimeoutMinutes` is how long Stryker lets its coverage run take. Left out, it is Stryker's
// default of 5 minutes. The collector sets it from the budget (coverageRunMinutes). A test that
// needs that run to time out sets a few seconds.
export async function runStrykerProcess({ root, mutate, testFiles, budgetSeconds, seed, logFile, env, concurrency = '50%', dryRunTimeoutMinutes, sample = null, everyTest = false, leaveOut = null }) {
  const dir = await mkdtemp(join(tmpdir(), 'exhibit-stryker-'));
  try {
    const resultsFile = join(dir, 'mutants.jsonl');
    const configFile = join(dir, 'stryker.config.json');
    await writeFile(resultsFile, '');
    await writeFile(configFile, JSON.stringify({
      testRunner: 'bun-file',
      bunFiles: { testFiles },
      testRunnerNodeArgs: BUN_FLAGS,
      coverageAnalysis: 'perTest',
      mutate,
      // Stryker gives a mutant of these kinds the status Ignored and does not test it.
      ...(leaveOut ? { mutator: { excludedMutations: leaveOut } } : {}),
      reporters: ['exhibit'],
      plugins: [BUN_RUNNER, REPORTER],
      tempDirName: '.stryker-tmp',
      cleanTempDir: 'always',
      incremental: false,
      // Exhibit runs no type checker. Stryker's default adds a "@ts-nocheck" line to test and source
      // files in its sandbox, and the file it writes then loses its execute bit, so a test that runs
      // a script of the repo directly, as Building58's fake gh does, fails.
      disableTypeChecks: false,
      // A timeout counts as killed, so a test that is only slow must not count as one. On a busy
      // machine, Stryker's defaults (1.5 times the normal time, plus 5 seconds, with a test process
      // on each core but one) made mutants that change nothing time out. Half the cores, and 2.5
      // times the normal time plus 15 seconds, leave room for a busy machine. A real endless
      // loop still ends as a timeout, only later.
      concurrency,
      timeoutFactor: TIMEOUT_FACTOR,
      timeoutMS: 15000,
      fileLogLevel: 'off',
      allowConsoleColors: false,
      ...(dryRunTimeoutMinutes === undefined ? {} : { dryRunTimeoutMinutes })
    }, null, 2));
    const outcome = await runInGroup(process.execPath, {
      args: [...BUN_FLAGS, '--preload', BUN_SHIM, STRYKER_BIN, 'run', configFile],
      cwd: root,
      env: {
        ...env,
        EXHIBIT_MUTANTS_FILE: resultsFile,
        ...(seed ? { EXHIBIT_MUTANT_SEED: seed } : {}),
        ...(sample?.perLine ? { EXHIBIT_MUTANTS_PER_LINE: String(sample.perLine) } : {}),
        ...(sample?.limit ? { EXHIBIT_MUTANT_LIMIT: String(sample.limit) } : {}),
        ...(everyTest ? { EXHIBIT_EVERY_TEST: '1', EXHIBIT_TIMEOUT_FACTOR: String(TIMEOUT_FACTOR) } : {}),
        FORCE_COLOR: '0'
      },
      logFile,
      timeoutMs: budgetSeconds * 1000
    });
    const log = await readFile(logFile, 'utf8').catch(() => '');
    return { ...readOutcome(await readFile(resultsFile, 'utf8'), outcome), failedInFirstRun: failedInFirstRun(log), coverageRunStop: coverageRunStop(log), filesFound: filesFound(log) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const FILES_FOUND = /Found (\d+) of \d+ file\(s\) to be mutated/;
const NO_FILES_FOUND = 'No files found for mutation with the given glob expressions';

// How many files Stryker found to mutate, read from Stryker's log: the number in its line "Found
// N of M file(s) to be mutated", 0 when it warns that it found none, and null for a log with
// neither line, as from a run that stopped before Stryker read the files.
export function filesFound(log) {
  const found = FILES_FOUND.exec(log);
  if (found) return Number(found[1]);
  return log.includes(NO_FILES_FOUND) ? 0 : null;
}

const FIRST_RUN_FAILED = 'One or more tests failed in the initial test run:';

// The tests that failed in Stryker's coverage run (its first step, which Stryker's log calls the
// initial test run), as [{ test, message }], read from Stryker's log.
// When a test fails there, Stryker logs the line FIRST_RUN_FAILED, then for each failed test a
// line with a tab and its name, and a line with two tabs and what failed. The Bun test runner names
// a test by its file, and gives the names of the failed tests in the file as what failed. A log
// without that line gives [].
export function failedInFirstRun(log) {
  const lines = log.split('\n');
  const start = lines.findIndex((line) => line.endsWith(FIRST_RUN_FAILED));
  if (start === -1) return [];
  const failures = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('\t\t') && failures.length > 0) {
      const failure = failures.at(-1);
      failure.message = [failure.message, line.slice(2).trim()].filter(Boolean).join(' ');
    } else if (line.startsWith('\t') && !line.startsWith('\t\t')) {
      failures.push({ test: line.slice(1).trim(), message: '' });
    } else break;
  }
  return failures;
}

const FIRST_RUN_TIMED_OUT = 'Initial test run timed out!';
const FIRST_RUN_ERROR = 'One or more tests resulted in an error:';
const LOG_LINE = /^\d\d:\d\d:\d\d \(\d+\) /;

// The other two ways that Stryker's coverage run stops, read from Stryker's log:
// { cause: 'timeout' } when the run took longer than Stryker's dryRunTimeoutMinutes, and
// { cause: 'error', message } when a test file gave an error, for example because its process
// died before the Bun test runner had its result. Stryker logs FIRST_RUN_TIMED_OUT, or
// FIRST_RUN_ERROR and then a line with a tab and the error. The error can go on over more lines,
// up to the next line that starts with a time, as each line of Stryker's log does. Any other log
// gives null.
export function coverageRunStop(log) {
  const lines = log.split('\n');
  if (lines.some((line) => line.endsWith(FIRST_RUN_TIMED_OUT))) return { cause: 'timeout' };
  const start = lines.findIndex((line) => line.endsWith(FIRST_RUN_ERROR));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => LOG_LINE.test(line) || line === '');
  return { cause: 'error', message: rest.slice(0, end === -1 ? rest.length : end).map((line) => line.trim()).join(' ') };
}

// What a Stryker run gave: the reporter's file `text`, one JSON line for each mutant and a last
// done line, and the `outcome` of the process ({ code, signal, timedOut }).
//
// The run is complete when the reporter wrote its done line and Stryker exited 0, or when the
// budget ran out after the done line: every mutant was then tested, and only Stryker's exit was
// cut short. A kill can stop the reporter in the middle of its last line, so a last line that is
// cut short is left out. Any other bad line is a fault, and throws.
export function readOutcome(text, outcome) {
  const texts = text.split('\n');
  const lines = texts.flatMap((line, i) => {
    if (line === '') return [];
    try {
      return [JSON.parse(line)];
    } catch (error) {
      if (i === texts.length - 1 && outcome.timedOut) return [];
      throw new ToolError(`Exhibit's Stryker reporter wrote a line that is not JSON: ${error.message}`);
    }
  });
  const done = lines.some((line) => line.done === true);
  return {
    mutants: lines.filter((line) => line.done !== true),
    complete: done && (outcome.code === 0 || outcome.timedOut),
    timedOut: outcome.timedOut && !done,
    code: outcome.code,
    signal: outcome.signal
  };
}

async function gitText(cwd, args) {
  try {
    const { stdout } = await run('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const reason = String(error.stderr ?? '').trim().split('\n')[0] || error.message;
    throw new ToolError(`git ${args[0]} failed: ${reason}`);
  }
}

async function gitLines(cwd, args) {
  return (await gitText(cwd, args)).split('\0').filter((path) => path !== '');
}

// The words for a mutation requirement's line in summary.md: the catch rate with its n and
// interval, and each surviving mutant with its file, line and change. Mutants that no test reached
// are listed apart.
export function describeMutation(details) {
  const lost = details.lost_error_paths ?? [];
  const lostLines = lost.length === 0 ? [] : ['  - Calls that a try with a catch covered on the base, and no try covers on the head:', ...lost.map((path) => `    - ${path.file}:${path.line} in ${path.function}: \`${path.call}\``)];
  const twins = details.twin_values ?? [];
  const twinLines = twins.length === 0 ? [] : [
    '  - Twin values: each time a test ran the line, the value it reads was equal to a value it does not read:',
    ...twins.slice(0, LISTED).map((twin) => `    - ${twin.file}:${twin.line} \`${twin.used}\` and ${twin.twins.map((other) => `\`${other}\``).join(', ')} (values ${twin.values.join(', ')}): \`${twin.line_text}\``),
    ...(twins.length > LISTED ? [`    - and ${twins.length - LISTED} more, listed in evidence.json.`] : [])
  ];
  return [describeCounts(details), ...lostLines, ...twinLines].join('\n');
}

function describeCounts(details) {
  if (typeof details.reason === 'string' && details.n === undefined) return ` ${details.reason}`;
  if (details.n === undefined) return '';
  const parts = [];
  if (details.n === 0) parts.push(` ${details.reason ?? 'No mutant was tested.'}`);
  else {
    const kept = details.killed + details.timeout;
    parts.push(` Catch rate ${details.catch_rate} (${kept} of ${details.n} mutants killed, ${details.timeout} of them by a timeout; 95% interval ${details.interval_95[0]} to ${details.interval_95[1]}).`);
  }
  if (details.left_out_as_tests?.length > 0) {
    const files = details.left_out_as_tests;
    parts.push(` Not mutated, because the path names a test and settings.mutation_test_files does not match it: ${files.slice(0, LISTED).join(', ')}${files.length > LISTED ? `, and ${files.length - LISTED} more` : ''}. Check that ${files.length === 1 ? 'it holds' : 'they hold'} only test code.`);
  }
  if (details.nearest_tests) parts.push(` Stryker got the ${details.test_files.length} nearest of the ${details.test_files_reaching} test files that reach the changed files (settings.mutation_nearest_tests), so a mutant that only a test further away would kill counts as survived.`);
  if (details.every_test) parts.push(` Each mutant ran every one of the ${details.test_files.length} test files that Stryker got, the ones that ran its code first, until one failed (settings.mutation_every_test).`);
  if (details.left_out_kinds) parts.push(` Mutants of the ${details.left_out_kinds.length === 1 ? 'kind' : 'kinds'} ${details.left_out_kinds.join(', ')} were not tested and do not count (settings.mutation_leave_out).`);
  if (details.complete === false) parts.push(` The budget of ${details.budget_seconds} seconds ran out, so this is a sample.`);
  if (details.sample?.not_tested > 0) parts.push(` ${describeSample(details.sample)}`);
  if (details.not_valid > 0) parts.push(` ${details.not_valid} mutants did not compile or broke the code at load, so they do not count.`);
  if (details.equivalent > 0) parts.push(` ${details.equivalent} ${details.equivalent === 1 ? 'mutant' : 'mutants'} marked as equivalent in the policy ${details.equivalent === 1 ? 'does' : 'do'} not count.`);
  if (details.failed_in_first_run?.length > 0) {
    const tests = details.failed_in_first_run.map((failure) => failure.test).join(', ');
    const flaky = passedInSecondCoverageRun(details) ? ' They passed there, so they are flaky.' : '';
    parts.push(` In Exhibit's first run of Stryker, these tests failed in Stryker's coverage run: ${tests}. So Exhibit ran Stryker a second time, and these counts come from the second run.${flaky}`);
  }
  if (details.first_run_stop) {
    parts.push(` In Exhibit's first run of Stryker, Stryker's coverage run stopped because ${describeStop(details.first_run_stop)}. So Exhibit ran Stryker a second time, and these counts come from the second run.`);
  }
  const lines = [parts.join('')];
  // A mutant is shown at its line. A mark has no line, so it is shown with its line_text.
  const show = (title, mutants, where = (mutant) => `${mutant.file}:${mutant.line}`, verb = 'became') => {
    if (!mutants?.length) return;
    lines.push(`  - ${title}:`);
    for (const mutant of mutants.slice(0, LISTED)) {
      const why = mutant.reason === undefined ? '' : `. Why: ${mutant.reason.replace(/\s+/g, ' ').trim()}`;
      lines.push(`    - ${where(mutant)} ${mutant.mutator}: \`${mutant.original}\` ${verb} \`${mutant.replacement}\`${why}`);
    }
    if (mutants.length > LISTED) lines.push(`    - and ${mutants.length - LISTED} more, listed in evidence.json.`);
  };
  show('Survived, though a test ran the line', details.survivors);
  show('Survived, because no test ran the line', details.no_coverage_mutants);
  show('Killed by a timeout, so check that the mutant really makes the tests hang', details.timeout_mutants);
  show('Counted as survived, because mutmut\'s test runner crashed on them, so read the mutmut log', details.test_runner_crash_mutants);
  show('Marked as equivalent, so they do not count', details.equivalent_mutants);
  show('Marks in the policy that matched no mutant on the changed lines, so fix or remove them', details.unmatched_marks, (mark) => `${mark.file} \`${mark.line_text}\``, 'to');
  return lines.join('\n');
}

export const mutation = mutationCollector();
