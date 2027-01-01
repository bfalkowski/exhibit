#!/usr/bin/env bun
// The bench (spec 9.18, docs/bench.md): scores Exhibit on a fixed set of cases with known answers.
//
//   bun scripts/bench.ts                         runs bench/tiny/cases.yml
//   bun scripts/bench.ts --cases FILE            runs another case file
//   bun scripts/bench.ts bug-off-by-one 'clean-*'   runs only these cases: ids, tags, or ids with *
//   bun scripts/bench.ts --policy FILE           uses this policy for every case
//   bun scripts/bench.ts --exhibit DIR           scores the Exhibit checkout in DIR, not this one
//   bun scripts/bench.ts --jobs 4                runs 4 cases at a time
//   bun scripts/bench.ts --no-cache              runs every test again, with no test cache
//   bun scripts/bench.ts --test-cache DIR        keeps the test cache in DIR
//   bun scripts/bench.ts --json                  prints the results and the score as JSON
//   bun scripts/bench.ts --list                  prints the cases and runs nothing
//   bun scripts/bench.ts --prepare               builds the commits of each case and runs nothing
//   bun scripts/bench.ts --stored                scores the stored exhibit of each case and runs nothing
//
// It exits 0 when the bench ran, whatever the score, and 2 when it could not run.
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseCases, renderReport, score, selectCases } from '../src/bench.ts';
import { prepareCase, runCases, storedCase } from '../src/bench-run.ts';
import { describeError, ToolError } from '../src/tool-error.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'Usage: bun scripts/bench.ts [--cases FILE] [--policy FILE] [--exhibit DIR] [--work DIR] [--out DIR] [--test-cache DIR] [--no-cache] [--jobs N] [--json] [--list] [--prepare] [--stored] [CASE ...]';

export async function bench(argv, { cwd, env, stdout, stderr }) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { cases: { type: 'string' }, policy: { type: 'string' }, exhibit: { type: 'string' }, work: { type: 'string' }, out: { type: 'string' }, jobs: { type: 'string' }, 'test-cache': { type: 'string' }, 'no-cache': { type: 'boolean' }, json: { type: 'boolean' }, list: { type: 'boolean' }, prepare: { type: 'boolean' }, stored: { type: 'boolean' } },
      strict: true,
      allowPositionals: true
    }));
  } catch (error) {
    throw new ToolError(`${error.message}. ${USAGE}`);
  }
  if (values['no-cache'] && values['test-cache'] !== undefined) throw new ToolError('--no-cache and --test-cache do not go together.');
  const jobs = values.jobs === undefined ? 1 : Number(values.jobs);
  if (!Number.isInteger(jobs) || jobs < 1) throw new ToolError(`--jobs must be a whole number of 1 or more, not "${values.jobs}".`);
  const casesFile = resolve(cwd, values.cases ?? join(ROOT, 'bench/tiny/cases.yml'));
  let text;
  try {
    text = readFileSync(casesFile, 'utf8');
  } catch (error) {
    throw new ToolError(`cannot read the case file ${casesFile}: ${error.message}`);
  }
  const cases = selectCases(parseCases(text, casesFile).cases, positionals);
  if (values.list) {
    for (const item of cases) stdout.write(`${item.expect.padEnd(5)}  ${item.id}${item.tags.length > 0 ? `  [${item.tags.join(', ')}]` : ''}${item.bug ? `  ${item.bug.note}` : item.note ? `  ${item.note}` : ''}\n`);
    return;
  }
  const caseDir = dirname(casesFile);
  if (values.stored) {
    // The stored exhibits: what a real run said. Nothing runs, so a case with none is left out.
    const stored = cases.filter((item) => item.exhibit !== undefined);
    if (stored.length === 0) throw new ToolError(`no case of this run names a stored exhibit. A case names one with exhibit: FILE.`);
    const results = [];
    for (const item of stored) results.push(await storedCase(item, { caseDir }));
    if (values.json) stdout.write(JSON.stringify({ cases_file: casesFile, stored: true, score: score(results), results }, null, 2) + '\n');
    else stdout.write(renderReport(results, { title: `Exhibit bench, stored exhibits of ${relative(cwd, casesFile)}` }) + (stored.length < cases.length ? `Left out: ${cases.length - stored.length} ${cases.length - stored.length === 1 ? 'case has' : 'cases have'} no stored exhibit.\n` : ''));
    return;
  }
  const exhibitDir = resolve(cwd, values.exhibit ?? ROOT);
  const work = resolve(cwd, values.work ?? '.exhibit/bench/work');
  if (values.prepare) {
    // Builds the two commits of each case, so a case file can be checked with no test run.
    for (const item of cases) {
      const made = await prepareCase(item, { caseDir, dir: join(work, 'cases', item.id), work, env, policyFile: values.policy === undefined ? null : resolve(cwd, values.policy) });
      stdout.write(`${item.id}: base ${made.base.slice(0, 7)} (from ${made.source_base.slice(0, 7)}), head ${made.head.slice(0, 7)}, branch ${made.branch}, ${made.files} changed ${made.files === 1 ? 'file' : 'files'}\n`);
    }
    return;
  }
  const out = resolve(cwd, values.out ?? '.exhibit/bench/out');
  const started = performance.now();
  const results = await runCases(cases, {
    caseDir,
    work,
    out,
    jobs,
    env,
    exhibit: [process.execPath, join(exhibitDir, 'bin/exhibit.ts')],
    testCache: values['no-cache'] ? null : resolve(cwd, values['test-cache'] ?? '.exhibit/bench/test-cache'),
    policyFile: values.policy === undefined ? null : resolve(cwd, values.policy),
    onResult: (item) => stderr.write(`bench: ${item.id}: ${item.verdict} (${item.result}) after ${item.seconds.toFixed(1)} s${item.from_cache ? ', with every test run from the cache' : ''}\n`)
  });
  const wallSeconds = (performance.now() - started) / 1000;
  if (values.json) stdout.write(JSON.stringify({ cases_file: casesFile, exhibit: exhibitDir, score: score(results), wall_seconds: wallSeconds, results }, null, 2) + '\n');
  else stdout.write(renderReport(results, { title: `Exhibit bench, ${relative(cwd, casesFile)}`, wallSeconds }) + `The exhibit and the summary of each case are in ${relative(cwd, out)}.\n`);
}

if (import.meta.main) {
  try {
    await bench(process.argv.slice(2), { cwd: process.cwd(), env: process.env, stdout: process.stdout, stderr: process.stderr });
  } catch (error) {
    console.error(`bench: ${describeError(error)}`);
    process.exitCode = 2;
  }
}
