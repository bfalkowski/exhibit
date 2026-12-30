// A release is installed with bun install --production (action.yml), so it has no dev package.
// Stryker loads the typescript package when the repo it mutates has a tsconfig.json
// (@stryker-mutator/core, sandbox/ts-config-preprocessor.js). So typescript must be a package
// that a release installs, or mutation gives error on every such repo (ticket 481).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The packages that Exhibit loads when it runs, apart from its own imports.
const AT_RUN_TIME = ['typescript'];

type Package = { dependencies?: Record<string, string>, devDependencies?: Record<string, string> };

// The names that a production install leaves out.
function leftOut(pkg: Package, names: string[]): string[] {
  return names.filter((name) => !(pkg.dependencies && name in pkg.dependencies));
}

test('a package in dependencies is installed by a release', () => {
  assert.deepEqual(leftOut({ dependencies: { typescript: '6.0.3' } }, AT_RUN_TIME), []);
});

test('a package only in devDependencies is left out of a release', () => {
  assert.deepEqual(leftOut({ dependencies: { yaml: '2.9.1' }, devDependencies: { typescript: '6.0.3' } }, AT_RUN_TIME), ['typescript']);
  assert.deepEqual(leftOut({}, AT_RUN_TIME), ['typescript']);
});

test('package.json installs what Stryker loads at run time in a release', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(leftOut(pkg, AT_RUN_TIME), []);
});
