// Runs the cases of the bench (spec 9.18). For each case it makes a clone of its own, builds the
// two commits that Exhibit checks, runs `exhibit check` on them as a command, and reads the
// exhibit. src/bench.ts scores the results.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { outcome } from './bench.ts';
import { ToolError } from './tool-error.ts';

const run = promisify(execFile);

// The policy of a case goes into both commits under this name, and `exhibit check --policy` reads
// it from there. The repo's own evidence.yml, when it has one, is left as it is.
export const BENCH_POLICY = 'evidence.bench.yml';

// Every commit that the bench makes has this author and this time, so the same case gives the
// same commits, and two runs can be compared.
const WHO = { GIT_AUTHOR_NAME: 'Exhibit bench', GIT_AUTHOR_EMAIL: 'bench@example.com', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_NAME: 'Exhibit bench', GIT_COMMITTER_EMAIL: 'bench@example.com', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

// The env of the bench without the GIT_ variables, such as the GIT_DIR that git sets in a hook.
function withoutGit(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_')));
}

// The env for the git commands of the bench itself: no GIT_ variables, and no user or system git
// config, so the commits of a case are the same on each computer. Exhibit does not get this env.
// It gets withoutGit(env), because GIT_CONFIG_GLOBAL reaches the tests of the case's repo, and a
// test that writes a .gitconfig in a home folder of its own then fails: git ignores that file.
function cleanEnv(env, extra = {}) {
  return { ...withoutGit(env), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra };
}

async function git(cwd, args, { env, input = null }) {
  try {
    const child = run('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (input !== null) child.child.stdin.end(input);
    return (await child).stdout.trim();
  } catch (error) {
    const reason = String(error.stderr ?? '').trim().split('\n')[0] || error.message;
    throw new ToolError(`git ${args[0]} failed in ${cwd}: ${reason}`);
  }
}

// Makes the clone of one case in `dir` and builds its two commits. It returns { repo, base, head,
// branch, source_base, files }: the clone, the two commits to check, the branch that names the
// head, the commit of the repo that the base comes from, and the number of changed files.
//
// The repo of a case is one of:
// - { tree: DIR }: a folder of plain files. They become the one commit of a new repo.
// - { path: DIR }: a clone on this machine. The bench clones it, and never writes to it.
// - { url: URL, fetch: [REF] }: a repo on a forge. The bench keeps one copy in `work`/repos, fetches
//   each ref that `fetch` names, such as refs/pull/7/head, and clones from that copy.
//
// The change is `head`, a commit, or `patch`, a patch file that is put on the base. With `head`,
// the base is the merge base of `base` and `head`, so a base branch that moved on adds no change.
// Then the policy file is added to both, as BENCH_POLICY:
//   base commit = the base's files + the policy
//   head commit = the head's files + the policy, with the base commit as its parent
// So the policy is in the base commit, where `exhibit check` reads it, and it is no part of the
// change. The bench makes commits only in its own clone, with git's plumbing and an index file of
// its own, so no checkout is needed.
export async function prepareCase(item, { caseDir, dir, work, env = process.env, policyFile = null }) {
  const gitEnv = cleanEnv(env, WHO);
  const repo = join(dir, 'repo');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  let base;
  if (item.repo.tree !== undefined) {
    const tree = resolve(caseDir, item.repo.tree);
    if (!existsSync(tree)) throw new ToolError(`case ${item.id}: the tree ${tree} is not there.`);
    await cp(tree, repo, { recursive: true });
    await git(repo, ['init', '-q', '-b', 'main'], { env: gitEnv });
    await git(repo, ['add', '-A', '-f'], { env: gitEnv });
    await git(repo, ['commit', '-q', '-m', 'The base of the bench cases'], { env: gitEnv });
    base = await git(repo, ['rev-parse', item.base ?? 'HEAD'], { env: gitEnv });
  } else {
    const source = item.repo.path !== undefined ? resolve(caseDir, item.repo.path) : await mirror(item.repo, { work, env: gitEnv });
    if (!existsSync(source)) throw new ToolError(`case ${item.id}: the repo ${source} is not there.`);
    await run('git', ['clone', '-q', '--no-checkout', source, repo], { env: gitEnv }).catch((error) => {
      throw new ToolError(`case ${item.id}: git clone of ${source} failed: ${String(error.stderr ?? error.message).trim().split('\n')[0]}`);
    });
    // A plain clone copies only branches and tags. The commits of a case can be on other refs,
    // such as refs/pull/7/head in the copy of a forge repo, so fetch each one by its name.
    for (const ref of [item.base, item.head].filter((name) => name !== undefined)) {
      if (!(await hasCommit(repo, ref, gitEnv))) await run('git', ['fetch', '-q', 'origin', ref], { cwd: repo, env: gitEnv }).catch(() => {});
    }
    base = await commit(repo, item.base, item, gitEnv);
  }

  let headTree;
  if (item.head !== undefined) {
    const head = await commit(repo, item.head, item, gitEnv);
    base = await git(repo, ['merge-base', base, head], { env: gitEnv });
    headTree = `${head}^{tree}`;
  }
  const policyText = await readFile(policyFile ?? resolve(caseDir, item.policy), 'utf8').catch((error) => {
    throw new ToolError(`case ${item.id}: cannot read the policy ${policyFile ?? resolve(caseDir, item.policy)}: ${error.message}`);
  });
  const blob = await git(repo, ['hash-object', '-w', '--stdin'], { env: gitEnv, input: policyText });
  const index = join(dir, 'index');
  // The tree of `from`, after `patch` when there is one, with the policy file added.
  const treeWith = async (from, patch) => {
    const indexEnv = { ...gitEnv, GIT_INDEX_FILE: index };
    await rm(index, { force: true });
    await git(repo, ['read-tree', from], { env: indexEnv });
    if (patch) {
      const file = resolve(caseDir, patch);
      if (!existsSync(file)) throw new ToolError(`case ${item.id}: the patch ${file} is not there.`);
      await git(repo, ['apply', '--cached', file], { env: indexEnv }).catch((error) => {
        throw new ToolError(`case ${item.id}: the patch ${patch} does not apply on ${from.slice(0, 7)}. ${error.message}`);
      });
    }
    await git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${BENCH_POLICY}`], { env: indexEnv });
    return git(repo, ['write-tree'], { env: indexEnv });
  };
  const baseCommit = await git(repo, ['commit-tree', await treeWith(`${base}^{tree}`, null), '-p', base, '-m', `Bench base of ${item.id}`], { env: gitEnv });
  const headCommit = await git(repo, ['commit-tree', await treeWith(headTree ?? `${base}^{tree}`, item.patch), '-p', baseCommit, '-m', `Bench head of ${item.id}`], { env: gitEnv });
  // The fix signals read the branch name (spec 9.1), so the head gets the branch of the case.
  const branch = item.branch ?? `bench/${item.id}`;
  await git(repo, ['update-ref', `refs/heads/${branch}`, headCommit], { env: gitEnv });
  const files = (await git(repo, ['diff', '--name-only', baseCommit, headCommit], { env: gitEnv })).split('\n').filter((name) => name !== '').length;
  return { repo, base: baseCommit, head: headCommit, branch, source_base: base, files };
}

async function hasCommit(repo, ref, env) {
  return run('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: repo, env }).then(() => true, () => false);
}

async function commit(repo, ref, item, env) {
  if (!(await hasCommit(repo, ref, env))) throw new ToolError(`case ${item.id}: ${ref} is not a commit in its repo. For a repo with a url, name its ref under fetch.`);
  return git(repo, ['rev-parse', `${ref}^{commit}`], { env });
}

// The bench's own copy of a forge repo, in `work`/repos. It is made once, and each ref under
// `fetch` is fetched when the copy does not have it yet.
async function mirror({ url, fetch = [] }, { work, env }) {
  const dir = join(work, 'repos', createHash('sha256').update(url).digest('hex').slice(0, 16));
  if (!existsSync(dir)) {
    await mkdir(dirname(dir), { recursive: true });
    await run('git', ['clone', '-q', '--bare', url, dir], { env }).catch((error) => {
      throw new ToolError(`git clone of ${url} failed: ${String(error.stderr ?? error.message).trim().split('\n')[0]}`);
    });
  }
  for (const ref of fetch) {
    if (await hasCommit(dir, ref, env)) continue;
    await run('git', ['fetch', '-q', 'origin', `+${ref}:${ref}`], { cwd: dir, env }).catch((error) => {
      throw new ToolError(`git fetch of ${ref} from ${url} failed: ${String(error.stderr ?? error.message).trim().split('\n')[0]}`);
    });
  }
  return dir;
}

// Runs one case and returns its result line: { id, expect, verdict, result, points, gaps,
// seconds, reason }. With `testCache`, a folder, the check keeps its runs of the test command
// there and reads the ones that are there already (spec 9.3), and the line also has `test_runs`
// and `from_cache`. `exhibit` is the command line that starts Exhibit, such as
// ['bun', '/path/bin/exhibit.ts']. The exhibit, the summary and the output of the check go to
// `out`/ID, so a person can read why a case got its verdict. A case that cannot be prepared, and
// a check that writes no exhibit, get the verdict `error` with the reason.
export async function runCase(item, { caseDir, work, out, exhibit, env = process.env, policyFile = null, testCache = null, clock = () => performance.now() }) {
  const started = clock();
  const caseOut = join(out, item.id);
  await rm(caseOut, { recursive: true, force: true });
  await mkdir(caseOut, { recursive: true });
  let verdict = 'error';
  let evidence = null;
  let reason = null;
  let testRuns = null;
  try {
    const prepared = await prepareCase(item, { caseDir, dir: join(work, 'cases', item.id), work, env, policyFile });
    const args = ['check', '--base', prepared.base, '--head', prepared.branch, '--policy', BENCH_POLICY, '--json', ...(testCache ? ['--test-cache', testCache] : [])];
    const { stdout } = await command([...exhibit, ...args], { cwd: prepared.repo, env: withoutGit(env), log: join(caseOut, 'check.log') });
    // With the test cache, the check says how many runs of the test command it read and made.
    testRuns = lastJson(stdout)?.test_cache ?? null;
    for (const name of ['evidence.json', 'summary.md']) {
      await copyFile(join(prepared.repo, '.exhibit', name), join(caseOut, name)).catch(() => {});
    }
    const text = await readFile(join(caseOut, 'evidence.json'), 'utf8').catch(() => null);
    if (text === null) {
      reason = `the check wrote no exhibit. Read ${join(caseOut, 'check.log')}.`;
    } else {
      evidence = JSON.parse(text);
      verdict = evidence.verdict;
    }
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    reason = error.message;
  }
  const seconds = (clock() - started) / 1000;
  // `from_cache` is true when no run of the test command was made: each one came from the cache.
  const cache = testRuns ? { test_runs: testRuns, from_cache: testRuns.kept === 0 && testRuns.read > 0 } : {};
  return { id: item.id, expect: item.expect, verdict, ...outcome(item, verdict, evidence), seconds, ...cache, ...(reason ? { reason } : {}) };
}

// The last line of `text` that is a JSON object, or null. `exhibit check --json` prints one.
function lastJson(text) {
  for (const line of text.trim().split('\n').reverse()) {
    try {
      const value = JSON.parse(line);
      if (value !== null && typeof value === 'object') return value;
    } catch { /* not JSON, so try the line before it */ }
  }
  return null;
}

// Scores the stored exhibit of one case (its `exhibit` file) and runs nothing. It returns the
// result line of runCase, with `stored: true` and no time. The exhibit is what a real run of
// Exhibit said about the case at some time, so the line says nothing about the Exhibit in this
// checkout or about the case's policy file.
export async function storedCase(item, { caseDir }) {
  const file = resolve(caseDir, item.exhibit);
  let evidence;
  try {
    evidence = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new ToolError(`case ${item.id}: cannot read the stored exhibit ${file}: ${error.message}`);
  }
  if (typeof evidence?.verdict !== 'string' || !Array.isArray(evidence.requirements)) throw new ToolError(`case ${item.id}: ${file} is not an exhibit.`);
  return { id: item.id, expect: item.expect, verdict: evidence.verdict, ...outcome(item, evidence.verdict, evidence), seconds: null, stored: true };
}

// Runs a command with its output in a log file, and gives back its exit code and what it printed
// on stdout. A verdict of needs_person makes `exhibit check` exit 1, so an exit code other than 0
// is no failure here.
function command(argv, { cwd, env, log }) {
  return new Promise<{ code: number | null, stdout: string }>((done, fail) => {
    const stream = createWriteStream(log);
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stdout.pipe(stream, { end: false });
    child.stderr.pipe(stream, { end: false });
    child.on('error', (error) => fail(new ToolError(`could not start ${argv[0]}: ${error.message}`)));
    child.on('close', (code) => stream.end(() => done({ code, stdout })));
  });
}

// Runs every case, `jobs` at a time, and returns the result lines in the order of the cases.
// `onResult` gets each line as soon as its case ends. It also writes `out`/results.json.
export async function runCases(cases, { jobs = 1, onResult = null, ...options }: any) {
  const results = new Array(cases.length);
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const i = next;
      next += 1;
      results[i] = await runCase(cases[i], options);
      if (onResult) onResult(results[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, cases.length)) }, worker));
  await mkdir(options.out, { recursive: true });
  await writeFile(join(options.out, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  return results;
}
