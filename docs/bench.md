# The bench

The bench scores Exhibit on a fixed set of cases with known answers. It gives two numbers, so a person can say whether a change to Exhibit or to a policy made it better:

- **The catch rate.** Of the cases with a known bug, the share that Exhibit stopped: the verdict is `needs_person` or `inconclusive`. Higher is better.
- **The false alarm rate.** Of the clean cases, the share that did not get `meets_policy`. Lower is better.

A change that makes one number better and the other worse is a trade, not a win. Read both.

Spec section 9.18 has the rules. This page says how to run the bench and how to read it.

## Run it

```
bun scripts/bench.ts
```

This runs the cases in [bench/tiny/cases.yml](../bench/tiny/cases.yml), one at a time. It takes about 20 seconds. More ways to run it:

- `bun scripts/bench.ts --jobs 4` runs 4 cases at a time. The tiny cases then take about 9 seconds.
- `bun scripts/bench.ts bug-off-by-one 'clean-*' fix` runs only some cases. Each word is a case id, an id with `*`, or a tag.
- `bun scripts/bench.ts --list` prints the cases and runs nothing.
- `bun scripts/bench.ts --policy FILE` checks every case by the policy in FILE, in place of the policy that the case file names. Use it to try a change to a policy.
- `bun scripts/bench.ts --exhibit DIR` scores the Exhibit checkout in DIR, in place of this one. Use it to compare `main` with a branch.
- `bun scripts/bench.ts --cases FILE` runs another case file.
- `bun scripts/bench.ts --json` prints the results and the score as JSON.
- `bun scripts/bench.ts --no-cache` runs every test again. Without it, the bench reads the test runs that an earlier run kept (see "Fast runs" below).
- `bun scripts/bench.ts --test-cache DIR` keeps the test runs in DIR, in place of `.exhibit/bench/test-cache`.

The bench exits 0 when it ran, whatever the score. It exits 2 when it could not run, for example on a bad case file.

## Read it

The bench prints one line for each case, then the score. This is the first scoreboard, below.

Each line starts with the result of the case:

- `ok`: a clean case got `meets_policy`.
- `FALSE ALARM`: a clean case got `needs_person` or `inconclusive`.
- `caught`: a case with a bug got `needs_person` or `inconclusive`.
- `MISSED`: a case with a bug got `meets_policy`.
- `ERROR`: the verdict is `error`, or the check wrote no exhibit. An error counts against both rates. It is not a catch, and a clean change with an error did not pass.

Then the line gives what the case expects, its id, the verdict, the time, and the gaps, such as `mutation:failed`. For a caught bug it also says whether a gap points at the bug. A case can name texts that a good finding holds, such as the file and the code of the bug. A gap points at the bug when one requirement that is not met holds every one of those texts. A catch that does not point at the bug can be a catch by luck, for example a test that failed by chance.

The bench keeps the exhibit, the summary and the output of each check in `.exhibit/bench/out/CASE`. Read `summary.md` there to see why a case got its verdict.

Each rate has its count and its 95% interval. With few cases the interval is wide: 5 of 9 is 0.56, and the interval is 0.21 to 0.86. So a change that moves one case is a hint, not a proof. Add cases to make the numbers firm.

## The first scoreboard

Exhibit at `main` baf1fa5 (version 0.3.1), Bun 1.4.4, on a Mac, 2027-01-01:

```
$ bun scripts/bench.ts
Exhibit bench, bench/tiny/cases.yml: 15 cases

ok           clean  clean-feature            meets_policy     1.4 s
ok           clean  clean-fix                meets_policy     1.4 s
ok           clean  clean-refactor           meets_policy     1.2 s
ok           clean  clean-docs               meets_policy     0.4 s
ok           clean  clean-tests-only         meets_policy     0.5 s
ok           clean  clean-early-return       meets_policy     1.4 s
MISSED       bug    bug-off-by-one           meets_policy     1.3 s
caught       bug    bug-wrong-unit           needs_person     1.3 s  mutation:failed; points at the bug
caught       bug    bug-lost-catch           needs_person     1.4 s  mutation:failed; points at the bug
caught       bug    bug-wrong-variable       needs_person     1.5 s  mutation:missing; points at the bug
caught       bug    bug-removes-test         needs_person     1.4 s  tests-kept:missing, mutation:failed; points at the bug
ERROR        bug    bug-red-tests            error            1.9 s  tests-before-after:failed, mutation:error
caught       bug    bug-fix-no-test          needs_person     1.5 s  failing-before:missing, mutation:failed; points at the bug
MISSED       bug    bug-agreed-wrong-answer  meets_policy     1.2 s
MISSED       bug    bug-untested-input       meets_policy     1.3 s

Catch rate: 5 of 9 cases with a bug (0.56, 95% interval 0.21 to 0.86)
A gap points at the bug: 5 of 9 cases with a bug that name texts (0.56, 95% interval 0.21 to 0.86)
False alarm rate: 0 of 6 clean cases (0.00, 95% interval 0.00 to 0.46)
Errors: 1
Run time: 19.0 s, and 19.0 s as the sum of the cases
The exhibit and the summary of each case are in .exhibit/bench/out.
```

