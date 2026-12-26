import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOST_EVIDENCE_BYTES } from '../src/commands/publish.ts';
import { checkExhibit } from '../src/exhibit-schema.ts';
import { readStoredExhibits } from '../src/storage.ts';
import { dropGitEnv, gitEnv } from './fixtures/git-env.js';

dropGitEnv();
const bin = fileURLToPath(new URL('../bin/exhibit.ts', import.meta.url));
const IDENTITY = { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' };

// An exhibit that passes the schema, for PR `pr` at the commit `head`.
function exhibit(pr, head) {
  return {
    exhibit_version: '0.1.0',
    policy: { path: 'evidence.yml', sha256: null },
    repo: 'acme/widgets',
    pr,
    base: 'a'.repeat(40),
    head,
    classification: {
      kinds: [], risk: 'medium', fix: false, fix_signal: null, feature: false,
      signals_from: 'pr', merge_without_reading: 'never', used_default: true, policy_changed: false
    },
    requirements: [],
    verdict: 'meets_policy',
    gaps: [],
    checks_by_author: { builder: 0, hidden: 0 },
    flaky_tests: [],
    environment: { node: '20.x', os: 'linux' },
    created_at: '2026-11-20T10:00:00Z'
  };
}

// A bare remote, and a clone of it with one commit on main. `clone()` makes one more clone, for a
// second run that publishes from another machine.
function buildFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  mkdirSync(home);
  const remote = join(dir, 'remote.git');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(home, IDENTITY) });
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  const repo = join(dir, 'repo');
  git(dir, 'clone', '-q', remote, repo);
  writeFileSync(join(repo, 'app.js'), 'export const a = 1;\n');
  git(repo, 'add', 'app.js');
  git(repo, 'commit', '-q', '-m', 'app');
  git(repo, 'push', '-q', 'origin', 'main');
  let clones = 0;
  const clone = () => {
    clones += 1;
    const path = join(dir, `clone-${clones}`);
    git(dir, 'clone', '-q', remote, path);
    return path;
  };
  const writeExhibit = (cwd, name, value) => {
    const path = join(cwd, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
    return path;
  };
  return { dir, home, remote, repo, git, clone, writeExhibit };
}

const publishArgs = (file, extra = []) => [bin, 'publish', '--evidence', file, ...extra];
const runPublish = ({ home }, cwd, file, extra) => spawnSync(process.execPath, publishArgs(file, extra), { cwd, encoding: 'utf8', env: gitEnv(home, IDENTITY) });

// What git says about the clone's own state: the checked-out branch, its commit, the status of
// the working tree and index, and every ref other than the remote-tracking ones.
function localState({ git }, cwd) {
  return {
    branch: git(cwd, 'symbolic-ref', 'HEAD'),
    head: git(cwd, 'rev-parse', 'HEAD'),
    status: git(cwd, 'status', '--porcelain', '--untracked-files=all'),
    refs: git(cwd, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter((line) => !line.startsWith('refs/remotes/')).join('\n')
  };
}

const HEAD_1 = '1'.repeat(40);
const HEAD_2 = '2'.repeat(40);

test('publish makes exhibit-data on the remote, writes prs/<pr>/<head>.json, and leaves the working tree and branch alone', (t) => {
  const fixture = buildFixture(t);
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  assert.deepEqual(checkExhibit(JSON.parse(readFileSync(file, 'utf8'))), []);
  const before = localState(fixture, fixture.repo);

  const run = runPublish(fixture, fixture.repo, file);

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`^Stored prs/12/${HEAD_1}\\.json on exhibit-data in commit [0-9a-f]{40}, pushed to origin\\.\\n$`));
  assert.deepEqual(localState(fixture, fixture.repo), before);
  const stored = fixture.git(fixture.remote, 'show', `exhibit-data:prs/12/${HEAD_1}.json`);
  assert.equal(stored, readFileSync(file, 'utf8'));
  // The data branch has no shared history with main: one commit, with no parent.
  assert.equal(fixture.git(fixture.remote, 'rev-list', '--count', 'exhibit-data').trim(), '1');
  assert.equal(fixture.git(fixture.remote, 'ls-tree', '-r', '--name-only', 'exhibit-data'), `prs/12/${HEAD_1}.json\n`);
});

