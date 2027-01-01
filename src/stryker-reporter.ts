import { appendFileSync } from 'node:fs';
import { PlanKind } from '@stryker-mutator/api/core';
import { declareClassPlugin, PluginKind } from '@stryker-mutator/api/plugin';
import { leftOutOfSample, NOT_SAMPLED, planEveryTest, shuffleBySeed } from './mutant-order.ts';

// A Stryker reporter plugin that Exhibit loads into each Stryker run (src/mutation.ts, spec 9.5).
// Stryker loads this file, so Exhibit itself never imports it.
//
// It writes one line of JSON for each mutant to the file that EXHIBIT_MUTANTS_FILE names, as soon
// as Stryker knows the mutant's status. When Stryker has tested every mutant, it writes the line
// {"done":true}. Each write is synchronous, so when the time budget runs out and Exhibit kills
// Stryker, the file still holds every mutant that was done: that is the sample of a partial run.
// A file without the done line comes from a run that did not finish.
//
// It also puts the mutants in a random order before Stryker tests them, with the seed that
// EXHIBIT_MUTANT_SEED gives, so that the sample of a partial run is a random sample.
//
// With EXHIBIT_MUTANTS_PER_LINE or EXHIBIT_MUTANT_LIMIT, it then takes a sample: at most that many
// mutants for each line, and at most that many in all, in the random order (leftOutOfSample).
// Stryker does not test the others, and this reporter writes them with the status NotSampled.
//
// With EXHIBIT_EVERY_TEST, each mutant that Stryker tests then runs every test file, not only the
// ones whose own process ran its code (planEveryTest). EXHIBIT_TIMEOUT_FACTOR is Stryker's
// timeoutFactor, for the time limit of the added test files.
const SAMPLE_REASON = 'Exhibit left this mutant out of its sample.';

class ExhibitReporter {
  static inject = [];
  // The test files of the coverage run, as [{ id, timeSpentMs }].
  tests = [];

  // Stryker calls this after its coverage run, before it plans the mutants.
  onDryRunCompleted({ result }) {
    this.tests = (result?.tests ?? []).map((test) => ({ id: test.id, timeSpentMs: test.timeSpentMs }));
  }

  // Stryker calls this after its coverage run, with the list of its plans for the mutants, one for
  // each mutant, in the order of the code. Stryker 9.6 then tests the mutants in the order of this
  // same list, so a shuffle in place here changes the order of the tests. Stryker has no option
  // for the order. Stryker still moves the mutants whose code runs when a file loads (static
  // mutants) to the end, because each of them needs every test file in a new process.
  onMutationTestingPlanReady({ mutantPlans }) {
    const seed = process.env.EXHIBIT_MUTANT_SEED;
    if (seed) shuffleBySeed(mutantPlans, seed);
    const perLine = wholeNumber(process.env.EXHIBIT_MUTANTS_PER_LINE);
    const limit = wholeNumber(process.env.EXHIBIT_MUTANT_LIMIT);
    if (perLine !== null || limit !== null) {
      // Only the mutants that Stryker would test are in the sample. One that has a result already,
      // such as a mutant that Stryker ignores, keeps it.
      const toRun = mutantPlans.filter((plan) => plan.plan === PlanKind.Run);
      const lineOf = (plan) => `${plan.mutant.fileName}:${plan.mutant.location.start.line}`;
      for (const plan of leftOutOfSample(toRun, lineOf, { perLine, limit })) {
        // Stryker reports a plan with an early result as it is, and does not test its mutant.
        plan.plan = PlanKind.EarlyResult;
        plan.mutant = { ...plan.mutant, status: 'Ignored', statusReason: SAMPLE_REASON };
        delete plan.runOptions;
      }
    }
    // After the sample, so that only the mutants that Stryker tests get every test file.
    if (process.env.EXHIBIT_EVERY_TEST === '1') {
      const factor = Number(process.env.EXHIBIT_TIMEOUT_FACTOR) || 1;
      for (const plan of mutantPlans) if (plan.plan === PlanKind.Run) planEveryTest(plan, this.tests, factor);
    }
  }

  onMutantTested(result) {
    write({
      fileName: result.fileName,
      location: result.location,
      mutatorName: result.mutatorName,
      replacement: result.replacement,
      status: result.status === 'Ignored' && result.statusReason === SAMPLE_REASON ? NOT_SAMPLED : result.status
    });
  }

  onMutationTestReportReady() {
    write({ done: true });
  }
}

// A whole number of 1 or more from an env value, or null.
function wholeNumber(text) {
  const value = Number(text);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

function write(line) {
  const file = process.env.EXHIBIT_MUTANTS_FILE;
  if (file) appendFileSync(file, JSON.stringify(line) + '\n');
}

export const strykerPlugins = [declareClassPlugin(PluginKind.Reporter, 'exhibit', ExhibitReporter)];
