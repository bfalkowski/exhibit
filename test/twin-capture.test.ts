import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addCapture } from '../src/twin-capture.ts';

// Runs `text` with `main` after it as one ES module in a new Bun process, with the recorder
// writing to a file, and gives back the records: [{ file, line, samples }].
function runCaptured(t, text, main, maxHits) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-twin-capture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'code.mjs');
  const out = join(dir, 'out.json');
  writeFileSync(file, `${text}\n${main}\n`);
  const env = { PATH: process.env.PATH, EXHIBIT_TWIN_OUT: out, ...(maxHits === undefined ? {} : { EXHIBIT_TWIN_MAX_HITS: String(maxHits) }) };
  const result = spawnSync(process.execPath, [file], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(readFileSync(out, 'utf8'));
}

const DAYS = `export function daysLeft(today, window) {
  if (today < window.from || today > window.to) return 0;
  const from = window.from, to = window.to;
  return to - from + 1;
}
`;

test('addCapture keeps every line, and the code still gives the same results', (t) => {
  const text = addCapture(DAYS, 'src/days.js', [[2, 4]]);
  assert.equal(text.split('\n').length, DAYS.split('\n').length);
  const records = runCaptured(t, text, 'if (daysLeft(12, { from: 10, to: 25 }) !== 16) process.exit(3);');
  assert.deepEqual(records.map(({ file, line }) => `${file}:${line}`), ['src/days.js:2', 'src/days.js:3', 'src/days.js:4']);
});

test('the recorder keeps numbers, strings and one level of fields, and leaves out a name that cannot be read yet', (t) => {
  const text = addCapture(DAYS, 'src/days.js', [[3, 4]]);
  const records = runCaptured(t, text, 'daysLeft(12, { from: 10, to: 25, name: "june", list: [1, 2] });');
  const before = records.find((record) => record.line === 3).samples[0];
  // `from` and `to` are declared on line 3, so before it runs they cannot be read.
  assert.deepEqual(before, { today: 12, 'window.from': 10, 'window.to': 25, 'window.name': 'june' });
  const after = records.find((record) => record.line === 4).samples[0];
  assert.deepEqual(after, { from: 10, to: 25, today: 12, 'window.from': 10, 'window.to': 25, 'window.name': 'june' });
});

test('a statement that is not in a list of statements gets braces, and a function body gets the call at its start', (t) => {
  const code = `'use strict';
export function pick(a, b) {
  if (a > b)
    return a;
  try {
    throw new Error('x');
  } catch (error) {
    void error;
  } finally {
  }
  return b;
}
export const twice = function (x)
{
  return x * 2;
};
`;
  const text = addCapture(code, 'src/pick.js', [[1, 16]]);
  assert.equal(text.split('\n').length, code.split('\n').length);
  assert.ok(text.startsWith("'use strict';var __exhibitTwins"), text.split('\n')[0]);
  assert.match(text.split('\n')[3], /^ {4}\{ __exhibitTwins\.r\("src\/pick\.js", 4, .*return a; \}$/);
  const records = runCaptured(t, text, 'if (pick(3, 1) !== 3 || pick(1, 3) !== 3 || twice(4) !== 8) process.exit(3);');
  assert.deepEqual([...new Set(records.map(({ line }) => line))].sort((a, b) => a - b), [2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 14, 15]);
  assert.deepEqual(records.find((record) => record.line === 3).samples.map((sample) => sample.a), [3, 1]);
});

test('a line is recorded at most EXHIBIT_TWIN_MAX_HITS times, and a file with no statement on a changed line is left as it was', (t) => {
  const code = 'export function count(n) {\n  let total = 0;\n  for (let i = 0; i < n; i += 1) total += i;\n  return total;\n}\n';
  const records = runCaptured(t, addCapture(code, 'src/count.js', [[3, 3]]), 'count(10);', 2);
  assert.equal(records.length, 1);
  const loop = `export const values = [
  1,
  2
];
`;
  assert.equal(addCapture(loop, 'src/values.js', [[2, 3]]), loop);
  const inLoop = 'export function sum(list) {\n  let total = 0;\n  for (const item of list) {\n    total += item;\n  }\n  return total;\n}\n';
  const hits = runCaptured(t, addCapture(inLoop, 'src/sum.js', [[4, 4]]), 'sum([1, 2, 3, 4, 5]);', 2);
  assert.deepEqual(hits[0].samples.map((sample) => sample.item), [1, 2]);
});

test('addCapture throws on a file that does not parse', () => {
  assert.throws(() => addCapture('function (', 'src/bad.js', [[1, 1]]));
});
