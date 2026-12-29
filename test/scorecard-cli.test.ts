import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitEnv } from './fixtures/git-env.js';

// `exhibit scorecard` as a person runs it (spec 7 and 9.15).

const bin = fileURLToPath(new URL('../bin/exhibit.ts', import.meta.url));
const replay = fileURLToPath(new URL('../test-support/preload-replay-fetch.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/github/acme-widgets.json', import.meta.url));
const IDENTITY = { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com' };

function newFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-scorecard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function exhibit(cwd, args) {
  const env = gitEnv(cwd, { EXHIBIT_TEST_FIXTURE: fixture, GITHUB_TOKEN: 'test-token', ...IDENTITY });
  return spawnSync(process.execPath, ['--import', replay, bin, ...args], { cwd, env, encoding: 'utf8' });
}

const read = (cwd, name) => readFileSync(join(cwd, name), 'utf8');

// Stores one exhibit for each of `lines` on a data branch, as exhibit publish does (spec 9.12).
function storeExhibits(cwd, lines, verdictOf) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(cwd, IDENTITY) });
  git('init', '-q', '-b', 'exhibit-data');
  for (const line of lines) {
    const verdict = verdictOf(line);
    const stored = {
      exhibit_version: '0.2.1', policy: { path: 'evidence.yml', sha256: null }, repo: 'acme/widgets', pr: line.number, base: line.base_sha, head: line.head_sha,
      classification: { kinds: [], risk: 'medium', fix: false, fix_signal: null, feature: false, signals_from: 'pr', merge_without_reading: 'never', used_default: true, policy_changed: false },
      requirements: [{ type: 'tests-before-after', params: {}, kinds: ['default'], status: verdict === 'meets_policy' ? 'met' : 'failed', details: {}, author: 'builder', duration_ms: 1 }],
      verdict, gaps: [], checks_by_author: { builder: 1, hidden: 0 }, flaky_tests: [], environment: { bun: '1.4.x', os: 'linux' }, created_at: '2026-11-20T10:00:00Z'
    };
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: JSON.stringify(stored), encoding: 'utf8', env: gitEnv(cwd) }).trim();
    git('update-index', '--add', '--cacheinfo', `100644,${blob},prs/${line.number}/${line.head_sha}.json`);
  }
  git('commit', '-q', '-m', 'exhibits');
}

test('exhibit scorecard counts the PRs with a stored exhibit, writes both reports, and changes no other file', (t) => {
  const cwd = newFolder(t);
  assert.equal(exhibit(cwd, ['history', '--repo', 'acme/widgets']).status, 0);
  const history = read(cwd, '.exhibit/history.jsonl');
  const lines = history.trim().split('\n').map((line) => JSON.parse(line));
  storeExhibits(cwd, lines, (line) => (line.number % 2 === 0 ? 'meets_policy' : 'needs_person'));

  const run = exhibit(cwd, ['scorecard', '--wait', '0', '--json']);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.counted, lines.length);
  assert.equal(result.merged_prs, lines.length);
  assert.deepEqual(result.left_out, { no_exhibit: 0, too_new: 0 });
  assert.deepEqual(result.by_verdict.map((row) => row.verdict), ['meets_policy', 'needs_person']);
  assert.equal(result.by_verdict[0].prs + result.by_verdict[1].prs, lines.length);
  // The PRs that the history's own SZZ links name with a confidence of 0.5 or more. This folder is
  // no clone, so SZZ ran no blame and there are none: test/scorecard.test.ts covers the links.
  const linked = new Set(lines.filter((line) => line.classification.fix).flatMap((line) => (line.szz?.links ?? []).filter((link) => link.confidence >= 0.5).map((link) => link.pr)));
  assert.deepEqual(result.prs.filter((pr) => pr.later_fixed).map((pr) => pr.number).sort((a, b) => a - b), [...linked].sort((a, b) => a - b));
  assert.deepEqual(result.report, { markdown: '.exhibit/scorecard.md', html: '.exhibit/scorecard.html' });
  assert.ok(read(cwd, '.exhibit/scorecard.md').startsWith('# Scorecard of the stored verdicts on acme/widgets\n'));
  assert.match(read(cwd, '.exhibit/scorecard.html'), /<title>Scorecard of the stored verdicts on acme\/widgets<\/title>/);
  assert.equal(read(cwd, '.exhibit/history.jsonl'), history);

  // With the wait of 30 days, the PRs merged in the 30 days before the newest merge are not counted.
  const plain = exhibit(cwd, ['scorecard']);
  assert.equal(plain.status, 0, plain.stderr);
  const newest = Math.max(...lines.map((line) => Date.parse(line.merged_at)));
  const old = lines.filter((line) => newest - Date.parse(line.merged_at) >= 30 * 24 * 60 * 60 * 1000).length;
  assert.ok(old < lines.length, 'the fixture has a PR that is too new');
  assert.match(plain.stdout, new RegExp(`\\n${old} PRs? of the ${lines.length} merged PRs in the history are counted\\. 0 PRs have no stored exhibit for the head commit\\. ${lines.length - old} PRs? merged less than 30 days before the newest merge`));
  assert.match(plain.stdout, /Wrote the report to \.exhibit\/scorecard\.md and \.exhibit\/scorecard\.html\.\n$/);
});

test('exhibit scorecard with no stored exhibit counts nothing and says so, and a bad --wait or no history exits 2', (t) => {
  const cwd = newFolder(t);
  const none = exhibit(cwd, ['scorecard']);
  assert.equal(none.status, 2);
  assert.equal(none.stderr, 'exhibit: there is no .exhibit/history.jsonl in this folder. Run exhibit history first, inside a clone of the repo.\n');

  assert.equal(exhibit(cwd, ['history', '--repo', 'acme/widgets']).status, 0);
  const empty = exhibit(cwd, ['scorecard']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /^No PR could be counted, so the scorecard says nothing yet\.\n0 PRs of the /);

  const bad = exhibit(cwd, ['scorecard', '--wait', 'soon']);
  assert.equal(bad.status, 2);
  assert.equal(bad.stderr, 'exhibit: --wait must be a whole number of days, 0 or more, not "soon".\n');
  const unknown = exhibit(cwd, ['scorecard', '--from', '2026-01-01']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^exhibit: Unknown option '--from'.*Usage: exhibit scorecard \[--wait DAYS\] \[--json\]\n$/);
});
