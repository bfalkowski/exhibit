import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DraftError } from '../src/claude.js';
import { categoryCounts, createReviewSession, whatWentWrong } from '../src/label-review.js';
import { checkLabelLine } from '../src/labels.js';
import { ToolError } from '../src/tool-error.js';
import { SHOP_HISTORY } from './fixtures/report/shop-history.js';

const NOW = new Date('2026-11-21T10:00:00Z');
const now = () => NOW;
// The shop fixture's PRs 1 to 12, with its escaped defects D-012, D-007 and D-006.
const shopText = () => readFileSync(SHOP_HISTORY, 'utf8').trimEnd().split('\n').filter((line) => JSON.parse(line).number <= 12).map((line) => line + '\n').join('');

function folderWithHistory(t, text = shopText()) {
  const cwd = mkdtempSync(join(tmpdir(), 'exhibit-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.exhibit'));
  writeFileSync(join(cwd, '.exhibit', 'history.jsonl'), text);
  return cwd;
}

const labelsPath = (cwd) => join(cwd, '.exhibit', 'labels.jsonl');
const readLabels = (cwd) => readFileSync(labelsPath(cwd), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
const ANSWER = { code: 'Count ignored quantity', category: 'Arithmetic', would_have_caught: 'A test with two of one item', rejected_prs: [], known_at_review: false };

// A drafter that gives each reply in turn: a draft, or an error to throw.
function drafter(replies) {
  const seen = [];
  return {
    seen,
    draft: async (input) => {
      seen.push(input);
      const reply = replies[seen.length - 1];
      if (reply instanceof Error) throw reply;
      return reply;
    }
  };
}

test('the page lists each open defect, newest fix first, with its evidence and empty fields when there is no drafter', async (t) => {
  const session = await createReviewSession({ cwd: folderWithHistory(t), now });
  await session.ready();
  const { items, categories } = session.state();
  assert.deepEqual(items.map((item) => item.id), ['D-012', 'D-007', 'D-006']);
  assert.deepEqual(categories, []);
  const first = items[0];
  assert.equal(first.state, 'open');
  assert.equal(first.ready, true);
  assert.equal(first.draft, null);
  assert.equal(first.fix.title, 'Fix item count and the stock check');
  assert.equal(first.fix.url, 'https://github.com/fixture/shop/pull/12');
  assert.deepEqual(first.links.map((link) => [link.pr, link.confidence]), [[1, 0.5], [11, 0.5]]);
  // Each link has its PR's title, a link to it, and the blamed lines for the small diff.
  assert.match(first.links[0].url, /\/pull\/1$/);
  assert.equal(typeof first.links[0].title, 'string');
  assert.equal(first.links[0].lines.length, 1);
  assert.deepEqual(Object.keys(first.links[0].lines[0]).sort(), ['author', 'commit', 'date', 'line', 'path', 'summary', 'text']);
  assert.deepEqual(first.review, { known_at_review: null });
  // Nothing is written until the person acts.
  assert.equal(existsSync(labelsPath(session.cwd)), false);
});

test('a save writes the same labels line as the terminal flow, at once', async (t) => {
  const cwd = folderWithHistory(t);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await session.answer('D-012', { action: 'save', ...ANSWER, rejected_prs: [11] });
  const lines = readLabels(cwd);
  assert.deepEqual(lines, [{
    id: 'D-012', fix_pr: 12, introducing_prs: [1], rejected_prs: [11], code: 'Count ignored quantity', category: 'Arithmetic',
    would_have_caught: 'A test with two of one item', labeled_by: 'person', szz_link_rejected: true, known_at_review: false, labeled_at: NOW.toISOString()
  }]);
  assert.deepEqual(checkLabelLine(lines[0]), []);
  const { items, categories } = session.state();
  assert.equal(items[0].state, 'saved');
  assert.deepEqual(categories, ['Arithmetic']);
});

test('Back and a new answer replace the line the page wrote, so each defect has one line', async (t) => {
  const cwd = folderWithHistory(t);
  writeFileSync(labelsPath(cwd), '');
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await session.answer('D-012', { action: 'save', ...ANSWER });
  await session.answer('D-007', { action: 'save', ...ANSWER, code: 'Tax rounded early' });
  await session.answer('D-012', { action: 'save', ...ANSWER, code: 'Stock check off by one' });
  assert.deepEqual(readLabels(cwd).map((line) => [line.id, line.code]), [['D-012', 'Stock check off by one'], ['D-007', 'Tax rounded early']]);
  // Skip after a save takes the line out again: the file says what the page says.
  await session.answer('D-012', { action: 'skip' });
  assert.deepEqual(readLabels(cwd).map((line) => line.id), ['D-007']);
  assert.equal(session.state().items[0].state, 'skipped');
});

test('skip and later write nothing, and the defect stays open for the next run', async (t) => {
  const cwd = folderWithHistory(t);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await session.answer('D-012', { action: 'skip' });
  await session.answer('D-007', { action: 'later' });
  assert.equal(existsSync(labelsPath(cwd)), false);
  assert.deepEqual(session.state().items.map((item) => item.state), ['skipped', 'later', 'open']);
  // Two defects were answered, so two were shown. Open counts every defect with no line.
  assert.deepEqual(session.summary().run, { shown: 2, labeled: 0, skipped: 2, open: 3, relinked: 0, new_links: 0 });
});

test('shown counts the defects the page showed, as the terminal flow counts them', async (t) => {
  const cwd = folderWithHistory(t);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  assert.equal(session.summary().run.shown, 0);
  session.seen('D-012');
  session.seen('D-012');
  assert.equal(session.summary().run.shown, 1);
  // An answer counts its defect as shown, even when the page did not say it showed it.
  await session.answer('D-007', { action: 'later' });
  assert.deepEqual(session.summary().run, { shown: 2, labeled: 0, skipped: 1, open: 3, relinked: 0, new_links: 0 });
  assert.throws(() => session.seen('D-999'), /no defect D-999/);
});

test('lines written before the page are kept, their defects are not shown, and their categories are in the pick list', async (t) => {
  const cwd = folderWithHistory(t);
  const old = { id: 'D-006', fix_pr: 6, introducing_prs: [1], rejected_prs: [], code: 'Subtotal ignored quantity', category: 'Arithmetic', would_have_caught: 'A quantity test', labeled_by: 'person', szz_link_rejected: false, known_at_review: null, labeled_at: '2026-11-01T00:00:00.000Z' };
  // No line break at the end: the page must not join its line to this one.
  writeFileSync(labelsPath(cwd), JSON.stringify(old));
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  assert.deepEqual(session.state().items.map((item) => item.id), ['D-012', 'D-007']);
  assert.deepEqual(session.state().categories, ['Arithmetic']);
  await session.answer('D-007', { action: 'save', ...ANSWER, category: 'Rounding' });
  await session.answer('D-007', { action: 'save', ...ANSWER, category: 'Arithmetic' });
  assert.deepEqual(readLabels(cwd).map((line) => [line.id, line.category]), [['D-006', 'Arithmetic'], ['D-007', 'Arithmetic']]);
  assert.equal(readFileSync(labelsPath(cwd), 'utf8').split('\n')[0], JSON.stringify(old));
});

test('an answer that does not fit the schema writes nothing and says why', async (t) => {
  const cwd = folderWithHistory(t);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await assert.rejects(session.answer('D-012', { action: 'save', ...ANSWER, would_have_caught: '' }), (error) => error instanceof ToolError && /would_have_caught/.test(error.message));
  await assert.rejects(session.answer('D-012', { action: 'save', ...ANSWER, rejected_prs: [99] }), /PR 99 is not a link of D-012/);
  await assert.rejects(session.answer('D-999', { action: 'skip' }), /no defect D-999/);
  await assert.rejects(session.answer('D-012', { action: 'maybe' }), /unknown action/);
  assert.equal(existsSync(labelsPath(cwd)), false);
});

test('a line break typed in the evidence becomes a space, and the answers are trimmed', async (t) => {
  const cwd = folderWithHistory(t);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await session.answer('D-012', { action: 'save', ...ANSWER, code: '  Count ignored quantity ', would_have_caught: 'A test with\n two of one item\n' });
  assert.equal(readLabels(cwd)[0].code, 'Count ignored quantity');
  assert.equal(readLabels(cwd)[0].would_have_caught, 'A test with two of one item');
});

test('a line the page wrote that someone changed by hand is not overwritten', async (t) => {
  const cwd = folderWithHistory(t);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await session.answer('D-012', { action: 'save', ...ANSWER });
  writeFileSync(labelsPath(cwd), readFileSync(labelsPath(cwd), 'utf8').replace('Count ignored quantity', 'Changed by hand'));
  await assert.rejects(session.answer('D-012', { action: 'save', ...ANSWER, code: 'New' }), /changed outside this page/);
  assert.equal(readLabels(cwd)[0].code, 'Changed by hand');
});

test('drafts: an unchanged draft is confirmed, a changed one is edited, a thrown-away one is the person\'s, and the agreement counts them', async (t) => {
  const cwd = folderWithHistory(t);
  const make = (code) => ({ code, category: 'Arithmetic', model: 'claude-test' });
  const { draft, seen } = drafter([make('A'), make('B'), make('C')]);
  const session = await createReviewSession({ cwd, draft, now });
  await session.ready();
  assert.deepEqual(session.state().items.map((item) => item.draft?.code), ['A', 'B', 'C']);
  // Each draft sees the categories in the file, as the terminal flow sends them.
  assert.deepEqual(seen[0].categories, []);
  // The page shows each draft before the person answers it, so none is drafted again.
  for (const id of ['D-012', 'D-007', 'D-006']) session.seen(id);
  await session.answer('D-012', { action: 'save', ...ANSWER, code: 'A', category: 'Arithmetic' });
  await session.answer('D-007', { action: 'save', ...ANSWER, code: 'B, edited', category: 'Arithmetic' });
  await session.answer('D-006', { action: 'save', ...ANSWER, code: 'C', category: 'Arithmetic', draft: 'replaced' });
  assert.deepEqual(readLabels(cwd).map((line) => line.labeled_by), ['claude_draft_confirmed', 'claude_draft_edited', 'person']);
  assert.deepEqual(readLabels(cwd).map((line) => line.claude_draft.code), ['A', 'B', 'C']);
  const { drafts } = session.summary();
  assert.equal(drafts.run.shown, 3);
  assert.equal(drafts.run.kept, 1);
  assert.equal(drafts.file.shown, 3);
});

test('a category saved on the page reaches the next draft, and a draft the page showed is kept', async (t) => {
  const cwd = folderWithHistory(t);
  // Each draft names the categories it got, so the test sees which draft the page shows.
  const seen = [];
  let gate = Promise.resolve();
  const draft = async (input) => {
    seen.push({ id: input.id, categories: input.categories });
    await gate;
    return { code: `${input.id} with ${input.categories.length}`, category: input.categories[0] ?? 'First guess', model: 'claude-test' };
  };
  const session = await createReviewSession({ cwd, draft, now });
  session.seen('D-012');
  await session.ready();
  // At the start Exhibit drafts the defect on screen and the next two, with the file's categories.
  assert.deepEqual(seen, [{ id: 'D-012', categories: [] }, { id: 'D-007', categories: [] }, { id: 'D-006', categories: [] }]);
  let release;
  gate = new Promise((resolve) => { release = resolve; });
  await session.answer('D-012', { action: 'save', ...ANSWER, code: 'D-012 with 0', category: 'Off by one' });
  // The page shows D-007 next, so it must not show the old draft while Claude drafts it again.
  assert.deepEqual(session.state().items.map((item) => item.ready), [true, false, false]);
  release();
  await session.ready();
  assert.deepEqual(seen.slice(3), [{ id: 'D-007', categories: ['Off by one'] }, { id: 'D-006', categories: ['Off by one'] }]);
  assert.equal(session.state().items[1].draft.category, 'Off by one');
  // The page shows D-007's new draft. A later category does not change a draft the page showed.
  session.seen('D-007');
  await session.answer('D-007', { action: 'save', ...ANSWER, code: 'Mine', category: 'Cache key', draft: 'replaced' });
  await session.ready();
  assert.deepEqual(seen.slice(5), [{ id: 'D-006', categories: ['Off by one', 'Cache key'] }]);
  session.seen('D-006');
  await session.answer('D-012', { action: 'save', ...ANSWER, code: 'D-012 with 0', category: 'Race' });
  await session.ready();
  assert.equal(seen.length, 6);
  await session.answer('D-006', { action: 'save', ...ANSWER, code: 'D-006 with 2', category: 'Off by one' });
  assert.deepEqual(readLabels(cwd).map((line) => [line.id, line.labeled_by, line.claude_draft.code]),
    [['D-012', 'claude_draft_edited', 'D-012 with 0'], ['D-007', 'person', 'D-007 with 1'], ['D-006', 'claude_draft_confirmed', 'D-006 with 2']]);
});

test('the page drafts only the defect on screen and the next two, and a draft that ends after a new category is asked again', async (t) => {
  const lines = shopText().trimEnd().split('\n').map((line) => JSON.parse(line));
  // Five defects: the shop's three and two copies with new fix PRs.
  const extra = [lines.find((line) => line.number === 12), lines.find((line) => line.number === 7)].map((line, i) => ({ ...line, number: 20 + i, url: line.url.replace(/\d+$/, String(20 + i)) }));
  const many = folderWithHistory(t, [...lines, ...extra].map((line) => JSON.stringify(line) + '\n').join(''));
  let release;
  let gate = Promise.resolve();
  const seen = [];
  const draft = async (input) => {
    seen.push({ id: input.id, categories: input.categories });
    await gate;
    return { code: 'A', category: 'Arithmetic', model: 'claude-test' };
  };
  const session = await createReviewSession({ cwd: many, draft, now });
  const ids = session.state().items.map((item) => item.id);
  assert.equal(ids.length, 5);
  await session.ready();
  assert.deepEqual(seen.map((ask) => ask.id), ids.slice(0, 3));
  // Claude is slow on the fourth defect, and the person saves a new category while it drafts.
  gate = new Promise((resolve) => { release = resolve; });
  session.seen(ids[1]);
  assert.deepEqual(seen.map((ask) => ask.id), ids.slice(0, 4));
  await session.answer(ids[0], { action: 'save', ...ANSWER, category: 'New one' });
  release();
  await session.ready();
  // The fourth draft was asked again with the new category. The third was untouched, so it was asked again too.
  assert.deepEqual(seen.slice(4).map((ask) => [ask.id, ask.categories]), [[ids[2], ['New one']], [ids[3], ['New one']]]);
  assert.equal(session.state().items[4].ready, false);
});

test('a draft that comes while the page waits on its defect counts as shown, so a later category keeps it', async (t) => {
  const cwd = folderWithHistory(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  const draft = async (input) => {
    seen.push(input.id);
    if (input.id === 'D-007') await gate;
    return { code: 'A', category: 'Arithmetic', model: 'claude-test' };
  };
  const session = await createReviewSession({ cwd, draft, now });
  session.seen('D-012');
  // The person moves to D-007 before its draft is ready, and the page waits for it.
  session.seen('D-007');
  release();
  await session.ready();
  await session.answer('D-012', { action: 'save', ...ANSWER, category: 'New one' });
  await session.ready();
  // D-006 was never on screen, so it is drafted again. D-007's draft was on screen, so it stays.
  assert.deepEqual(seen, ['D-012', 'D-007', 'D-006', 'D-006']);
});

test('a save of a draft that Claude made again is refused, so claude_draft is the draft the page showed', async (t) => {
  const cwd = folderWithHistory(t);
  const draft = async (input) => ({ code: `with ${input.categories.length}`, category: 'Arithmetic', model: 'claude-test' });
  const session = await createReviewSession({ cwd, draft, now });
  session.seen('D-012');
  await session.ready();
  // The page holds D-007's first draft, but its seen has not come yet when D-012 is saved.
  const old = session.state().items[1].draft;
  await session.answer('D-012', { action: 'save', ...ANSWER, category: 'New one' });
  await session.ready();
  await assert.rejects(session.answer('D-007', { action: 'save', ...ANSWER, code: 'with 0', shown_draft: old }), /drafted D-007 again/);
  const now007 = session.state().items[1].draft;
  await session.answer('D-007', { action: 'save', ...ANSWER, code: 'with 1', shown_draft: now007 });
  assert.deepEqual(readLabels(cwd).map((line) => [line.id, line.claude_draft.code, line.labeled_by]), [['D-012', 'with 0', 'claude_draft_edited'], ['D-007', 'with 1', 'claude_draft_confirmed']]);
});

test('a bug while preparing a defect rejects failed and ready, so exhibit label stops', async (t) => {
  const cwd = folderWithHistory(t);
  const draft = async () => {
    throw new TypeError('a bug in the drafter');
  };
  const session = await createReviewSession({ cwd, draft, now });
  await assert.rejects(session.failed, /a bug in the drafter/);
  await assert.rejects(session.ready(), /a bug in the drafter/);
});

test('a draft that fails leaves that defect to label by hand, and a stopping failure stops the later drafts', async (t) => {
  const cwd = folderWithHistory(t);
  const { draft, seen } = drafter([new DraftError('the Anthropic API answered 401: no', { stopsDrafting: 'Check ANTHROPIC_API_KEY.' })]);
  const session = await createReviewSession({ cwd, draft, now });
  await session.ready();
  const items = session.state().items;
  assert.equal(seen.length, 1);
  assert.equal(items[0].draft, null);
  assert.equal(items[0].draftError, 'the Anthropic API answered 401: no');
  assert.equal(items[0].draftStopped, 'Check ANTHROPIC_API_KEY.');
  assert.deepEqual(items.slice(1).map((item) => [item.ready, item.draft, item.draftError]), [[true, null, null], [true, null, null]]);
});

test('a save waits for the defect\'s draft, so the line keeps the draft the page showed', async (t) => {
  const cwd = folderWithHistory(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const draft = async () => {
    await gate;
    return { code: 'A', category: 'Arithmetic', model: 'claude-test' };
  };
  const session = await createReviewSession({ cwd, draft, now });
  assert.equal(session.state().items[0].ready, false);
  await assert.rejects(session.answer('D-012', { action: 'save', ...ANSWER }), /still being prepared/);
  release();
  await session.ready();
  await session.answer('D-012', { action: 'save', ...ANSWER, code: 'A' });
  assert.equal(readLabels(cwd)[0].labeled_by, 'claude_draft_confirmed');
});

test('the review proposal comes from a follow-up sentence in the fix PR, and an empty known_at_review keeps it', async (t) => {
  const lines = shopText().trimEnd().split('\n').map((line) => JSON.parse(line));
  const fix = lines.find((line) => line.number === 12);
  fix.body = 'Follow-ups from the review of PR 11.';
  const cwd = folderWithHistory(t, lines.map((line) => JSON.stringify(line) + '\n').join(''));
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  assert.equal(session.state().items[0].review.known_at_review, true);
  const rest = { ...ANSWER };
  delete rest.known_at_review;
  await session.answer('D-012', { action: 'save', ...rest });
  assert.equal(readLabels(cwd)[0].known_at_review, true);
});

test('categoryCounts says which categories have two counted defects from two PRs, as policy suggest counts them (spec 9.13)', () => {
  const line = (id, category, prs) => ({ id, fix_pr: Number(id.slice(2)), category, introducing_prs: prs });
  const counts = categoryCounts([
    line('D-001', 'Race', [10]),
    line('D-002', 'Race', [11]),
    line('D-003', 'Race', []),
    line('D-004', 'Cache key', [20]),
    line('D-005', 'Cache key', [20]),
    line('D-006', 'Docs', [30]),
    // A second line for D-001 does not count again: the first line wins, as in the report.
    line('D-001', 'Docs', [40])
  ]);
  assert.deepEqual(counts, [
    { category: 'Race', defects: ['D-001', 'D-002', 'D-003'], counted: ['D-001', 'D-002'], prs: [10, 11], rule: 'ready' },
    { category: 'Cache key', defects: ['D-004', 'D-005'], counted: ['D-004', 'D-005'], prs: [20], rule: 'waiting for a second PR' },
    { category: 'Docs', defects: ['D-006'], counted: ['D-006'], prs: [30], rule: 'waiting for a second defect' }
  ]);
});

test('whatWentWrong gives one plain line from the fix PR body', () => {
  assert.equal(whatWentWrong({ title: 'T', body: '## Why\n\nThe **merge** hold ignored a note. It was bad.\n\n## What changed\n\n- x' }), 'The merge hold ignored a note.');
  assert.equal(whatWentWrong({ title: 'Fix the count', body: '' }), 'Fix the count');
  assert.equal(whatWentWrong({ title: 'Fix the count', body: null }), 'Fix the count');
  assert.equal(whatWentWrong({ title: 'T', body: 'First paragraph with [a link](http://x) and `code`.\n\nSecond.' }), 'First paragraph with a link and code.');
  assert.equal(whatWentWrong({ title: 'T', body: 'x'.repeat(400) }).length, 300);
});

// The line about the bug for a fix PR with this body.
const what = (body) => whatWentWrong({ title: 'The title', body });

test('whatWentWrong reads the text under a heading that has no blank line after it', () => {
  assert.equal(what('## Why\nThe Board read failed.\n\n## How\nWe added backoff.'), 'The Board read failed.');
  assert.equal(what('Ticket 148.\n\n## Why\nThe Board read failed.'), 'The Board read failed.');
  // The sentence under the heading, not the next paragraph.
  assert.equal(what('## Why\nX.\n\nY.'), 'X.');
  // With no Why heading, a heading line is left out and the text under it is kept.
  assert.equal(what('## Summary\nThe count was off.'), 'The count was off.');
  // An empty Why part does not take a sentence from the next part.
  assert.equal(what('Ticket 148.\n\n## Why\n\n## How\nWe added backoff.'), 'Ticket 148.');
  // A list under the heading is read without its marks.
  assert.equal(what('## Why\n- The cache key was wrong.\n- More.'), 'The cache key was wrong.');
  // A heading needs a space after its # marks, so an issue number at the start of a line is text.
  assert.equal(what('#148 broke the board read. It failed.'), '#148 broke the board read.');
  assert.equal(what('## Why\n#148 broke the board read.'), '#148 broke the board read.');
  assert.equal(what('#Why\nNot a heading.'), '#Why Not a heading.');
  assert.equal(what('##\nThe text.'), 'The text.');
});

test('whatWentWrong skips fenced code blocks', () => {
  // A Why part that starts with a code block: the sentence after it, not the language name.
  assert.equal(what('## Why\n\n```sh\nnpm test\n```\n\nThe test failed on main.'), 'The test failed on main.');
  assert.equal(what('## Why\n```sh\nnpm test\n```\nThe test failed on main.'), 'The test failed on main.');
  // A "# comment" line inside a block is code, not a heading, so the Why part goes on after it.
  assert.equal(what('## Why\n```sh\n# run the test\nnpm test\n```\nThe test failed.\n\n## How\nWe fixed it.'), 'The test failed.');
  // Tildes fence a block too, and only a fence of the same mark that is as long ends it.
  assert.equal(what('## Why\n~~~\n# x\n```\n~~~\nThe tilde block ended.'), 'The tilde block ended.');
  assert.equal(what('## Why\n````md\n```\n# x\n```\n````\nThe long fence ended.'), 'The long fence ended.');
  // A fence in a list item still counts.
  assert.equal(what('## Why\n- ```\n  # x\n  ```\n- The list text.'), 'The list text.');
  // A line of code with a list mark before its backticks does not end the block.
  assert.equal(what('## Why\n```\n- ```\n# x\n```\nAfter the block.'), 'After the block.');
  // A block in a quote ends at a quoted fence.
  assert.equal(what('## Why\n> ```\n> # x\n> ```\n> The quote text.'), 'The quote text.');
  // A block with no closing fence runs to the end of the body.
  assert.equal(what('Ticket 148.\n\n## Why\n```\n# x\nnot the line'), 'Ticket 148.');
  // A body of only code gives the title.
  assert.equal(what('```\ncode\n```'), 'The title');
  // Two backticks are not a fence.
  assert.equal(what('``x`` broke the read.'), 'x broke the read.');
  // Three backticks with a backtick later on the line are inline code, not a fence.
  assert.equal(what('```x``` broke the read.\n\nMore.'), 'x broke the read.');
});

// A labels line for the shop fixture, with `introducing` kept and `rejected` rejected.
const shopLabel = (fixPr, introducing, rejected = []) => ({ id: `D-${String(fixPr).padStart(3, '0')}`, fix_pr: fixPr, introducing_prs: introducing, rejected_prs: rejected, code: `Code ${fixPr}`, category: 'arithmetic', would_have_caught: 'A test', labeled_by: 'person', szz_link_rejected: rejected.length > 0, known_at_review: null, labeled_at: '2026-11-01T10:00:00.000Z' });
const writeLabels = (cwd, lines) => writeFileSync(labelsPath(cwd), lines.map((line) => JSON.stringify(line) + '\n').join(''));

test('after the open defects, the page shows each labeled defect with a new link, with only its new links and its label', async (t) => {
  const cwd = folderWithHistory(t);
  // D-012 was labeled when SZZ linked it only to PR 1. SZZ now links it to PR 11 too. D-006 has no line.
  writeLabels(cwd, [shopLabel(12, [1]), shopLabel(7, [2, 3])]);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  const { items } = session.state();
  assert.deepEqual(items.map((item) => [item.id, item.kind]), [['D-006', 'open'], ['D-012', 'relink']]);
  const relink = items[1];
  assert.equal(relink.ready, true);
  assert.equal(relink.state, 'open');
  assert.deepEqual(relink.links.map((link) => link.pr), [11]);
  assert.deepEqual(relink.label, shopLabel(12, [1]));
  assert.equal(items[0].label, null);
  assert.deepEqual(session.summary().run, { shown: 0, labeled: 0, skipped: 0, open: 1, relinked: 0, new_links: 1 });
});

test('a save of the new links puts them into the same first line with withNewLinks, and counts it in relinked', async (t) => {
  const cwd = folderWithHistory(t);
  writeLabels(cwd, [shopLabel(12, [1]), shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  session.seen('D-012');
  await session.answer('D-012', { action: 'save', rejected_prs: [11] });
  const lines = readLabels(cwd);
  // The same line in the same place: the new link is rejected, and the other fields stay.
  assert.deepEqual(lines, [{ ...shopLabel(12, [1]), rejected_prs: [11], szz_link_rejected: true }, shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  assert.deepEqual(checkLabelLine(lines[0]), []);
  assert.deepEqual(session.summary().run, { shown: 1, labeled: 0, skipped: 0, open: 0, relinked: 1, new_links: 0 });
  assert.equal(session.state().items[0].state, 'saved');
  assert.deepEqual(session.state().items[0].answer, { rejected_prs: [11] });
});

test('Back and a new answer for new links replace them, and a skip puts the line back as it was', async (t) => {
  const cwd = folderWithHistory(t);
  writeLabels(cwd, [shopLabel(12, [1]), shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  const before = readFileSync(labelsPath(cwd), 'utf8');
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await session.answer('D-012', { action: 'save', rejected_prs: [11] });
  await session.answer('D-012', { action: 'save', rejected_prs: [] });
  assert.deepEqual(readLabels(cwd)[0], shopLabel(12, [1, 11]));
  await session.answer('D-012', { action: 'later' });
  assert.equal(readFileSync(labelsPath(cwd), 'utf8'), before);
  // A skipped labeled defect is not in `skipped`: it stays in `new_links`, as in the terminal flow.
  assert.deepEqual(session.summary().run, { shown: 1, labeled: 0, skipped: 0, open: 0, relinked: 0, new_links: 1 });
  await session.answer('D-012', { action: 'skip' });
  assert.equal(readFileSync(labelsPath(cwd), 'utf8'), before);
});

test('the category counts use the answered new links, so a kept new link counts', async (t) => {
  const cwd = folderWithHistory(t);
  // D-007 kept no link yet, so it does not count until its new link PR 2 is kept.
  writeLabels(cwd, [shopLabel(12, [1, 11]), shopLabel(7, [], [3]), shopLabel(6, [1])]);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  assert.deepEqual(session.summary().categories[0].counted, ['D-012', 'D-006']);
  await session.answer('D-007', { action: 'save', rejected_prs: [] });
  assert.deepEqual(session.summary().categories[0].counted, ['D-012', 'D-007', 'D-006']);
});

test('a new links answer cannot reject a PR that is not a new link, and cannot change the rest of the label', async (t) => {
  const cwd = folderWithHistory(t);
  writeLabels(cwd, [shopLabel(12, [1]), shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  const before = readFileSync(labelsPath(cwd), 'utf8');
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await assert.rejects(session.answer('D-012', { action: 'save', rejected_prs: [1] }), (error) => error instanceof ToolError && /PR 1 is not a new link of D-012/.test(error.message));
  await assert.rejects(session.answer('D-012', { action: 'save', rejected_prs: '11' }), (error) => error instanceof ToolError && /rejected_prs must be a list/.test(error.message));
  // Only the new links are answered: a code in the answer does not reach the line.
  await session.answer('D-012', { action: 'save', rejected_prs: [], code: 'A new code', category: 'Other' });
  assert.equal(readLabels(cwd)[0].code, 'Code 12');
  assert.equal(readLabels(cwd)[0].category, 'arithmetic');
  await session.answer('D-012', { action: 'skip' });
  assert.equal(readFileSync(labelsPath(cwd), 'utf8'), before);
  assert.equal(session.state().items[0].state, 'skipped');
});

test('when the first line changed outside the page, the new links are not written and the change stays', async (t) => {
  const cwd = folderWithHistory(t);
  writeLabels(cwd, [shopLabel(12, [1]), shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  writeLabels(cwd, [{ ...shopLabel(12, [1]), code: 'Edited by hand' }, shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  const edited = readFileSync(labelsPath(cwd), 'utf8');
  await assert.rejects(session.answer('D-012', { action: 'save', rejected_prs: [] }), (error) => error instanceof ToolError && /the line for D-012 .* changed/.test(error.message));
  assert.equal(readFileSync(labelsPath(cwd), 'utf8'), edited);
  assert.equal(session.state().items[0].state, 'open');
  assert.deepEqual(session.summary().run.relinked, 0);
});

test('a skip after a save does not put the line back when it changed outside the page, and says so', async (t) => {
  const cwd = folderWithHistory(t);
  writeLabels(cwd, [shopLabel(12, [1]), shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  const session = await createReviewSession({ cwd, now });
  await session.ready();
  await session.answer('D-012', { action: 'save', rejected_prs: [] });
  writeLabels(cwd, [{ ...shopLabel(12, [1, 11]), code: 'Edited by hand' }, shopLabel(7, [2, 3]), shopLabel(6, [1])]);
  const edited = readFileSync(labelsPath(cwd), 'utf8');
  await assert.rejects(session.answer('D-012', { action: 'skip' }), (error) => error instanceof ToolError && /did not put it back as it was/.test(error.message));
  assert.equal(readFileSync(labelsPath(cwd), 'utf8'), edited);
  assert.equal(session.state().items[0].state, 'saved');
});