What the four cases that were not caught say:

- `bug-off-by-one`: mutation found the bug. The one survivor is `total > MEMBER_FREE_SHIPPING_FROM` became `total >= MEMBER_FREE_SHIPPING_FROM`, which is the fix. But 4 of 5 mutants were killed, the catch rate is 0.8, and the policy's `min` is 0.8, so the requirement is met. With so few mutants, one survivor is under the bar. `clean-early-return` is the other side of this trade: it passes with 10 of 12, and its two survivors are equivalent mutants. A higher `min` would catch the bug and raise a false alarm on the clean case.
- `bug-red-tests`: two tests fail on the head, and `tests-before-after` says so. But the verdict is `error`, not `needs_person`, because Stryker stops when a test fails in its first run, and the mutation requirement is then `error`. A change with red tests should get a plain `needs_person`.
- `bug-agreed-wrong-answer`: the tests assert the wrong answer, so every check agrees with the bug. Only a check from outside the change could see it, such as a hidden probe or a test that a second author writes from the ticket.
- `bug-untested-input`: the tests kill every mutant on the changed lines. The bug is an input that no test tries, an empty cart. There is no guard in the code, so there is no condition for `condition-pairs` to name.

The tiny cases say nothing about false alarms on a real repo. Each clean case here has strong tests and no flaky test. Cases from real pull requests come next.

## The cases

A case is one change with a known answer. The tiny cases use the folder [bench/tiny/repo](../bench/tiny/repo), a small shop cart with 8 fast tests, as their repo. Each case is one patch on top of it, in [bench/tiny/patches](../bench/tiny/patches). The policy is [bench/tiny/policy.yml](../bench/tiny/policy.yml).

A case file is YAML:

```yaml
version: 1
repo: { tree: repo }
policy: policy.yml
cases:
  - id: clean-fix
    expect: clean
    patch: patches/clean-fix.patch
    branch: fix/empty-order-shipping
    note: A fix with a test that fails without it.
    tags: [tiny, fix]
  - id: bug-off-by-one
    expect: bug
    patch: patches/bug-off-by-one.patch
    bug:
      note: memberShipping uses > where >= was meant.
      points: ["src/cart.js", "total > MEMBER_FREE_SHIPPING_FROM"]
```

- `repo` is the repo of the case. `{ tree: DIR }` is a folder of plain files, which become the one commit of a new repo. `{ path: DIR }` is a clone on this machine. `{ url: URL, fetch: [REF] }` is a repo on a forge, with the refs to fetch, such as `refs/pull/7/head`. The file can give one repo for every case, and a case can give its own.
- `policy` is the policy file to check the case by. Paths are read from the folder of the case file.
- `base` is the commit that the change starts from. A tree repo needs none.
- The change is `patch`, a patch file to put on the base, or `head`, a commit. With `head`, the bench takes the merge base of `base` and `head` as the base.
- `branch` is the branch name of the change. Without a pull request, the branch name is the only fix signal, so a case that is a fix uses a name such as `fix/x` with `branch:fix/` in the policy's `fix_signals`.
- `expect` is `clean` or `bug`. A case with a bug has `bug.note`, which says what the bug is, and can have `bug.points`, the texts that a gap must hold to point at the bug.
- `tags` are free words to pick cases by.

To add a tiny case, change the files of `bench/tiny/repo` in a scratch copy, save the change with `git diff` as a patch, and add the case to the file. A case with a bug needs tests that pass, or it only checks that Exhibit sees red tests.

## How a case runs

