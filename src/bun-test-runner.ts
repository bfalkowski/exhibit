import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTRUMENTER_CONSTANTS } from '@stryker-mutator/api/core';
import { commonTokens, declareFactoryPlugin, PluginKind, tokens } from '@stryker-mutator/api/plugin';
import { determineHitLimitReached, DryRunStatus, TestStatus, toMutantRunResult } from '@stryker-mutator/api/test-runner';
import { BUN_FLAGS } from './bun-flags.ts';
import { tailKeeper, testProcessEnv } from './test-process.ts';

// A Stryker test runner plugin that Exhibit loads into each Stryker run (src/mutation.ts, spec
// 9.5). Stryker loads this file, so Exhibit itself never imports it.
//
// It runs each test file as `bun test --timeout=0 ./FILE` in a process of its own, with
// src/bun-test-hook.cjs as a preload, so a test file counts as one test. The hook writes the
// coverage of the instrumented code when the process exits, so Stryker learns which test files
// ran each mutant's code, and runs a mutant only against those files. Stryker's own timeout ends a
// test file that hangs, so bun test gets no time limit of its own.
//
// A test file whose process exits 0 passed. One that exits with another code and whose output
// has bun test's count of failed tests failed: its failure message names the failed tests. A
// process that stops before bun test prints that count, as when a test calls process.exit or a
// signal kills the process, gives an error, as Stryker's tap runner does for a process that dies.
//
// The test process does not get the variables that only Exhibit's reporter reads, and Exhibit
// keeps only the end of its output (src/test-process.ts).

const HOOK = fileURLToPath(new URL('./bun-test-hook.cjs', import.meta.url));
const FAIL_COUNT = /^\s*(\d+) fail$/m;
const FAILED_TEST = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm;

class HitLimitError extends Error {
  declare result;
  constructor(result) {
    super(result.reason);
    this.result = result;
  }
}

export class BunTestRunner {
  declare log;
  declare testFiles;
  static inject = tokens(commonTokens.options, commonTokens.logger);

  constructor(options, log) {
    this.log = log;
    this.testFiles = options.bunFiles?.testFiles ?? [];
  }

  capabilities() {
    return { reloadEnvironment: true };
  }

  async dryRun(options) {
    const files = options.testFiles?.length > 0 ? options.testFiles : this.testFiles;
    return this.run({ disableBail: options.disableBail, dryRun: true }, files);
  }

  async mutantRun(options) {
    return toMutantRunResult(await this.run({ disableBail: options.disableBail, activeMutant: options.activeMutant.id, hitLimit: options.hitLimit }, options.testFilter ?? this.testFiles));
  }

  async run(testOptions, files) {
    const tests = [];
    const coverage = { static: {}, perTest: {} };
    for (const file of files) {
      try {
        const { testResult, mutantCoverage } = await this.runFile(file, testOptions);
        tests.push(testResult);
        coverage.perTest[file] = mutantCoverage?.static ?? {};
        if (testResult.status !== TestStatus.Success && !testOptions.disableBail) break;
      } catch (error) {
        if (error instanceof HitLimitError) return error.result;
        return { status: DryRunStatus.Error, errorMessage: `Error running file "${file}". ${error.message}` };
      }
    }
    return { status: DryRunStatus.Complete, tests, mutantCoverage: coverage };
  }

  async runFile(file, testOptions) {
    const dir = await mkdtemp(join(tmpdir(), 'exhibit-bun-file-'));
    try {
      const out = join(dir, 'stryker.json');
      const env = {
        ...testProcessEnv(process.env),
        EXHIBIT_STRYKER_OUT: out,
        STRYKER_NAMESPACE: INSTRUMENTER_CONSTANTS.NAMESPACE,
        STRYKER_DRY_RUN: String(testOptions.dryRun === true),
        ...(testOptions.hitLimit ? { STRYKER_HIT_LIMIT: String(testOptions.hitLimit) } : {}),
        ...(testOptions.activeMutant === undefined ? {} : { [INSTRUMENTER_CONSTANTS.ACTIVE_MUTANT_ENV_VARIABLE]: testOptions.activeMutant })
      };
      if (testOptions.activeMutant === undefined) delete env[INSTRUMENTER_CONSTANTS.ACTIVE_MUTANT_ENV_VARIABLE];
      const path = isAbsolute(file) ? file : `./${relative(process.cwd(), file)}`;
      const started = Date.now();
      const { code, signal, output } = await runBunTest(['test', ...BUN_FLAGS, '--timeout=0', '--preload', HOOK, path], env);
      const timeSpentMs = Date.now() - started;
      const failed = FAIL_COUNT.exec(output);
      if (code !== 0 && !failed) {
        throw new Error(`bun test ended with ${signal ? `signal ${signal}` : `exit code ${code}`} before it gave a result. To run it yourself: cd "${process.cwd()}" && bun test ${BUN_FLAGS.join(' ')} --timeout=0 "${path}"\n${output.slice(-2000)}`);
      }
      const state = JSON.parse(await readFile(out, 'utf8').catch(() => '{}'));
      const reached = determineHitLimitReached(state.hitCount, testOptions.hitLimit);
      if (reached) throw new HitLimitError(reached);
      const generic = { id: file, name: file, timeSpentMs, fileName: file, startPosition: undefined };
      const testResult = code === 0 ? { ...generic, status: TestStatus.Success } : { ...generic, status: TestStatus.Failed, failureMessage: failureMessage(output) };
      return { testResult, mutantCoverage: state.mutantCoverage };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

// The names of the failed tests in bun test's output, joined. An error outside any test, such as
// a file that cannot load, gives its first error line.
function failureMessage(output) {
  const names = [...output.matchAll(FAILED_TEST)].map((match) => match[1]);
  if (names.length > 0) return names.join(', ');
  return output.split('\n').find((line) => line.startsWith('error:'))?.trim() ?? 'a test failed';
}

function runBunTest(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const kept = tailKeeper();
    child.stdout.on('data', (chunk) => kept.add(chunk));
    child.stderr.on('data', (chunk) => kept.add(chunk));
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, output: kept.text() }));
  });
}

function createBunTestRunner(injector) {
  return injector.injectClass(BunTestRunner);
}
createBunTestRunner.inject = tokens(commonTokens.injector);

export const strykerPlugins = [declareFactoryPlugin(PluginKind.TestRunner, 'bun-file', createBunTestRunner)];

export const strykerValidationSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  properties: { bunFiles: { type: 'object', properties: { testFiles: { type: 'array', items: { type: 'string' } } }, additionalProperties: false } }
};
