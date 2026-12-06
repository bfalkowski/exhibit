// The review page's state for `exhibit label --review` (spec 8.4). The page shows one escaped
// defect at a time, and the person can go back and forth. This module holds what the page knows
// and writes .exhibit/labels.jsonl on each action. It has no HTTP in it: src/review-server.js
// serves it. The lines it writes are built and checked by the same code as the terminal flow's
// lines (src/labels.js), so both flows write the same format.
import { readFile, rename, appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { draftAgreement, draftAgreementText } from './draft-agreement.js';
import { ANSWER_LIMITS, LABELS, checkLabelLine, labelLine, prepareDefect, readLabeling, replaceFirstLine, withNewLinks } from './labels.js';
import { ToolError } from './tool-error.js';

// The most blamed lines that the page shows for one link. history.jsonl has them all.
const LINES_SHOWN = 20;
// The most characters in the plain line about the bug.
const WHAT_LENGTH = 300;
// How many defects after the one on screen the page prepares ahead, so the next draft is ready
// when the person gets there.
const AHEAD = 2;
// A labeled defect with new links needs no draft and no proposal, so it is ready at once.
const NOTHING_TO_PREPARE = { drafted: null, draftError: null, draftStopped: null, review: null };

/**
 * Starts a review of the open escaped defects in `cwd`. It reads the files at once. When one is
 * missing or does not fit its schema, it throws a ToolError, as labelDefects does. Then it prepares
 * defects in the background, one at a time. To prepare a defect is to get Claude's draft, when
 * `draft` is given, and the proposal for known_at_review. It prepares only the defect on screen and
 * the next AHEAD defects. So each draft gets the categories known when it is asked, also the ones
 * saved on the page in this run (spec 8.4, 9.11). A new category can come after a draft that the
 * page has not shown yet. Then it asks Claude again. `draft`, `issues` and `now` are as in
 * labelDefects.
 *
 * After the open defects, the page shows each labeled defect with a new SZZ link (spec 8.4), as
 * `kind: 'relink'`. It shows its label, which the person cannot change, and asks only to keep or
 * reject each new link. Its save puts the answers into the defect's first line with withNewLinks,
 * as the terminal flow does.
 *
 * Returns { cwd, failed, ready, state, answer, seen, summary, idle }:
 * - `failed` rejects on a bug while preparing a defect. It never resolves.
 * - `ready()` resolves when the worker is idle: every defect needed now is prepared.
 * - `state()` is what the page shows: the items, the categories used so far, and the summary.
 * - `answer(id, body)` acts on one defect. `body.action` is `save`, `skip` (not a bug, or skip it)
 *   or `later`. A save also has code, category, would_have_caught, rejected_prs and
 *   known_at_review. It has draft: 'replaced' when the person threw Claude's draft away. It has
 *   shown_draft, the draft that the page showed. A save of a draft that is not the current one is
 *   refused. A save adds a line to the labels file. Or it replaces the line that this page wrote
 *   for that defect before. A skip or a later takes that line out again. For a labeled defect
 *   with new links, a save has only rejected_prs, the new links the person rejected. It puts the
 *   answers into the first line, and a skip or a later puts the first line back as it was. It
 *   throws a ToolError for an answer it cannot write.
 * - `seen(id)` records that the page shows defect `id` now. The summary counts it as shown, and
 *   the worker prepares it and the next defects.
 * - `summary()` is { run, drafts, draftsText, categories } (see below).
 * - `idle()` resolves when every answer given so far is written.
 */
export async function createReviewSession({ cwd, draft, issues, now = () => new Date() }) {
  const { history, labels, categories: fileCategories, open, relink } = await readLabeling(cwd);
  const byNumber = new Map(history.map((line) => [line.number, line]));
  // prepared: the draft and the proposal, or null while they are not ready. askedWith: the
  // categories that the draft got. draftShown: the page showed the draft, so it stays.
  const blank = () => ({ askedWith: [], draftShown: false, state: 'open', line: null, saved: null, reply: null });
  const items = [
    ...open.map((defect) => ({ ...blank(), kind: 'open', defect, view: viewOf(defect, byNumber), prepared: null })),
    ...relink.map((defect) => ({ ...blank(), kind: 'relink', defect, view: viewOf(defect, byNumber), prepared: NOTHING_TO_PREPARE }))
  ];
  const openItems = items.filter((item) => item.kind === 'open');
  const relinkItems = items.filter((item) => item.kind === 'relink');
  const categories = () => [...new Set([...fileCategories, ...openItems.filter((item) => item.saved !== null).map((item) => item.saved.category)])];

  // The ids of the defects the page showed.
  const shown = new Set();
  // The defect on screen: the last one the page showed, or the first one before that.
  let focus = items[0];
  // stopped: a draft failed in a way that every later draft would fail too.
  let stopped = false;
  // A draft is out of date when a category came after it and nobody saw or answered it yet.
  const outOfDate = (item) => item.prepared?.drafted != null && !item.draftShown && item.state === 'open' && categories().some((name) => !item.askedWith.includes(name));

  // The defects to prepare now: the defect on screen, then the next AHEAD that still need an answer.
  function needed() {
    const at = items.indexOf(focus);
    const after = items.slice(at + 1).filter((item) => item.state === 'open' || item.state === 'later').slice(0, AHEAD);
    return [focus, ...after].filter((item) => item !== undefined && item.prepared === null);
  }

  async function prepare(item) {
    const asked = categories();
    const prepared = await prepareDefect(item.defect, { history, draft: stopped ? undefined : draft, issues, categories: asked });
    if (prepared.draftStopped !== null) stopped = true;
    Object.assign(item, { prepared, askedWith: asked });
    // A category came while Claude drafted, so the worker asks again.
    if (outOfDate(item)) {
      item.prepared = null;
      return;
    }
    // The page shows this defect now and waits for its draft, so it shows this one.
    if (item === focus && shown.has(item.defect.id)) item.draftShown = true;
  }

  // One worker prepares the needed defects one at a time. It looks again after each defect, so it
  // follows the page and the categories as they change.
  let worker = null;
  let failure = null;
  let fail;
  const failed = new Promise((resolve, reject) => {
    fail = reject;
  });
  failed.catch(() => {});
  function work() {
    if (worker !== null || failure !== null || needed().length === 0) return;
    worker = (async () => {
      try {
        for (let next = needed()[0]; next !== undefined; next = needed()[0]) await prepare(next);
      } finally {
        worker = null;
      }
    })();
    worker.catch((error) => {
      failure = error;
      fail(error);
    });
  }
  const ready = () => (failure !== null ? Promise.reject(failure) : worker ?? Promise.resolve());

  // Takes away each draft that a new category made out of date, so the page does not show it, and
  // starts the work again.
  function refresh() {
    for (const item of items) if (outOfDate(item)) item.prepared = null;
    work();
  }
  work();

  // The writes run one at a time, in the order the answers came.
  let writes = Promise.resolve();
  function serial(task) {
    const run = writes.then(task);
    writes = run.catch(() => {});
    return run;
  }

  function find(id) {
    const item = items.find((candidate) => candidate.defect.id === id);
    if (item === undefined) throw new ToolError(`there is no defect ${id} on this page.`);
    return item;
  }

  function seen(id) {
    const item = find(id);
    shown.add(item.defect.id);
    if (item.prepared !== null) item.draftShown = true;
    focus = item;
    work();
  }

  async function answer(id, body) {
    const item = find(id);
    const action = body?.action;
    if (!['save', 'skip', 'later'].includes(action)) throw new ToolError(`unknown action ${JSON.stringify(action)}. Use save, skip or later.`);
    // The person answers only a defect they see, so an answer counts it as shown too.
    shown.add(id);
    if (item.kind === 'relink') return serial(() => answerLinks(item, action, body));
    return serial(async () => {
      if (action !== 'save') {
        if (item.line !== null) await removeLine(cwd, id, item.line);
        Object.assign(item, { line: null, saved: null, reply: null, state: action === 'skip' ? 'skipped' : 'later' });
        refresh();
        return;
      }
      if (item.prepared === null) throw new ToolError(`${id} is still being prepared, so it cannot be saved yet. Wait for Claude's draft, then save it.`);
      // The line keeps the draft that the page showed, so a save of an older draft is refused.
      if (body.shown_draft !== undefined && !sameDraft(body.shown_draft, item.prepared.drafted)) throw new ToolError(`Claude drafted ${id} again with the new categories. Check the new draft, then save again.`);
      const reply = cleanReply(body);
      const line = labelLine(item.defect, reply, { drafted: item.prepared.drafted, review: item.prepared.review, now });
      const problems = checkLabelLine(line);
      if (problems.length > 0) throw new ToolError(`the label for ${id} does not fit the labels schema, so it was not written: ${problems.join('; ')}`);
      const text = JSON.stringify(line);
      if (item.line === null) await appendLine(cwd, text);
      else await replaceLine(cwd, id, item.line, text);
      Object.assign(item, { line: text, saved: line, reply, state: 'saved' });
      refresh();
    });
  }

  // Writes the answer for the new links of a labeled defect. A save puts them into the defect's
  // first line: the line as the file had it, or as this page wrote it before. A skip or a later
  // puts the first line back as the file had it.
  async function answerLinks(item, action, body) {
    const { label } = item.defect;
    if (action !== 'save') {
      if (item.saved !== null) {
        try {
          await replaceFirstLine(cwd, item.saved, label);
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          throw new ToolError(`the line for ${item.defect.id} in ${LABELS} changed outside this page, so the page did not put it back as it was. Check the file, then run exhibit label --review again.`);
        }
      }
      Object.assign(item, { saved: null, reply: null, state: action === 'skip' ? 'skipped' : 'later' });
      return;
    }
    const rejected = body.rejected_prs ?? [];
    if (!Array.isArray(rejected) || !rejected.every(Number.isInteger)) throw new ToolError('rejected_prs must be a list of PR numbers.');
    const line = withNewLinks(item.defect, rejected);
    const problems = checkLabelLine(line);
    if (problems.length > 0) throw new ToolError(`the new links of ${item.defect.id} do not fit the labels schema, so they were not written: ${problems.join('; ')}`);
    await replaceFirstLine(cwd, item.saved ?? label, line);
    Object.assign(item, { saved: line, reply: { rejected_prs: rejected }, state: 'saved' });
  }

  // run: { shown, labeled, skipped, open, relinked, new_links }, as the terminal flow counts them:
  // `shown` counts the defects the page showed, of both kinds. `labeled`, `skipped` and `open`
  // count only the defects with no line: `skipped` those left as skipped or for later, and `open`
  // those still with no line. `relinked` counts the labeled defects whose new links the person
  // answered, and `new_links` the labeled defects that still have a new link. With a drafter,
  // drafts: { run, file } and draftsText say how often the person kept Claude's draft (spec 9.11).
  // categories: categoryCounts of every line in the file.
  function summary() {
    const saved = openItems.filter((item) => item.saved !== null).map((item) => item.saved);
    const relinked = relinkItems.filter((item) => item.saved !== null);
    const run = { shown: shown.size, labeled: saved.length, skipped: openItems.filter((item) => item.state === 'skipped' || item.state === 'later').length, open: openItems.length - saved.length, relinked: relinked.length, new_links: relinkItems.length - relinked.length };
    // The file as it is now: each first line with its new links answered, then the new lines.
    const answered = new Map(relinked.map((item) => [item.defect.label, item.saved]));
    const all = [...labels.map((line) => answered.get(line) ?? line), ...saved];
    const counts = { run, categories: categoryCounts(all) };
    if (draft === undefined) return counts;
    const drafts = { run: draftAgreement(saved), file: draftAgreement(all) };
    return { ...counts, drafts, draftsText: [draftAgreementText(drafts.run, 'in this run'), draftAgreementText(drafts.file, 'in the whole labels file')] };
  }

  function state() {
    return {
      items: items.map((item) => ({
        id: item.defect.id,
        fix_pr: item.defect.fix_pr,
        kind: item.kind,
        // The first line of a labeled defect with new links, as the file had it. The page shows
        // it, but the person cannot change it there.
        label: item.kind === 'relink' ? item.defect.label : null,
        state: item.state,
        labeled_by: item.saved?.labeled_by ?? null,
        ...item.view,
        ready: item.prepared !== null,
        draft: item.prepared?.drafted ?? null,
        draftError: item.prepared?.draftError ?? null,
        draftStopped: item.prepared?.draftStopped ?? null,
        review: item.prepared?.review ?? null,
        answer: item.reply
      })),
      categories: categories(),
      limits: ANSWER_LIMITS,
      drafting: draft !== undefined,
      summary: summary()
    };
  }

  return { cwd, failed, ready, state, answer, seen, summary, idle: () => writes };
}

// True when the page's draft `shown` is the draft `drafted`, or both are null.
function sameDraft(shown, drafted) {
  if (shown === null || drafted === null) return shown === drafted;
  return shown?.code === drafted.code && shown?.category === drafted.category && shown?.model === drafted.model;
}

// The answer as the page sent it, made fit for a labels line: the texts trimmed, and a line break
// in the evidence made a space, because each field is one line.
function cleanReply(body) {
  const text = (value) => (typeof value === 'string' ? value.replace(/\s*[\r\n]+\s*/g, ' ').trim() : value);
  const rejected = body.rejected_prs ?? [];
  if (!Array.isArray(rejected) || !rejected.every(Number.isInteger)) throw new ToolError('rejected_prs must be a list of PR numbers.');
  if (![true, false, null, undefined].includes(body.known_at_review)) throw new ToolError('known_at_review must be true, false or null.');
  return {
    code: text(body.code),
    category: text(body.category),
    would_have_caught: text(body.would_have_caught),
    rejected_prs: rejected,
    ...(body.known_at_review === undefined ? {} : { known_at_review: body.known_at_review }),
    ...(body.draft === 'replaced' ? { draft: 'replaced' } : {})
  };
}

// What the page shows about one defect, from its history line. `links` are only the links that
// the page asks about: every link of an open defect, and only the new links of a labeled defect.
function viewOf(defect, byNumber) {
  const { fix } = defect;
  const asked = new Set(defect.introducing_prs);
  const prUrl = (pr) => byNumber.get(pr)?.url ?? fix.url.replace(/\/pull\/\d+$/, `/pull/${pr}`);
  return {
    fix: { number: fix.number, title: fix.title, url: fix.url, merged_at: fix.merged_at, what: whatWentWrong(fix), body: fix.body ?? '', blamed_commit: fix.szz.blamed_commit },
    links: fix.szz.links.filter((link) => asked.has(link.pr)).map((link) => ({
      pr: link.pr,
      confidence: link.confidence,
      found_by: link.found_by ?? 'blame',
      title: byNumber.get(link.pr)?.title ?? null,
      url: prUrl(link.pr),
      lines: link.lines.slice(0, LINES_SHOWN).map((line) => ({ path: line.path, line: line.line, text: line.text, commit: line.blame.commit, author: line.blame.author, date: line.blame.author_time, summary: line.blame.summary })),
      more: Math.max(0, link.lines.length - LINES_SHOWN)
    })),
    unlinked: fix.szz.unlinked_lines.length
  };
}

/**
 * One plain line about the bug, from the fix PR: the first sentence under a "Why" heading in its
 * body, or else the first sentence of its first paragraph, with the markdown marks taken out. A
 * heading line is never part of a paragraph, even with no blank line after it. With no text in the
 * body it is the PR title. It has at most 300 characters.
 */
export function whatWentWrong(fix) {
  const blocks = bodyBlocks(fix.body ?? '');
  const why = blocks.findIndex((block) => block.heading && /^#+\s*why\b/i.test(block.text));
  // The Why part ends at the next heading, or at the end of the body.
  const next = blocks.findIndex((block, i) => i > why && block.heading);
  const whyPart = why === -1 ? [] : blocks.slice(why + 1, next === -1 ? blocks.length : next);
  const first = whyPart.find((block) => !block.heading) ?? blocks.find((block) => !block.heading);
  if (first === undefined) return fix.title;
  const plain = first.text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = plain.split(/(?<=[.!?])\s+/)[0];
  return sentence.length > WHAT_LENGTH ? `${sentence.slice(0, WHAT_LENGTH - 1)}…` : sentence;
}

// A markdown heading: one to six # marks, then a space or the end of the line. "#148" is not one.
const HEADING = /^#{1,6}(?:\s|$)/;

// A list or quote mark at the start of a line.
const LIST_MARK = /^(?:[-*>]|\d+\.)\s+/;

// A code fence: three or more backticks or tildes. A backtick fence has no backtick after it.
const FENCE = /^(?:`{3,}(?!.*`)|~{3,})/;

// The body as blocks in order: each heading line on its own ({ heading: true, text }), and each
// run of other lines up to a blank line or a heading as one paragraph ({ heading: false, text }),
// with the list and quote marks at the start of each line taken off. A fenced code block is left
// out, from its opening fence to a closing fence of the same mark that is at least as long, or to
// the end of the body. So code is never a paragraph and a "# comment" in it is never a heading.
function bodyBlocks(body) {
  const blocks = [];
  let lines = [];
  // The code block the line is in: its opening marks, and whether it opened in a quote. Or null.
  let openFence = null;
  const flush = () => {
    if (lines.length > 0) blocks.push({ heading: false, text: lines.join(' ') });
    lines = [];
  };
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    // The line without its list or quote mark, so a fence inside a list item counts too.
    const unmarked = line.replace(LIST_MARK, '');
    if (openFence !== null) {
      // Only a quote mark comes off a closing fence, and only in a quote. So a line of code such
      // as "- ```" does not end the block.
      const close = (openFence.quoted ? line.replace(/^>\s*/, '') : line).match(/^(`+|~+)$/);
      if (close && close[1][0] === openFence.marks[0] && close[1].length >= openFence.marks.length) openFence = null;
      continue;
    }
    const open = unmarked.match(FENCE);
    if (open) {
      flush();
      openFence = { marks: open[0], quoted: line.startsWith('>') };
      continue;
    }
    if (line === '' || HEADING.test(line)) {
      flush();
      if (line !== '') blocks.push({ heading: true, text: line });
    } else {
      lines.push(unmarked);
    }
  }
  flush();
  return blocks;
}

/**
 * Counts the labeled defects in each category, as `exhibit policy suggest` counts them (spec
 * 9.13), so the person sees which categories can become rules. A defect counts only when it has a
 * link that a person kept, and the first line for each defect wins, as in the report. A category is
 * `ready` with two or more counted defects from two or more different PRs. Otherwise it is
 * `waiting for a second defect` or `waiting for a second PR`. The categories with the most defects
 * come first. Returns [{ category, defects, counted, prs, rule }].
 */
export function categoryCounts(lines) {
  const first = new Map();
  for (const line of lines) if (!first.has(line.id)) first.set(line.id, line);
  const groups = new Map();
  for (const line of first.values()) {
    if (!groups.has(line.category)) groups.set(line.category, []);
    groups.get(line.category).push(line);
  }
  const counts = [...groups].map(([category, group]) => {
    const counted = group.filter((line) => line.introducing_prs.length > 0);
    const prs = [...new Set(counted.flatMap((line) => line.introducing_prs))].sort((a, b) => a - b);
    const rule = counted.length < 2 ? 'waiting for a second defect' : prs.length < 2 ? 'waiting for a second PR' : 'ready';
    return { category, defects: group.map((line) => line.id), counted: counted.map((line) => line.id), prs, rule };
  });
  return counts.sort((a, b) => b.defects.length - a.defects.length);
}

async function readLabelsText(cwd) {
  try {
    return await readFile(join(cwd, LABELS), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new ToolError(`could not read ${LABELS}: ${error.message}`);
  }
}

// Adds one line at the end, after a line break when the file's last line has none.
async function appendLine(cwd, text) {
  const before = await readLabelsText(cwd);
  try {
    await appendFile(join(cwd, LABELS), `${before === '' || before.endsWith('\n') ? '' : '\n'}${text}\n`);
  } catch (error) {
    throw new ToolError(`could not write ${LABELS}: ${error.message}`);
  }
}

const replaceLine = (cwd, id, old, text) => changeLine(cwd, id, old, [text]);
const removeLine = (cwd, id, old) => changeLine(cwd, id, old, []);

// Swaps the line this page wrote, `old`, for `rows`. It writes a new file and renames it over the
// old one, so a crash leaves the old file or the new one, never half of one. When `old` is not in
// the file any more, someone changed it by hand, so it writes nothing.
async function changeLine(cwd, id, old, rows) {
  const lines = (await readLabelsText(cwd)).split('\n');
  const index = lines.indexOf(old);
  if (index === -1) throw new ToolError(`the line for ${id} in ${LABELS} changed outside this page, so the page did not overwrite it. Check the file, then run exhibit label --review again.`);
  lines.splice(index, 1, ...rows);
  const path = join(cwd, LABELS);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, lines.join('\n'));
    await rename(temporary, path);
  } catch (error) {
    throw new ToolError(`could not write ${LABELS}: ${error.message}`);
  }
}
