import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, compare, lowered } from '../scripts/typecheck.ts';

// The type check (scripts/typecheck.ts): tsc's errors, counted per file against tsc-baseline.json.

const root = fileURLToPath(new URL('..', import.meta.url));

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-typecheck-'));
  const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
  config.compilerOptions.types = [];
  config.include = ['src'];
  delete config.exclude;
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(config));
  mkdirSync(join(dir, 'src'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'src', name), text);
  return dir;
}

const err = (file, line, code) => ({ file, line, code, text: 'x' });
const found = { errors: [err('src/a.ts', 3, 'TS2339'), err('src/a.ts', 9, 'TS2554'), err('test/b.test.ts', 4, 'TS2345')], general: [] };

test('collect gives the file, line and code of each error, with paths from the root', () => {
  const dir = project({ 'a.ts': 'export const n: number = 1;\nexport const s: string = n;\n', 'ok.ts': 'export const t = 2;\n' });
  const got = collect(dir);
  assert.deepEqual(got.errors.map((e) => [e.file, e.line, e.code]), [['src/a.ts', 2, 'TS2322']]);
  assert.deepEqual(got.general, []);
});

test('collect finds syntax that type stripping cannot remove', () => {
  const dir = project({ 'a.ts': 'export enum Color { Red }\n' });
  assert.deepEqual(collect(dir).errors.map((e) => e.code), ['TS1294']);
});

test('collect gives a bad setting as an error with no file', () => {
  const dir = project({ 'a.ts': 'export const t = 2;\n' });
  const config = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8'));
  config.compilerOptions.nope = true;
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(config));
  assert.deepEqual(collect(dir).general.map((g) => g.code), ['TS5023']);
});

test('the counts in the baseline pass, more errors fail, and fewer ask for --lower', () => {
  assert.deepEqual(compare(found, { 'src/a.ts': 2, 'test/b.test.ts': 1 }), []);
  const more = compare(found, { 'src/a.ts': 1, 'test/b.test.ts': 1 });
  assert.match(more[0], /^src\/a\.ts: 2 type errors, more than its count of 1\.$/);
  assert.match(more[1], /src\/a\.ts:3: TS2339/);
  assert.deepEqual(compare(found, { 'src/a.ts': 2, 'test/b.test.ts': 1, 'src/c.ts': 4 }), ['src/c.ts: 0 type errors, fewer than its count of 4. Run bun scripts/typecheck.ts --lower and commit tsc-baseline.json.']);
});

test('a file the baseline does not name may have no errors', () => {
  assert.match(compare(found, { 'src/a.ts': 2 })[0], /^test\/b\.test\.ts: 1 type errors, more than its count of 0\.$/);
});

test('syntax that type stripping cannot remove fails whatever the count', () => {
  const stripped = { errors: [{ file: 'src/a.ts', line: 1, code: 'TS1294', text: 'not erasable' }], general: [] };
  assert.deepEqual(compare(stripped, { 'src/a.ts': 5 }).filter((p) => /TS1294/.test(p)), ['src/a.ts:1: TS1294: not erasable']);
});

test('an error with no file, such as a bad setting, fails', () => {
  assert.deepEqual(compare({ errors: [], general: [{ code: 'TS5023', text: "Unknown compiler option 'nope'." }] }, {}), ["tsc: TS5023: Unknown compiler option 'nope'."]);
});

test('--lower only lowers counts, and drops a file with none left', () => {
  assert.deepEqual(lowered(found, { 'src/a.ts': 5, 'test/b.test.ts': 1, 'src/c.ts': 2 }), { 'src/a.ts': 2, 'test/b.test.ts': 1 });
  assert.deepEqual(lowered({ errors: [], general: [] }, { 'src/a.ts': 1 }), {});
  assert.deepEqual(lowered(found, {}), {}, 'a file with errors that the baseline does not name gets no count');
});

test('tsconfig.json keeps to syntax that type stripping removes, and checks the code folders', () => {
  const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
  assert.equal(config.compilerOptions.erasableSyntaxOnly, true);
  assert.equal(config.compilerOptions.verbatimModuleSyntax, true);
  assert.equal(config.compilerOptions.noEmit, true);
  assert.deepEqual(config.include, ['src', 'bin', 'scripts', 'test', 'test-support']);
});

test('this checkout passes its own type check', () => {
  const run = spawnSync(process.execPath, [join(root, 'scripts', 'typecheck.ts')], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^Type check: \d+ known type errors, none new\.\n$/);
});
