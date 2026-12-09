// The type check. tsc --noEmit checks the TypeScript in src/, bin/, scripts/, test/ and test-support/
// with the settings in tsconfig.json: strict off, and no build step, since Bun runs each .ts file as it
// is. Many files had type errors when Exhibit moved to TypeScript, so tsc-baseline.json holds the count
// for each file, the way Building58 does. The check fails when:
// - a file has more errors than its count (a file the baseline does not name has a count of 0);
// - a file has fewer errors than its count, so the count must come down in the same pull request
//   (bun scripts/typecheck.ts --lower writes the lower counts, and nothing here ever raises one);
// - any file uses syntax that type stripping cannot remove, or a module form tsconfig.json does not
//   allow, whatever its count (ALWAYS: erasableSyntaxOnly and verbatimModuleSyntax);
// - tsc reports an error with no file, such as a bad setting in tsconfig.json.
// It runs tsc in this process, through the TypeScript API, and not as a command: a tsc command on Bun
// can exit before its output reaches a pipe, and a part of the output gives too few errors.
//
//   bun scripts/typecheck.ts           checks this checkout, as CI does (bun run typecheck)
//   bun scripts/typecheck.ts --lower   lowers each count to what tsc finds now
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const BASELINE = 'tsc-baseline.json';
export const ALWAYS = new Set(['TS1286', 'TS1287', 'TS1294', 'TS1295', 'TS1484', 'TS1485']);

export function collect(root) {
  const config = join(root, 'tsconfig.json');
  const read = ts.readConfigFile(config, ts.sys.readFile);
  const parsed = read.error ? null : ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, config);
  const diagnostics = read.error ? [read.error] : [...parsed.errors, ...ts.getPreEmitDiagnostics(ts.createProgram(parsed.fileNames, parsed.options))];
  const errors = [];
  const general = [];
  for (const d of diagnostics) {
    if (d.category !== ts.DiagnosticCategory.Error) continue;
    const code = 'TS' + d.code;
    const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (!d.file) { general.push({ code, text }); continue; }
    const line = d.file.getLineAndCharacterOfPosition(d.start || 0).line + 1;
    errors.push({ file: relative(root, d.file.fileName).replaceAll('\\', '/'), line, code, text });
  }
  return { errors, general };
}

export function countByFile(errors) {
  const counts = {};
  for (const e of errors) counts[e.file] = (counts[e.file] || 0) + 1;
  return counts;
}

export function compare(found, baseline) {
  const problems = [];
  for (const e of found.general) problems.push('tsc: ' + e.code + ': ' + e.text);
  for (const e of found.errors) if (ALWAYS.has(e.code)) problems.push(e.file + ':' + e.line + ': ' + e.code + ': ' + e.text);
  const counts = countByFile(found.errors);
  const files = [...new Set([...Object.keys(counts), ...Object.keys(baseline)])].sort();
  for (const file of files) {
    const now = counts[file] || 0;
    const allowed = baseline[file] || 0;
    if (now > allowed) {
      problems.push(file + ': ' + now + ' type errors, more than its count of ' + allowed + '.');
      for (const e of found.errors.filter((x) => x.file === file)) problems.push('  ' + file + ':' + e.line + ': ' + e.code + ': ' + e.text);
    } else if (now < allowed) {
      problems.push(file + ': ' + now + ' type errors, fewer than its count of ' + allowed + '. Run bun scripts/typecheck.ts --lower and commit ' + BASELINE + '.');
    }
  }
  return problems;
}

export function lowered(found, baseline) {
  const counts = countByFile(found.errors);
  const next = {};
  for (const file of Object.keys(baseline).sort()) {
    const n = Math.min(baseline[file], counts[file] || 0);
    if (n > 0) next[file] = n;
  }
  return next;
}

export function main(argv, root) {
  const file = join(root, BASELINE);
  const baseline = JSON.parse(readFileSync(file, 'utf8'));
  const found = collect(root);
  if (argv.includes('--lower')) {
    writeFileSync(file, JSON.stringify(lowered(found, baseline), null, 2) + '\n');
  }
  const problems = compare(found, argv.includes('--lower') ? lowered(found, baseline) : baseline);
  for (const p of problems) process.stderr.write(p + '\n');
  if (problems.length === 0) process.stdout.write('Type check: ' + found.errors.length + ' known type errors, none new.\n');
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  process.exitCode = main(process.argv.slice(2), root);
}
