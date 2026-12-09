// The flags that Exhibit gives each Bun process that it starts in a repo under test: Stryker, its
// test processes, and the test runs of condition pairs and twin values.
//
// --no-install: Bun installs a missing package from the network when the folder of a run has no
// node_modules, as in a repo with no dependencies. Stryker looks for optional packages when it
// ends, so with a fresh home folder Bun started to download test runners that nobody uses, and
// Stryker hung until the time budget ran out. Exhibit never downloads a package during a run.
export const BUN_FLAGS = ['--no-install'];