test('two publishes that race on the same remote both land', async (t) => {
  const fixture = buildFixture(t);
  const one = fixture.clone();
  const two = fixture.clone();
  // Make the branch first, so both runs start from the same tip and one push must be refused.
  assert.equal(runPublish(fixture, fixture.repo, fixture.writeExhibit(fixture.dir, 'zero.json', exhibit(1, HEAD_1))).status, 0);
  const files = [
    fixture.writeExhibit(fixture.dir, 'one.json', exhibit(12, HEAD_1)),
    fixture.writeExhibit(fixture.dir, 'two.json', exhibit(13, HEAD_2))
  ];

  const results = await Promise.all([one, two].map((cwd, i) => new Promise((done) => {
    const child = spawn(process.execPath, publishArgs(files[i]), { cwd, env: gitEnv(fixture.home, IDENTITY) });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => done({ status, stderr }));
  })));

  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.equal(
    fixture.git(fixture.remote, 'ls-tree', '-r', '--name-only', 'exhibit-data'),
    [`prs/1/${HEAD_1}.json`, `prs/12/${HEAD_1}.json`, `prs/13/${HEAD_2}.json`].join('\n') + '\n'
  );
  assert.equal(fixture.git(fixture.remote, 'rev-list', '--count', 'exhibit-data').trim(), '3');
});

test('publishing the same exhibit twice makes one commit, and the second run exits 0', (t) => {
  const fixture = buildFixture(t);
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));

  const first = runPublish(fixture, fixture.repo, file);
  const tip = fixture.git(fixture.remote, 'rev-parse', 'exhibit-data');
  const second = runPublish(fixture, fixture.repo, file);

  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, `prs/12/${HEAD_1}.json on exhibit-data on origin already holds this exhibit. Nothing changed.\n`);
  assert.equal(fixture.git(fixture.remote, 'rev-parse', 'exhibit-data'), tip);
  assert.equal(fixture.git(fixture.remote, 'rev-list', '--count', 'exhibit-data').trim(), '1');
});

test('storage: local writes to the folder and makes no git change', (t) => {
  const fixture = buildFixture(t);
  writeFileSync(join(fixture.repo, 'evidence.yml'), 'settings:\n  storage: local\n  local_path: ../stored\n');
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  const before = localState(fixture, fixture.repo);
  const remoteRefs = fixture.git(fixture.remote, 'for-each-ref');

  const run = runPublish(fixture, fixture.repo, file);

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `Wrote ../stored/prs/12/${HEAD_1}.json.\n`);
  assert.equal(readFileSync(join(fixture.dir, 'stored', 'prs', '12', `${HEAD_1}.json`), 'utf8'), readFileSync(file, 'utf8'));
  assert.deepEqual(localState(fixture, fixture.repo), before);
  assert.equal(fixture.git(fixture.remote, 'for-each-ref'), remoteRefs);
});

test('an evidence file that does not fit the schema gives exit 2 and stores nothing', (t) => {
  const fixture = buildFixture(t);
  const bad = { ...exhibit(12, HEAD_1), verdict: 'probably_fine' };
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', bad);
  const folder = join(fixture.dir, 'stored');

  const toBranch = runPublish(fixture, fixture.repo, file);
  const toFolder = runPublish(fixture, fixture.repo, file, ['--storage', 'local', '--local-path', folder]);

  for (const run of [toBranch, toFolder]) {
    assert.equal(run.status, 2);
    assert.match(run.stderr, /does not fit the evidence\.json schema, so nothing was stored:\n {2}\/verdict: must be meets_policy, needs_person or error, not "probably_fine"/);
  }
  assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
  assert.equal(existsSync(folder), false);
  assert.deepEqual(readdirSync(fixture.dir).sort(), ['evidence.json', 'home', 'remote.git', 'repo']);
});

test('a remote that refuses the push gives exit 2 after one more fetch, with git\'s reason', (t) => {
  const fixture = buildFixture(t);
  const hook = join(fixture.remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "pushes from CI are not allowed" >&2\nexit 1\n', { mode: 0o755 });
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));

  const run = runPublish(fixture, fixture.repo, file);

  assert.equal(run.status, 2);
  assert.match(run.stderr, /^exhibit: could not push prs\/12\/1{40}\.json on exhibit-data to origin: .*pushes from CI are not allowed/);
  assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
  assert.equal(fixture.git(fixture.repo, 'for-each-ref', 'refs/exhibit'), '');
});

