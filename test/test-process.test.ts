import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OUTPUT_KEPT_BYTES, tailKeeper, testProcessEnv } from '../src/test-process.ts';

test('a test process does not get the reporter\'s variables, and keeps the rest', () => {
  const env = { PATH: '/bin', EXHIBIT_MUTANTS_FILE: '/tmp/mutants.jsonl', EXHIBIT_MUTANT_SEED: 'abc', EXHIBIT_STRYKER_OUT: '/tmp/out.json' };
  assert.deepEqual(testProcessEnv(env), { PATH: '/bin', EXHIBIT_STRYKER_OUT: '/tmp/out.json' });
  // The runner's own env is not changed: the reporter in the same Stryker run still needs it.
  assert.equal(env.EXHIBIT_MUTANTS_FILE, '/tmp/mutants.jsonl');
});

test('tailKeeper gives short output whole', () => {
  const kept = tailKeeper(10);
  kept.add(Buffer.from('abc'));
  kept.add(Buffer.from('def'));
  assert.equal(kept.text(), 'abcdef');
});

test('tailKeeper keeps only the end of long output, however many chunks come', () => {
  const kept = tailKeeper(10);
  for (let i = 0; i < 1000; i += 1) kept.add(Buffer.from('0123456789abcdef'));
  kept.add(Buffer.from('\n 1 fail\n'));
  assert.equal(kept.text(), 'f\n 1 fail\n');
  assert.equal(kept.text().length, 10);
});

test('the default keeps one mebibyte', () => {
  const kept = tailKeeper();
  kept.add(Buffer.alloc(OUTPUT_KEPT_BYTES * 3, 'a'));
  assert.equal(kept.text().length, OUTPUT_KEPT_BYTES);
});
