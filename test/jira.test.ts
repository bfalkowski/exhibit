import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { classifyWithTracker, ticketKey } from '../src/fix-signals.ts';
import { createJiraTracker, JiraReplyError } from '../src/jira.ts';
import { buildReport, escapedDefects } from '../src/report.ts';
import { ToolError } from '../src/tool-error.ts';
import { replayFetch } from '../test-support/replay-fetch.ts';

// Jira replies in the shape of Jira's REST API v2 "get issue", keyed by path and query, so no test
// reaches the network. Exhibit's developer has no Jira site, so the replies were written from
// Jira's documented reply shape, not recorded from a live site.
const REPLIES = fileURLToPath(new URL('./fixtures/jira/acme.json', import.meta.url));
const SITE = 'https://acme.atlassian.net';
const SIGNALS = ['label:bug', 'tracker:jira'];

function jira(settings = {}, { email } = {}) {
  const fetch = replayFetch(REPLIES);
  const tracker = createJiraTracker({ settings: { site: SITE, ...settings }, token: 'secret-jira-token', email, fetch });
  return { tracker, fetch };
}

const pr = (title, { branch = 'topic', labels = [] } = {}) => ({ number: 9, title, labels, branch });
const classify = async (title, settings, options) => (await classifyWithTracker(pr(title, options), SIGNALS, jira(settings).tracker)).classification;

test('a key whose Jira issue is a Bug matches, and fix_signal names the issue', async () => {
  assert.deepEqual(await classify('PAY-482: Crash on empty cart'), { fix: true, fix_signal: 'jira:PAY-482' });
});

test('a key whose Jira issue is a Story does not match', async () => {
  assert.deepEqual(await classify('PAY-483: Add a coupon field'), { fix: false, fix_signal: null });
});

test('settings.jira.issue_types replaces the default list of bug types', async () => {
  const settings = { issue_types: ['Defect'] };
  assert.deepEqual(await classify('PAY-484: Rounding is off', settings), { fix: true, fix_signal: 'jira:PAY-484' });
  assert.deepEqual(await classify('PAY-482: Crash on empty cart', settings), { fix: false, fix_signal: null });
});

// The author picks the title, so a key that Jira does not know must not settle "no fix" alone:
// the answer is unanswered, and exhibit check makes it a gap for a person.
test('an unknown key (404) does not match, gives no problem, and is unanswered', async () => {
  const { tracker } = jira();
  const result = await classifyWithTracker(pr('PAY-404: Something'), SIGNALS, tracker);
  assert.deepEqual(result, { classification: { fix: false, fix_signal: null }, problem: null, ticket: { issue: 'jira:PAY-404', type: null }, unanswered: { signal: 'tracker:jira', key: 'PAY-404', reason: 'Jira has no ticket PAY-404.' } });
  assert.deepEqual(tracker.counts(), { requests: 1, not_found: 1 });
});

// The record a history line saves for PAY-482, a Bug (spec 8.3).
const SAVED_BUG = { issue: 'jira:PAY-482', type: 'Bug', created_at: '2026-01-05T09:30:00.000Z', found_field: null, found: [] };

test('the answer gives the record that a history line saves, with what Jira said', async () => {
  const result = await classifyWithTracker(pr('PAY-482: Crash'), SIGNALS, jira().tracker);
  assert.deepEqual(result.ticket, SAVED_BUG);
});

test('a kept line with a saved record for the same issue is classified from it, with no request', async () => {
  const { tracker } = jira();
  const result = await classifyWithTracker(pr('PAY-482: Crash'), SIGNALS, tracker, { saved: SAVED_BUG, reuse: true });
  assert.deepEqual(result, { classification: { fix: true, fix_signal: 'jira:PAY-482' }, problem: null, ticket: SAVED_BUG, unanswered: null });
  assert.equal(tracker.counts().requests, 0);
  // The record says what Jira said, so a change to issue_types reaches it with no request.
  const defect = await classifyWithTracker(pr('PAY-482: Crash'), SIGNALS, jira({ issue_types: ['Defect'] }).tracker, { saved: SAVED_BUG, reuse: true });
  assert.deepEqual(defect.classification, { fix: false, fix_signal: null });
  // A saved 404 answers too.
  const unknown = await classifyWithTracker(pr('PAY-404: x'), SIGNALS, tracker, { saved: { issue: 'jira:PAY-404', type: null }, reuse: true });
  assert.deepEqual(unknown.classification, { fix: false, fix_signal: null });
  assert.equal(tracker.counts().requests, 0);
});

