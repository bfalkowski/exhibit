// The preload that Exhibit's Bun test runner gives each test file it runs (src/bun-test-runner.js).
//
// Stryker's instrumented code reads and writes a global object, named by STRYKER_NAMESPACE. This
// file makes that object before the test file loads. When the process exits, it writes the object
// to the file that EXHIBIT_STRYKER_OUT names: the coverage of the dry run, and the hit count.
'use strict';
const { writeFileSync } = require('node:fs');

const namespace = process.env.STRYKER_NAMESPACE || '__stryker__';
const dryRun = process.env.STRYKER_DRY_RUN === 'true';
const hitLimit = process.env.STRYKER_HIT_LIMIT ? Number(process.env.STRYKER_HIT_LIMIT) : undefined;

globalThis[namespace] = {};
if (hitLimit) {
  globalThis[namespace].hitLimit = hitLimit;
  globalThis[namespace].hitCount = 0;
}

process.on('exit', () => {
  if (!dryRun) delete globalThis[namespace].mutantCoverage;
  if (process.env.EXHIBIT_STRYKER_OUT) writeFileSync(process.env.EXHIBIT_STRYKER_OUT, JSON.stringify(globalThis[namespace]));
});