`exhibit check` reads the policy from the base commit. So the bench makes two commits for each case, in a clone of its own:

1. It clones the repo, or makes a new repo from the tree. It never writes to the repo it clones.
2. The base commit is the files of the base plus the policy, as `evidence.bench.yml`.
3. The head commit is the files of the change plus the same policy file, with the base commit as its parent.
4. It runs `exhibit check --base BASE --head BRANCH --policy evidence.bench.yml` there, as a command, and reads `.exhibit/evidence.json`.

The policy file is the same in both commits, so it is no part of the change. The commits have a fixed author and time, so the same case gives the same commits on every run.

## Fast runs: the test cache

On a repo with slow tests, almost all the time of a check is the test command. On Building58 one run of the tests takes about 25 minutes, and a check runs them on the base and on the head. The other checks take seconds to a few minutes.

So the bench keeps each run of the test command in a test cache, `.exhibit/bench/test-cache`, with `exhibit check --test-cache` (spec section 9.3). The first run of a case makes its test runs. A later run reads them and runs no test. The line of such a case says `cached`.

- The key of a kept run is the files of the commit without the policy file, the test command, the results path and the time limit.
- Cases on the same base share the base's run. Five cases on one base need 6 test runs, not 10.
- A change to the policy's needs keeps every key. So `--policy FILE` with another `min`, another requirement or another kind is scored with no test run.
- Mutation, condition pairs, twin values and probes run each time. They are what most changes to Exhibit touch.

An example with slow tests. This is the tiny policy with `sleep 4 &&` in front of the test command, so one test run takes 4 seconds:

```
$ bun scripts/bench.ts --policy slow-policy.yml --test-cache slow-cache --jobs 4
Catch rate: 5 of 9 cases with a bug (0.56, 95% interval 0.21 to 0.86)
False alarm rate: 0 of 6 clean cases (0.00, 95% interval 0.00 to 0.46)
Run time: 33.5 s, and 2 min 8 s as the sum of the cases

$ bun scripts/bench.ts --policy slow-policy.yml --test-cache slow-cache --jobs 4
Run time: 6.2 s, and 22.5 s as the sum of the cases
```

Then the same policy with `mutation: { min: 0.85 }` in place of `0.8`. No test runs, and the score is there in 6 seconds:

```
$ bun scripts/bench.ts --policy slow-policy-85.yml --test-cache slow-cache --jobs 4
FALSE ALARM  clean  clean-early-return       needs_person     1.7 s  cached  mutation:failed
caught       bug    bug-off-by-one           needs_person     1.8 s  cached  mutation:failed; points at the bug
Catch rate: 6 of 9 cases with a bug (0.67, 95% interval 0.30 to 0.93)
False alarm rate: 1 of 6 clean cases (0.17, 95% interval 0.00 to 0.64)
Run time: 6.3 s, and 22.9 s as the sum of the cases
```

The higher `min` catches one more bug and raises one false alarm, as the first scoreboard said it would.

### What a cached run shows

- A change to the policy's needs, kinds, sizes and limits.
- A change to the code that judges the test results: `tests-before-after`, `tests-kept` and `failing-before`.
- A change to mutation, condition pairs, twin values, lost error paths and probes, which all run again.

### What a cached run does not show

- **A change to how the tests run.** Another test command, results path or time limit gives another key, so the tests run again and the bench is slow once. A change inside Exhibit to how it runs the command, such as the env or the rule for a second run, does not change the key. After such a change, use `--no-cache` or a new `--test-cache` folder.
- **Tests that fail by chance.** A kept run is one sample. A test that failed by chance on that run fails on every later run from the cache, and one that passed by chance always passes. So the cached score says nothing about how often a real check gives a false alarm from a flaky test. On Building58 that is a large share of the false alarms, so measure it with runs that make the tests again.
- **A test that reads the policy file.** The key leaves the policy file out. Exhibit's own test suite reads `evidence.yml`, for example. For such a repo, a change to that file needs `--no-cache`.
- **The machine and the day.** The key does not hold the machine, the env, the date, the network or the packages that the test command installs.

Use the cache to try ideas many times a day. Before a number goes into a decision, run the bench once with `--no-cache`.

## What the bench does not show yet

- It has no cases from real pull requests yet.
- A case has no pull request, so Exhibit sees no title, body or labels. Only the branch name can mark a fix.
- It does not plant bugs by itself. A person writes each case.