test('a saved record for another issue, or with another found_field, does not answer, so Jira is asked', async () => {
  const { tracker } = jira();
  const other = await classifyWithTracker(pr('PAY-483: Renamed'), SIGNALS, tracker, { saved: SAVED_BUG, reuse: true });
  assert.deepEqual(other.classification, { fix: false, fix_signal: null });
  assert.equal(other.ticket.issue, 'jira:PAY-483');
  const found = await classifyWithTracker(pr('PAY-482: Crash'), SIGNALS, tracker, { saved: { ...SAVED_BUG, found_field: 'customfield_1' }, reuse: true });
  assert.deepEqual(found.ticket, SAVED_BUG);
  assert.equal(tracker.counts().requests, 2);
});

test('a line that is read asks Jira, and keeps its saved record when Jira answers 5xx', async () => {
  const saved = { ...SAVED_BUG, issue: 'jira:PAY-503' };
  const result = await classifyWithTracker(pr('PAY-503: Crash'), SIGNALS, jira().tracker, { saved });
  assert.deepEqual(result.classification, { fix: true, fix_signal: 'jira:PAY-503' });
  assert.deepEqual(result.ticket, saved);
  assert.match(result.problem, /^the tracker:jira signal could not check PAY-503, so the PR keeps the answer saved in the history file \(jira:PAY-503\)\. Jira answered 503/);
  // The saved answer stands in, so the tracker did answer for this PR.
  assert.equal(result.unanswered, null);
});

test('with no token, a saved record answers with no problem, and a PR with none does not match', async () => {
  const tracker = createJiraTracker({ settings: { site: SITE }, token: undefined, fetch: () => assert.fail('no request') });
  assert.equal(tracker.canAsk, false);
  const kept = await classifyWithTracker(pr('PAY-482: Crash'), SIGNALS, tracker, { saved: SAVED_BUG });
  assert.deepEqual(kept, { classification: { fix: true, fix_signal: 'jira:PAY-482' }, problem: null, ticket: SAVED_BUG, unanswered: null });
  const none = await classifyWithTracker(pr('PAY-483: x'), SIGNALS, tracker, { saved: SAVED_BUG });
  assert.deepEqual(none, { classification: { fix: false, fix_signal: null }, problem: null, ticket: null, unanswered: { signal: 'tracker:jira', key: 'PAY-483', reason: 'JIRA_API_TOKEN is not set.' } });
});

test('when a signal before tracker:jira matches, Jira is not asked and the saved record stays', async () => {
  const { tracker } = jira();
  const result = await classifyWithTracker(pr('PAY-482: Crash', { labels: ['bug'] }), SIGNALS, tracker, { saved: SAVED_BUG });
  assert.deepEqual(result, { classification: { fix: true, fix_signal: 'label:bug' }, problem: null, ticket: SAVED_BUG, unanswered: null });
  assert.equal(tracker.counts().requests, 0);
});

test('a Jira 5xx does not match and gives a problem for that PR, as a GitHub 5xx does in SZZ', async () => {
  const result = await classifyWithTracker(pr('PAY-503: Something'), SIGNALS, jira().tracker);
  assert.deepEqual(result.classification, { fix: false, fix_signal: null });
  assert.equal(result.problem, 'the tracker:jira signal could not check PAY-503, so it does not match. Jira answered 503 (Service Unavailable) for /rest/api/2/issue/PAY-503. Jira had a problem: try again later.');
  assert.deepEqual(result.unanswered, { signal: 'tracker:jira', key: 'PAY-503', reason: 'Jira answered 503 (Service Unavailable) for /rest/api/2/issue/PAY-503. Jira had a problem: try again later.' });
});

test('a refused Jira token stops the run, and the message holds no token', async () => {
  await assert.rejects(classifyWithTracker(pr('PAY-401: Something'), SIGNALS, jira().tracker), (error) => {
    assert.ok(error instanceof JiraReplyError && error.stopsRun);
    assert.match(error.message, /^Jira answered 401 .* Jira refused JIRA_API_TOKEN/);
    assert.doesNotMatch(error.message, /secret-jira-token/);
    return true;
  });
});