test('with no identity in git, the commit is made by Exhibit, and an empty GIT_AUTHOR_NAME counts as no name', (t) => {
  const fixture = buildFixture(t);
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  // user.useConfigOnly stops git from making up a name from the account and host, as a CI
  // runner with no user.name does.
  const env = gitEnv(fixture.home, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.useConfigOnly', GIT_CONFIG_VALUE_0: 'true', GIT_AUTHOR_NAME: '' });

  const run = spawnSync(process.execPath, publishArgs(file), { cwd: fixture.repo, encoding: 'utf8', env });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    fixture.git(fixture.remote, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', 'exhibit-data'),
    'Exhibit <exhibit@users.noreply.github.com>|Exhibit <exhibit@users.noreply.github.com>\n'
  );
});

test('a name that git refuses for the commit gives exit 2 with git\'s reason, not a bug in Exhibit, and stores nothing', (t) => {
  const fixture = buildFixture(t);
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));

  const run = spawnSync(process.execPath, publishArgs(file), { cwd: fixture.repo, encoding: 'utf8', env: gitEnv(fixture.home, { ...IDENTITY, GIT_AUTHOR_NAME: '<>' }) });

  assert.equal(run.status, 2);
  assert.match(run.stderr, /^exhibit: could not make the commit for prs\/12\/1{40}\.json: .*disallowed characters/);
  assert.doesNotMatch(run.stderr, /a bug in Exhibit/);
  assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
  assert.equal(fixture.git(fixture.repo, 'for-each-ref', 'refs/exhibit'), '');
});

test('a 403 when posting the comment gives exit 2 and a plain message, and the exhibit stays on the data branch', (t) => {
  const fixture = buildFixture(t);
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  const preload = fileURLToPath(new URL('../test-support/preload-replay-fetch.ts', import.meta.url));
  const replies = fileURLToPath(new URL('./fixtures/github/pr-comment-forbidden.json', import.meta.url));
  const env = gitEnv(fixture.home, { ...IDENTITY, GITHUB_TOKEN: 'test-token', EXHIBIT_TEST_FIXTURE: replies });

  const run = spawnSync(process.execPath, ['--import', preload, ...publishArgs(file, ['--comment'])], { cwd: fixture.repo, encoding: 'utf8', env });

  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /^Stored prs\/12\/1{40}\.json on exhibit-data in commit [0-9a-f]{40}, pushed to origin\.\n$/);
  assert.equal(run.stderr, `exhibit: the exhibit is stored at prs/12/${HEAD_1}.json on exhibit-data, but the comment on PR 12 was not posted: GitHub answered 403 (Resource not accessible by integration) for /repos/acme/widgets/issues/12/comments. The token may lack access, or the rate limit is used up: check the token, or wait and try again. A fine-grained GITHUB_TOKEN needs the permission "Pull requests: write" for this request.\n`);
  assert.equal(fixture.git(fixture.remote, 'show', `exhibit-data:prs/12/${HEAD_1}.json`), readFileSync(file, 'utf8'));
});

test('--comment with no GITHUB_TOKEN gives exit 2 and stores nothing', (t) => {
  const fixture = buildFixture(t);
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));

  const run = runPublish(fixture, fixture.repo, file, ['--comment']);

  assert.equal(run.status, 2);
  assert.match(run.stderr, /^exhibit: GITHUB_TOKEN is not set\. --comment posts on the PR in GitHub/);
  assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
});

test('--policy reads the storage settings from that file', (t) => {
  const fixture = buildFixture(t);
  mkdirSync(join(fixture.repo, 'ci'));
  writeFileSync(join(fixture.repo, 'ci', 'policy.yml'), 'settings:\n  storage: local\n  local_path: ../from-ci\n');
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  const run = runPublish(fixture, fixture.repo, file, ['--policy', 'ci/policy.yml']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `Wrote ../from-ci/prs/12/${HEAD_1}.json.\n`);
  assert.match(runPublish(fixture, fixture.repo, file, ['--policy', '../x.yml']).stderr, /--policy must be the path of a file in the repo/);
});

