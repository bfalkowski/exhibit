// Builds the scorecard report (spec 8.5 and 9.15) from what src/scorecard.ts returns.
// src/report.ts renders the blocks, so scorecard.md and scorecard.html hold the same facts.
import { shareText } from './backtest-report.ts';
import { heading, paragraph, renderReport, table } from './report.ts';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const percent = (value) => `${Math.round(value * 100)}%`;

/** Returns { markdown, html } for the scorecard `result` of `repo`. */
export function buildScorecardReport(result, { repo }) {
  const title = `Scorecard of the stored verdicts on ${repo}`;
  const blocks: object[] = [heading(1, title)];
  blocks.push(paragraph(headline(result)));
  blocks.push(paragraph(countedText(result)));
  blocks.push(heading(2, 'By verdict'));
  blocks.push(rowsTable('Verdict', result.by_verdict.map((row) => [row.verdict, row])));
  blocks.push(heading(2, 'By size'));
  blocks.push(paragraph(sizeText(result)));
  blocks.push(rowsTable('Changed lines', result.by_size.map((row) => [row.size, row])));
  blocks.push(heading(2, 'By verdict, for PRs of one size'));
  blocks.push(paragraph('A big PR is later fixed more often than a small one, whatever its verdict. So a verdict earns trust only when it sorts the PRs of one size.'));
  blocks.push(rowsTable('Changed lines and verdict', result.by_size_and_verdict.map((row) => [`${row.size}, ${row.verdict}`, row])));
  blocks.push(heading(2, 'By kind of change and verdict'));
  blocks.push(paragraph('A PR counts under each kind that it matches. The meets_policy row of a kind is the number for a rung: the high end of its interval is the most that the rate of later fixes is likely to be.'));
  blocks.push(rowsTable('Kind and verdict', result.by_kind_and_verdict.map((row) => [`${row.kind}, ${row.verdict}`, row])));
  if (result.bars.length > 0) {
    blocks.push(heading(2, 'The bar of each kind'));
    blocks.push(paragraph('A person wrote each bar in the policy. A bar counts the PRs of its kind with the verdict meets_policy that merged at least its own wait before the newest merge. It is met when there are enough of them, and the high end of the 95% interval of their later-fixed rate is at or under the bar. Exhibit only reports this. A person decides the rung.'));
    blocks.push(table(['Kind', 'Bar', 'PRs', 'Later fixed', 'Met'], result.bars.map((row) => [
      row.kind,
      `${plural(row.bar.prs, 'PR')}, ${plural(row.bar.wait_days, 'day')}, at most ${barPercent(row.bar.later_fixed)}`,
      String(row.prs),
      shareText(row.later_fixed),
      row.met ? 'yes' : `no: ${row.short.join(', and ')}`
    ])));
  }
  blocks.push(heading(2, 'By requirement'));
  blocks.push(paragraph('A requirement pays when the PRs that it stopped were later fixed more often than the PRs that met it.'));
  blocks.push(rowsTable('Requirement and status', result.by_requirement.map((row) => [`${row.requirement}, ${row.status}`, row])));
  blocks.push(heading(2, 'How to read this'));
  blocks.push(paragraph(
    `A PR was later fixed when a person kept a link from a labeled defect to it, or when a fix PR that nobody labeled has an SZZ link to it with a confidence of ${percent(result.min_confidence)} or more. ` +
    'Any link also counts a weaker SZZ link. SZZ is a guess from git blame, so these are estimates. Each share has its count and its 95% interval. ' +
    `Of the PRs counted as later fixed, a person kept the link of ${result.basis.label}, and ${result.basis.szz} rest on SZZ alone.`
  ));
  return renderReport(title, blocks);
}

// The first lines of the report, and of the command's output.
export function headline(result) {
  if (result.counted === 0) return 'No PR could be counted, so the scorecard says nothing yet.';
  const meets = result.by_verdict.find((row) => row.verdict === 'meets_policy');
  const needs = result.by_verdict.find((row) => row.verdict === 'needs_person');
  if (result.verdict_separates === null) return 'The stored verdicts are all of one kind, or one kind has no PR, so there is nothing to compare yet.';
  const rates = `meets_policy ${shareText(meets.later_fixed)}, needs_person ${shareText(needs.later_fixed)}`;
  return result.verdict_separates
    ? `The verdict separates the PRs: those with needs_person were later fixed more often, beyond chance. Later fixed: ${rates}.`
    : `The verdict does not separate the PRs: the two rates of later fixes are within chance of each other. Later fixed: ${rates}.`;
}

// One line on the bars, for the command's output, or null when the policy has none.
export function barsText(result) {
  if (result.bars.length === 0) return null;
  const met = result.bars.filter((row) => row.met).map((row) => row.kind);
  const notMet = result.bars.filter((row) => !row.met).map((row) => `${row.kind} (${row.short.join(', and ')})`);
  return `Bars met: ${met.length} of ${result.bars.length}.` + (met.length > 0 ? ` Met: ${met.join(', ')}.` : '') + (notMet.length > 0 ? ` Not met: ${notMet.join('; ')}.` : '');
}

const barPercent = (value) => `${Math.round(value * 1000) / 10}%`;

export function countedText(result) {
  return `${plural(result.counted, 'PR')} of the ${plural(result.merged_prs, 'merged PR')} in the history are counted. ` +
    `${plural(result.left_out.no_exhibit, 'PR')} have no stored exhibit for the head commit. ` +
    `${plural(result.left_out.too_new, 'PR')} merged less than ${plural(result.wait_days, 'day')} before the newest merge, so a fix for them may not have come yet, and they are not yet known.`;
}

function sizeText(result) {
  if (result.size_separates === null) return 'The counted PRs are all of one size, so size has nothing to compare.';
  return result.size_separates
    ? 'Size alone separates the PRs: the largest were later fixed more often than the smallest, beyond chance. A verdict must do better than this to be worth more than a line count.'
    : 'Size alone does not separate the PRs beyond chance.';
}

function rowsTable(first, rows) {
  return table([first, 'PRs', 'Later fixed', 'Any link'], rows.map(([name, row]) => [name, String(row.prs), shareText(row.later_fixed), shareText(row.any_link)]));
}