test('a 200 reply with no issue type or created date stops the run, as a wrong site or a login page gives it for every key', async () => {
  const fetch = async () => new Response('<html>Log in</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  const tracker = createJiraTracker({ settings: { site: SITE }, token: 't', fetch });
  await assert.rejects(classifyWithTracker(pr('PAY-1: x'), SIGNALS, tracker), (error) => error instanceof ToolError && !(error instanceof JiraReplyError) &&
    error.message === 'Jira sent a reply with no issue type or created date for /rest/api/2/issue/PAY-1. Check settings.jira.site in evidence.yml.');
});

test('a Jira site that cannot be reached stops the run with a ToolError', async () => {
  const tracker = createJiraTracker({ settings: { site: SITE }, token: 't', fetch: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  await assert.rejects(classifyWithTracker(pr('PAY-1: x'), SIGNALS, tracker), (error) => error instanceof ToolError && /could not reach Jira at https:\/\/acme\.atlassian\.net/.test(error.message));
});

test('each key is asked for once per tracker, and a signal before tracker:jira that matches asks nothing', async () => {
  const { tracker, fetch } = jira();
  await classifyWithTracker(pr('PAY-482: one'), SIGNALS, tracker);
  await classifyWithTracker({ ...pr('PAY-482: two'), number: 10 }, SIGNALS, tracker);
  const labelled = await classifyWithTracker(pr('PAY-483: three', { labels: ['bug'] }), SIGNALS, tracker);
  assert.deepEqual(labelled.classification, { fix: true, fix_signal: 'label:bug' });
  assert.deepEqual(fetch.calls.map((call) => call.key), ['/rest/api/2/issue/PAY-482?fields=issuetype,created']);
});

test('with no tracker, as with no token, tracker:jira matches nothing and the other signals still work', async () => {
  assert.deepEqual((await classifyWithTracker(pr('PAY-482: Crash'), SIGNALS, null)).classification, { fix: false, fix_signal: null });
  assert.deepEqual((await classifyWithTracker(pr('PAY-482: Crash', { labels: ['bug'] }), SIGNALS, null)).classification, { fix: true, fix_signal: 'label:bug' });
});

test('the token goes in a header: Bearer alone, or Basic with JIRA_EMAIL for Jira Cloud', async () => {
  const bearer = jira();
  await bearer.tracker.ticket('PAY-482');
  assert.equal(bearer.fetch.calls[0].headers.authorization, 'Bearer secret-jira-token');
  const basic = jira({}, { email: 'dev@acme.test' });
  await basic.tracker.ticket('PAY-482');
  assert.equal(basic.fetch.calls[0].headers.authorization, `Basic ${Buffer.from('dev@acme.test:secret-jira-token').toString('base64')}`);
});

test('the issue created date comes back in UTC, from Jira\'s +0000 or -0500 form', async () => {
  const { tracker } = jira({ issue_types: ['Defect', 'Bug'] });
  assert.equal((await tracker.ticket('PAY-482')).createdAt, '2026-01-05T09:30:00.000Z');
  assert.equal((await tracker.ticket('PAY-484')).createdAt, '2026-01-07T16:00:00.000Z');
});

test('with the "where found" setting, a QA-found bug is a fix but not an escaped defect', async () => {
  const settings = { found_field: 'customfield_10042', escaped_values: ['Production'] };
  const production = await classify('PAY-482: Crash in checkout', settings);
  const qa = await classify('PAY-485: Crash on the QA site', settings);
  const unknown = await classify('PAY-486: Crash somewhere', settings);
  assert.deepEqual(production, { fix: true, fix_signal: 'jira:PAY-482', escaped: true });
  assert.deepEqual(qa, { fix: true, fix_signal: 'jira:PAY-485', escaped: false });
  // No value in the field: Exhibit cannot tell, so it counts the bug as escaped, as before.
  assert.deepEqual(unknown, { fix: true, fix_signal: 'jira:PAY-486' });

  const link = { links: [{ pr: 1, confidence: 1, lines: [] }] };
  const lines = [[11, production], [12, qa], [13, unknown]].map(([number, classification]) => ({ number, merged_at: `2026-02-${number}T00:00:00Z`, classification, szz: link }));
  assert.deepEqual(escapedDefects(lines).map((line) => line.number), [13, 11]);
  // The report lists the QA-found bug in its own part, not as an escaped defect.
  const { markdown } = buildReport([{ ...lines[1], title: 'PR 12' }], { repo: 'acme/widgets', szzRan: true, fixSignals: SIGNALS });
  assert.doesNotMatch(markdown, /^## Escaped defects/m);
  assert.match(markdown, /^## Fix PRs whose bug was found before release \(1\)\n\n.*\n\n- PR 12 \(PR 12\): jira:PAY-485$/m);
});

test('ticketKey finds the key at the start of the title, else at the start of the branch', () => {
  const key = (title, branch = 'topic') => ticketKey({ title, branch });
  assert.equal(key('PAY-482: Crash'), 'PAY-482');
  assert.equal(key('[pay-482] Crash'), 'PAY-482');
  assert.equal(key('#79, PAY-482: Crash'), 'PAY-482');
  assert.equal(key('Crash in PAY-482'), null);
  assert.equal(key('#79: Crash'), null);
  assert.equal(key('192: Crash'), null);
  assert.equal(key('192: PAY-482: Crash'), 'PAY-482');
  assert.equal(key('Crash', 'PAY-482-crash'), 'PAY-482');
  assert.equal(key('Crash', 'PAY-482/crash'), 'PAY-482');
  assert.equal(key('Crash', 'PAY-482'), 'PAY-482');
  assert.equal(key('Crash', 'PAY-4821x'), null);
  assert.equal(key('Crash', 'fix/PAY-482'), null);
  assert.equal(key('PAY-1: Crash', 'PAY-2-crash'), 'PAY-1');
  assert.equal(key('ZOOKEEPER-5076. Upgrade JDK'), 'ZOOKEEPER-5076');
  assert.equal(key('PAY-482.Crash'), null);
});

test('revert and tracker:jira in one list: the first signal that matches wins, and a revert first asks Jira nothing', async () => {
  // A revert PR whose branch names a Jira key. GitHub's Revert button writes the title.
  const revertPr = (branch) => ({ number: 9, title: 'Revert "Add a coupon field"', body: 'Reverts acme/shop#8', labels: [], branch, repo: 'acme/shop' });

  const first = jira();
  const revertFirst = await classifyWithTracker(revertPr('PAY-482-revert'), ['revert', 'tracker:jira'], first.tracker);
  assert.deepEqual(revertFirst.classification, { fix: true, fix_signal: 'revert' });
  assert.equal(first.fetch.calls.length, 0);

  const bug = jira();
  const jiraFirst = await classifyWithTracker(revertPr('PAY-482-revert'), ['tracker:jira', 'revert'], bug.tracker);
  assert.deepEqual(jiraFirst.classification, { fix: true, fix_signal: 'jira:PAY-482' });
  assert.equal(bug.fetch.calls.length, 1);

  // PAY-483 is a Story, so tracker:jira does not match, and revert after it does.
  const story = jira();
  const storyFirst = await classifyWithTracker(revertPr('PAY-483-revert'), ['tracker:jira', 'revert'], story.tracker);
  assert.deepEqual(storyFirst.classification, { fix: true, fix_signal: 'revert' });
  assert.equal(story.fetch.calls.length, 1);
});

test('a PR that a not_pr: signal names is no fix, and Jira is not asked, but a saved record stays', async () => {
  const { tracker } = jira();
  const signals = ['label:bug', 'tracker:jira', 'not_pr:9'];
  const fresh = await classifyWithTracker(pr('PAY-482: Crash'), signals, tracker);
  assert.deepEqual(fresh, { classification: { fix: false, fix_signal: null }, problem: null, ticket: null, unanswered: null });
  const kept = await classifyWithTracker(pr('PAY-482: Crash'), signals, tracker, { saved: SAVED_BUG });
  assert.deepEqual(kept, { classification: { fix: false, fix_signal: null }, problem: null, ticket: SAVED_BUG, unanswered: null });
  assert.equal(tracker.counts().requests, 0);
  // Another PR still asks Jira.
  const other = await classifyWithTracker({ ...pr('PAY-482: Crash'), number: 10 }, signals, tracker);
  assert.deepEqual(other.classification, { fix: true, fix_signal: 'jira:PAY-482' });
});

// The request holds the Jira token. A redirect could send it to another host, so Exhibit asks
// fetch not to follow one, and stops the run when Jira answers with one.
test('the Jira request follows no redirect, and a redirect reply stops the run', async () => {
  const asked = [];
  const redirecting = async (url, options) => {
    asked.push(options);
    return new Response('', { status: 302, headers: { location: 'https://other.example/rest/api/2/issue/PAY-482' } });
  };
  const tracker = createJiraTracker({ settings: { site: SITE }, token: 'secret-jira-token', email: undefined, fetch: redirecting });
  await assert.rejects(tracker.ticket('PAY-482'), (error) => {
    assert.ok(error instanceof ToolError);
    assert.match(error.message, /answered 302, a redirect, for \/rest\/api\/2\/issue\/PAY-482\. Exhibit does not follow it/);
    assert.doesNotMatch(error.message, /secret-jira-token/);
    return true;
  });
  assert.equal(asked[0].redirect, 'manual');

  // A normal reply is read as before, with the same option.
  const { tracker: normal } = jira();
  assert.equal((await normal.ticket('PAY-482')).bug, true);
});