// The review of PR 220, finding 4: with a typo in --policy, publish used the default storage, so
// it could push to exhibit-data when the real policy says storage: local.
test('a --policy file that is not there exits 2 and stores nothing, and with no --policy a missing evidence.yml uses the defaults', (t) => {
  const fixture = buildFixture(t);
  mkdirSync(join(fixture.repo, '.github'));
  writeFileSync(join(fixture.repo, '.github', 'evidence.yml'), 'settings:\n  storage: local\n');
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  const run = runPublish(fixture, fixture.repo, file, ['--policy', '.github/evidnce.yml']);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^exhibit: --policy names \.github\/evidnce\.yml, but there is no such file\. Check the path\.$/m);
  assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
  // With no --policy and no evidence.yml, the policy is empty, so the default storage holds.
  const plain = runPublish(fixture, fixture.repo, file, []);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /on exhibit-data in commit/);
});

// The GitHub Action passes enforce to publish on its own, whether or not it posts a comment.
test('--enforce without --comment is allowed, and posts nothing', (t) => {
  const fixture = buildFixture(t);
  writeFileSync(join(fixture.repo, 'evidence.yml'), 'settings:\n  storage: local\n');
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  const run = runPublish(fixture, fixture.repo, file, ['--enforce']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `Wrote .exhibit/out/prs/12/${HEAD_1}.json.\n`);
});

// When the check wrote no exhibit, a failure to post the error comment still says that there was
// no exhibit, so a person does not look for a stored one.
test('with no evidence.json, a 403 when posting the error comment gives exit 2 and a plain message', (t) => {
  const fixture = buildFixture(t);
  mkdirSync(join(fixture.repo, '.exhibit'));
  writeFileSync(join(fixture.repo, '.exhibit', 'summary.md'), '# Exhibit check: Exhibit failed\n');
  const preload = fileURLToPath(new URL('../test-support/preload-replay-fetch.ts', import.meta.url));
  const replies = fileURLToPath(new URL('./fixtures/github/pr-comment-forbidden.json', import.meta.url));
  const env = gitEnv(fixture.home, { ...IDENTITY, GITHUB_TOKEN: 'test-token', EXHIBIT_TEST_FIXTURE: replies });

  const run = spawnSync(process.execPath, ['--import', preload, ...publishArgs('.exhibit/evidence.json', ['--comment', '--pr', '12', '--repo', 'acme/widgets'])], { cwd: fixture.repo, encoding: 'utf8', env });

  assert.equal(run.status, 2, run.stderr);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, 'exhibit: exhibit check wrote no .exhibit/evidence.json, and the comment on PR 12 that says so was not posted: GitHub answered 403 (Resource not accessible by integration) for /repos/acme/widgets/issues/12/comments. The token may lack access, or the rate limit is used up: check the token, or wait and try again. A fine-grained GITHUB_TOKEN needs the permission "Pull requests: write" for this request.\n');
  assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
});

// In the GitHub Action, the check job runs the PR's code, and that code can rewrite
// .exhibit/evidence.json before the upload. Publish cannot run the check again, but it can refuse
// an exhibit that is not for the PR event: the Action passes the event's repo, PR and head.
test('--pr, --repo and --head must match the exhibit, or publish exits 2 and stores nothing', (t) => {
  const fixture = buildFixture(t);
  const event = ['--pr', '12', '--repo', 'acme/widgets', '--head', HEAD_1];
  const refused = (value, said) => {
    const file = fixture.writeExhibit(fixture.dir, 'evidence.json', value);
    const run = runPublish(fixture, fixture.repo, file, event);
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, `exhibit: ${file} is the exhibit for ${said}, not for PR 12 in acme/widgets at ${HEAD_1}, so nothing was stored. Its head, PR and repo must be the ones of the PR event. A push to the PR while the check ran, or a step in the check job that rewrote the file, can cause this.\n`);
    assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
  };
  refused(exhibit(12, HEAD_2), `PR 12 in acme/widgets at ${HEAD_2}`);
  refused(exhibit(13, HEAD_1), `PR 13 in acme/widgets at ${HEAD_1}`);
  refused({ ...exhibit(12, HEAD_1), repo: 'acme/gadgets' }, `PR 12 in acme/gadgets at ${HEAD_1}`);
  // An exhibit with no repo is not the event's exhibit when --repo names one.
  refused({ ...exhibit(12, HEAD_1), repo: null }, `PR 12 in no named repo at ${HEAD_1}`);

  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  // GitHub gives lowercase SHAs, but a SHA in capitals names the same commit.
  const run = runPublish(fixture, fixture.repo, file, ['--pr', '12', '--repo', 'Acme/Widgets', '--head', HEAD_1.toUpperCase()]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fixture.git(fixture.remote, 'show', `exhibit-data:prs/12/${HEAD_1}.json`), readFileSync(file, 'utf8'));
});

