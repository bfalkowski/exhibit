import { parseArgs } from 'node:util';
import { checkExhibit } from '../exhibit-schema.ts';
import { readPolicy } from '../policy.ts';
import { SCORECARD_REPORT } from '../report.ts';
import { DEFAULT_WAIT_DAYS, scorecard } from '../scorecard.ts';
import { barsText, buildScorecardReport, countedText, headline } from '../scorecard-report.ts';
import { readStoredExhibits } from '../storage.ts';
import { ToolError } from '../tool-error.ts';
import { writeTogether } from '../write-together.ts';
import { readHistory, readLabels, repoOf } from './backtest.ts';

const USAGE = 'Usage: exhibit scorecard [--wait DAYS] [--json]';

// `exhibit scorecard [--wait DAYS] [--json]` (spec 7 and 9.15). It reads .exhibit/history.jsonl,
// .exhibit/labels.jsonl when it is there, and the stored exhibits of the PRs. For each PR with a
// stored exhibit, it sets the verdict beside whether a later fix was traced back to the PR, and
// writes the report to .exhibit/scorecard.md and .exhibit/scorecard.html, together (spec 8.5).
// It asks no forge and runs no PR's code. It changes no rung: it only reports.
export async function scorecardCommand(argv, { cwd, stdout, stderr }) {
  const options = parseOptions(argv);
  const policy = await readPolicy(cwd);
  const lines = await readHistory(cwd);
  const labels = await readLabels(cwd);
  const heads = new Map(lines.map((line) => [line.number, line.head_sha]));
  const stored = await readStoredExhibits(cwd, policy.settings, heads, { check: checkExhibit as () => string[] });
  for (const path of stored.bad) stderr.write(`exhibit: warning: ${path} is not a valid exhibit, so the scorecard leaves that PR out.\n`);

  const result = scorecard({ lines, labels, exhibits: stored.exhibits, waitDays: options.waitDays, bars: barsOf(policy) });
  const report = buildScorecardReport(result, { repo: repoOf(lines) });
  await writeTogether(cwd, [[SCORECARD_REPORT.markdown, report.markdown], [SCORECARD_REPORT.html, report.html]]);
  if (options.json) {
    stdout.write(JSON.stringify({ ...result, labels: labels.length > 0 ? 'read' : 'none', report: SCORECARD_REPORT }) + '\n');
    return;
  }
  stdout.write([headline(result), countedText(result), ...(barsText(result) === null ? [] : [barsText(result)]), `Wrote the report to ${SCORECARD_REPORT.markdown} and ${SCORECARD_REPORT.html}.`].join('\n') + '\n');
}

// The bar of each kind that has one in the policy (spec 9.15). `default` is the bar of the PRs
// that match no kind.
function barsOf(policy) {
  const bars: Record<string, object> = {};
  for (const [kind, rule] of Object.entries(policy.kinds ?? {})) if ((rule as { bar?: object })?.bar) bars[kind] = (rule as { bar?: object }).bar;
  if (policy.default?.bar) bars.default = policy.default.bar;
  return bars;
}

function parseOptions(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { wait: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: false }));
  } catch (error) {
    throw new ToolError(`${error.message}. ${USAGE}`);
  }
  let waitDays = DEFAULT_WAIT_DAYS;
  if (values.wait !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(values.wait)) throw new ToolError(`--wait must be a whole number of days, 0 or more, not "${values.wait}".`);
    waitDays = Number(values.wait);
  }
  return { waitDays, json: values.json === true };
}