test('--head must be a full commit SHA', (t) => {
  const fixture = buildFixture(t);
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', exhibit(12, HEAD_1));
  for (const bad of ['main', HEAD_1.slice(0, 12), '', `${HEAD_1}0`, '3'.repeat(63), '3'.repeat(65)]) {
    const run = runPublish(fixture, fixture.repo, file, ['--head', bad]);
    assert.equal(run.status, 2, bad);
    assert.match(run.stderr, new RegExp(`^exhibit: --head must be a full commit SHA of 40 or 64 hex digits, not "${bad}"\\.`));
  }
  // A SHA-256 repo has 64-digit SHAs, so --head takes one. This one is not the exhibit's head, so
  // publish gets past the SHA check and refuses at the match.
  const long = '3'.repeat(64);
  const run = runPublish(fixture, fixture.repo, file, ['--head', long]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, new RegExp(`^exhibit: ${file} is the exhibit for PR 12 in acme/widgets at ${HEAD_1}, not for PR 12 in acme/widgets at ${long}, so nothing was stored\\.`));
  assert.equal(fixture.git(fixture.remote, 'for-each-ref', 'refs/heads/exhibit-data'), '');
});

// The check job runs the change's code, which can write any file as evidence.json. Publish stores
// that file, so one far larger than any exhibit must not reach the data branch.
test('an evidence file larger than the limit gives exit 2 and stores nothing, and one under it is stored', (t) => {
  const fixture = buildFixture(t);
  const folder = join(fixture.dir, 'stored');
  const huge = { ...exhibit(12, HEAD_1), flaky_tests: ['x'.repeat(MOST_EVIDENCE_BYTES)] };
  const file = fixture.writeExhibit(fixture.dir, 'evidence.json', huge);
  const refused = runPublish(fixture, fixture.repo, file, ['--storage', 'local', '--local-path', folder]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /evidence\.json has \d+ bytes, more than the 5242880 that publish stores, so nothing was stored/);
  assert.equal(existsSync(folder), false);

  const fine = fixture.writeExhibit(fixture.dir, 'evidence.json', { ...exhibit(12, HEAD_1), flaky_tests: ['x'.repeat(1000)] });
  const stored = runPublish(fixture, fixture.repo, fine, ['--storage', 'local', '--local-path', folder]);
  assert.equal(stored.status, 0, stored.stderr);
  assert.equal(existsSync(join(folder, 'prs', '12', `${HEAD_1}.json`)), true);
});

// The backtest reads stored exhibits by the PR and head commit in their path. A file that names
// another PR or head inside is not that exhibit, and must not stand in for the other PR.
test('readStoredExhibits keeps an exhibit that names the PR and head of its path, and leaves out one that names another', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-stored-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (pr, head, content) => {
    mkdirSync(join(dir, 'stored', 'prs', String(pr)), { recursive: true });
    writeFileSync(join(dir, 'stored', 'prs', String(pr), `${head}.json`), JSON.stringify(content));
  };
  put(12, HEAD_1, exhibit(12, HEAD_1));
  put(13, HEAD_1, exhibit(99, HEAD_1));
  put(14, HEAD_1, exhibit(14, 'b'.repeat(40)));
  const heads = new Map([[12, HEAD_1], [13, HEAD_1], [14, HEAD_1]]);
  const { exhibits, bad } = await readStoredExhibits(dir, { storage: 'local', local_path: 'stored' }, heads, { check: checkExhibit });
  assert.deepEqual([...exhibits.keys()], [12]);
  assert.deepEqual(bad, [`stored/prs/13/${HEAD_1}.json`, `stored/prs/14/${HEAD_1}.json`]);
});
