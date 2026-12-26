import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CREDENTIALS, commandEnv, runInGroup, runProbe } from '../src/probe.ts';

// A worktree folder for the probe to run in, and an output folder, both removed after the test.
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'exhibit-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktree = join(dir, 'worktree');
  mkdirSync(worktree);
  return { dir, worktree, outDir: join(dir, 'out', 'probes', 'p'), outPath: '.exhibit/probes/p' };
}

const probe = (fields) => ({ name: 'p', artifacts: [], ...fields });

test('a probe that exits 0 and writes its artifacts is met, and its output and artifacts are kept', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'echo hello; mkdir -p logs && echo done > logs/run.log', artifacts: ['logs/run.log'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'met');
  assert.deepEqual(result.details, {
    exit_code: 0,
    timed_out: false,
    timeout_seconds: 10,
    output: '.exhibit/probes/p/output.log',
    artifacts: [{ path: 'logs/run.log', copy: '.exhibit/probes/p/artifacts/logs/run.log' }],
    missing_artifacts: []
  });
  assert.equal(readFileSync(join(where.outDir, 'output.log'), 'utf8'), 'hello\n');
  assert.equal(readFileSync(join(where.outDir, 'artifacts', 'logs', 'run.log'), 'utf8'), 'done\n');
});

test('a probe that exits 1 is failed, and how_to_fix gives the exit code and the output file', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'echo broken >&2; exit 1' }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'failed');
  assert.equal(result.details.exit_code, 1);
  assert.match(result.how_to_fix, /exited with code 1/);
  assert.match(result.how_to_fix, /\.exhibit\/probes\/p\/output\.log/);
  assert.equal(readFileSync(join(where.outDir, 'output.log'), 'utf8'), 'broken\n');
});

test('a probe that exits 0 but does not write an artifact is failed, and the gap names it', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'echo one > one.log', artifacts: ['one.log', 'shots/home.png'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.details.missing_artifacts, ['shots/home.png']);
  assert.match(result.how_to_fix, /did not write the artifact shots\/home\.png/);
  // The artifact it did write is still kept, to help find the cause.
  assert.ok(existsSync(join(where.outDir, 'artifacts', 'one.log')));
});

test('an artifact path outside the worktree counts as missing', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'echo x > ../outside.log', artifacts: ['../outside.log'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.details.missing_artifacts, ['../outside.log']);
});

test('a folder artifact does not copy a symbolic link that leads outside the worktree', async (t) => {
  const where = setup(t);
  const secret = join(where.dir, 'secret.txt');
  writeFileSync(secret, 'TOP-SECRET\n');
  const run = `mkdir -p rep && echo fine > rep/ok.txt && ln -s '${secret}' rep/leak && ln -s ok.txt rep/same`;
  const result = await runProbe(probe({ run, artifacts: ['rep'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'met');
  const copy = join(where.outDir, 'artifacts', 'rep');
  assert.equal(readFileSync(join(copy, 'ok.txt'), 'utf8'), 'fine\n');
  // A link to a file inside the worktree is copied as that file.
  assert.equal(readFileSync(join(copy, 'same'), 'utf8'), 'fine\n');
  assert.equal(existsSync(join(copy, 'leak')), false);
});

// Lists the files and folders under `dir`, as paths relative to it, without following links.
function listTree(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix + entry.name;
    return entry.isDirectory() ? [path, ...listTree(join(dir, entry.name), `${path}/`)] : [path];
  }).sort();
}

test('a folder artifact leaves out a symbolic link to its parent folder, and the probe is met', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'mkdir -p rep && echo a > rep/a && ln -s .. rep/up', artifacts: ['rep'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'met');
  const copy = join(where.outDir, 'artifacts', 'rep');
  assert.deepEqual(listTree(copy), ['a']);
  assert.equal(readFileSync(join(copy, 'a'), 'utf8'), 'a\n');
});

test('a folder artifact leaves out a symbolic link that leads nowhere', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'mkdir -p rep && echo a > rep/a && ln -s nowhere rep/dead', artifacts: ['rep'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'met');
  assert.deepEqual(listTree(join(where.outDir, 'artifacts', 'rep')), ['a']);
});

test('a folder artifact leaves out a symbolic link to the worktree root', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'mkdir -p rep/sub && echo a > rep/a && ln -s "$PWD" rep/sub/root', artifacts: ['rep'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'met');
  assert.deepEqual(listTree(join(where.outDir, 'artifacts', 'rep')), ['a', 'sub']);
});

test('a folder artifact leaves out two links that point at each other folder, but keeps the folders', async (t) => {
  const where = setup(t);
  // rep/a/to-b leads to rep/b, and rep/b/to-a leads back to rep/a. Each folder is copied once,
  // through the link, and the link that would go back into a folder on the way is left out.
  const run = 'mkdir -p rep/a rep/b && echo 1 > rep/a/one && echo 2 > rep/b/two && ln -s ../b rep/a/to-b && ln -s ../a rep/b/to-a';
  const result = await runProbe(probe({ run, artifacts: ['rep'] }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'met');
  assert.deepEqual(listTree(join(where.outDir, 'artifacts', 'rep')), [
    'a', 'a/one', 'a/to-b', 'a/to-b/two',
    'b', 'b/to-a', 'b/to-a/one', 'b/two'
  ]);
});

test('a probe that runs past the time limit is failed, and the gap says it timed out', async (t) => {
  const where = setup(t);
  const started = Date.now();
  const result = await runProbe(probe({ run: 'sleep 30' }), { ...where, timeoutSeconds: 0.5 });
  assert.ok(Date.now() - started < 10_000, 'it did not wait for the sleep');
  assert.equal(result.status, 'failed');
  assert.equal(result.details.timed_out, true);
  assert.match(result.how_to_fix, /timed out/);
});

test('a probe that times out leaves no process running', async (t) => {
  const where = setup(t);
  const pidFile = join(where.dir, 'child.pid');
  // The shell starts a child in the background and waits. Both must be gone after the time limit.
  const result = await runProbe(probe({ run: `sleep 30 & echo $! > '${pidFile}'; wait` }), { ...where, timeoutSeconds: 0.5 });
  assert.equal(result.details.timed_out, true);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  assert.equal(await gone(pid), true, `process ${pid} is still running`);
});

test('a time-out is failed, not an error, when macOS answers EPERM for a group of zombies', async (t) => {
  // On macOS, kill on a process group that holds only zombies fails with EPERM, not ESRCH. That
  // happens now and then when the second kill comes right after the time limit's kill. This stub
  // does the real kill, then throws EPERM, so the race happens on every run.
  const realKill = process.kill;
  process.kill = (pid, signal) => {
    if (pid >= 0) return realKill.call(process, pid, signal);
    try {
      realKill.call(process, pid, signal);
    } catch {
      // The real kill may find nothing, which is what the stub stands for.
    }
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  };
  t.after(() => { process.kill = realKill; });
  const where = setup(t);
  const result = await runProbe(probe({ run: 'sleep 30 & sleep 30 & wait' }), { ...where, timeoutSeconds: 0.2 });
  assert.equal(result.status, 'failed');
  assert.equal(result.details.timed_out, true);
});

// stopAllGroups sets state that lasts for the whole process, so this test runs it in a process of
// its own. runInGroup first opens the log file, and only then starts the command. A stop that
// comes while the file opens must still keep the command from running. It must also close the
// log file: Bun ends the process when it collects a file handle that is still open, so the script
// asks for a full collection before it exits.
test('stopAllGroups during the log file open keeps the command from starting, and closes the log file', (t) => {
  const { dir } = setup(t);
  const marker = join(dir, 'ran');
  const probeModule = fileURLToPath(new URL('../src/probe.ts', import.meta.url));
  const script = `
    import { runInGroup, stopAllGroups } from ${JSON.stringify(probeModule)};
    runInGroup('echo ran > ' + ${JSON.stringify(marker)}, { cwd: ${JSON.stringify(dir)}, logFile: ${JSON.stringify(join(dir, 'output.log'))}, timeoutMs: 10000 });
    stopAllGroups();
    setTimeout(() => { Bun.gc(true); setTimeout(() => process.exit(0), 100); }, 400);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script]);
  assert.equal(existsSync(marker), false);
});

test('a hidden probe keeps no output and no artifacts', async (t) => {
  const where = setup(t);
  const result = await runProbe(probe({ run: 'echo secret-$((40 + 2)); echo x > a.log; exit 1', artifacts: ['a.log'], hidden: true }), { ...where, timeoutSeconds: 10 });
  assert.equal(result.status, 'failed');
  assert.equal(existsSync(where.outDir), false);
  assert.equal('output' in result.details, false);
  assert.equal('artifacts' in result.details, false);
  // The command prints secret-42. That output is nowhere in the result.
  assert.doesNotMatch(JSON.stringify(result), /secret-42/);
  assert.match(result.how_to_fix, /hidden check/);
});

// Spec 9.6: each probe gets a fresh folder of its own as TMPDIR, TMP, TEMP and HOME, and Exhibit
// removes it after the probe. So a hidden probe's file there cannot reach a later probe that is
// not hidden, through its artifact or through its output.log.
test('a later probe does not see the files a hidden probe wrote to $TMPDIR or $HOME', async (t) => {
  const where = setup(t);
  const env = { PATH: process.env.PATH, TMPDIR: join(where.dir, 'shared-tmp'), HOME: join(where.dir, 'shared-home') };
  mkdirSync(env.TMPDIR);
  mkdirSync(env.HOME);
  const hidden = await runProbe(
    probe({ name: 'h', run: 'echo secret-from-hidden > "$TMPDIR/shared.txt" && echo secret-from-hidden > "$HOME/shared.txt"', hidden: true }),
    { ...where, outDir: join(where.dir, 'out', 'probes', 'h'), outPath: '.exhibit/probes/h', timeoutSeconds: 10, env }
  );
  assert.equal(hidden.status, 'met');
  const visible = await runProbe(
    probe({ run: 'cat "$TMPDIR/shared.txt" "$HOME/shared.txt"; cat "$TMPDIR/shared.txt" "$HOME/shared.txt" > out.txt; true', artifacts: ['out.txt'] }),
    { ...where, timeoutSeconds: 10, env }
  );
  assert.equal(visible.status, 'met');
  assert.doesNotMatch(readFileSync(join(where.outDir, 'artifacts', 'out.txt'), 'utf8'), /secret-from-hidden/);
  assert.doesNotMatch(readFileSync(join(where.outDir, 'output.log'), 'utf8'), /secret-from-hidden/);
  // The run's own TMPDIR and HOME stay empty: the probe wrote to its own folder.
  assert.deepEqual(readdirSync(env.TMPDIR), []);
  assert.deepEqual(readdirSync(env.HOME), []);
});

test('a probe gets one fresh folder as TMPDIR, TMP, TEMP and HOME, and Exhibit removes it after the probe', async (t) => {
  const where = setup(t);
  const env = { PATH: process.env.PATH, TMPDIR: '/run-tmp', HOME: '/run-home', MARK: 'kept' };
  const run = 'echo "$TMPDIR" > dirs.txt; echo "$TMP" >> dirs.txt; echo "$TEMP" >> dirs.txt; echo "$HOME" >> dirs.txt; echo "$MARK" >> dirs.txt; ls -A "$HOME" >> dirs.txt; touch "$HOME/left-behind"';
  const result = await runProbe(probe({ run, artifacts: ['dirs.txt'] }), { ...where, timeoutSeconds: 10, env });
  assert.equal(result.status, 'met');
  const [tmp, tmpAlias, temp, home, mark, ...listed] = readFileSync(join(where.worktree, 'dirs.txt'), 'utf8').trim().split('\n');
  assert.equal(tmpAlias, tmp);
  assert.equal(temp, tmp);
  assert.equal(home, tmp);
  assert.equal(mark, 'kept');
  // The folder was empty when the probe started.
  assert.deepEqual(listed, []);
  assert.notEqual(tmp, '/run-tmp');
  assert.equal(existsSync(tmp), false);
  // The caller's env is not changed.
  assert.deepEqual(env, { PATH: process.env.PATH, TMPDIR: '/run-tmp', HOME: '/run-home', MARK: 'kept' });
});

test('Exhibit removes the probe folder after a probe that fails or times out', async (t) => {
  const where = setup(t);
  for (const [run, timeoutSeconds] of [['echo "$HOME" > home.txt; exit 3', 10], ['echo "$HOME" > home.txt; sleep 30', 1]]) {
    const result = await runProbe(probe({ run }), { ...where, timeoutSeconds, env: { PATH: process.env.PATH } });
    assert.equal(result.status, 'failed');
    const home = readFileSync(join(where.worktree, 'home.txt'), 'utf8').trim();
    assert.notEqual(home, '');
    assert.equal(existsSync(home), false);
  }
});

test('Exhibit removes the probe folder when the probe left a folder in it that it may not write to', async (t) => {
  const where = setup(t);
  // Go leaves its module cache like this: folders with no write right.
  const run = 'echo "$HOME" > home.txt; mkdir -p "$HOME/cache/mod" && touch "$HOME/cache/mod/f" && chmod 500 "$HOME/cache/mod" "$HOME/cache"';
  const result = await runProbe(probe({ run }), { ...where, timeoutSeconds: 10, env: { PATH: process.env.PATH } });
  assert.equal(result.status, 'met');
  assert.equal(existsSync(readFileSync(join(where.worktree, 'home.txt'), 'utf8').trim()), false);
});

// True when no process has this pid, within 2 seconds. A killed process can take a moment to be
// reaped by its new parent.
async function gone(pid) {
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

// runInGroup is the one place where probes, test runs and mutation runs start, so it is the one
// place that drops NODE_TEST_CONTEXT. It does so for a shell command, as a probe, the test command
// and mutation_setup run, and for a program with args, as the Stryker run starts.
for (const [form, command, args] of [
  ['a shell command', 'echo "mark=${MARK-unset} context=${NODE_TEST_CONTEXT-unset}"', null],
  ['a program with args', '/bin/sh', ['-c', 'echo "mark=${MARK-unset} context=${NODE_TEST_CONTEXT-unset}"']]
]) {
  test(`runInGroup drops NODE_TEST_CONTEXT from the env of ${form}, and keeps the rest`, async (t) => {
    const where = setup(t);
    const logFile = join(where.dir, 'run.log');
    const env = { PATH: process.env.PATH, MARK: 'kept', NODE_TEST_CONTEXT: 'child-v8' };
    const outcome = await runInGroup(command, { cwd: where.worktree, logFile, timeoutMs: 10000, env, args });
    assert.equal(outcome.code, 0);
    assert.equal(readFileSync(logFile, 'utf8'), 'mark=kept context=unset\n');
    // The caller's env is not changed.
    assert.equal(env.NODE_TEST_CONTEXT, 'child-v8');
  });
}

// The command runs code from the change. A test in a PR could read a token from its env and send
// it out, so runInGroup gives it none of the credentials that Exhibit or the gh CLI reads.
for (const [form, command, args] of [
  ['a shell command', 'echo "mark=${MARK-unset} github=${GITHUB_TOKEN-unset} gh=${GH_TOKEN-unset} jira=${JIRA_API_TOKEN-unset} email=${JIRA_EMAIL-unset} claude=${ANTHROPIC_API_KEY-unset}"', null],
  ['a program with args', '/bin/sh', ['-c', 'echo "mark=${MARK-unset} github=${GITHUB_TOKEN-unset} gh=${GH_TOKEN-unset} jira=${JIRA_API_TOKEN-unset} email=${JIRA_EMAIL-unset} claude=${ANTHROPIC_API_KEY-unset}"']]
]) {
  test(`runInGroup drops the credentials from the env of ${form}, and keeps the rest`, async (t) => {
    const where = setup(t);
    const logFile = join(where.dir, 'run.log');
    const env = { PATH: process.env.PATH, MARK: 'kept', GITHUB_TOKEN: 'g', GH_TOKEN: 'h', JIRA_API_TOKEN: 'j', JIRA_EMAIL: 'e', ANTHROPIC_API_KEY: 'a' };
    const outcome = await runInGroup(command, { cwd: where.worktree, logFile, timeoutMs: 10000, env, args });
    assert.equal(outcome.code, 0);
    assert.equal(readFileSync(logFile, 'utf8'), 'mark=kept github=unset gh=unset jira=unset email=unset claude=unset\n');
    // The caller's env is not changed: Exhibit still reads its own tokens from it.
    assert.equal(env.GITHUB_TOKEN, 'g');
  });
}

test('commandEnv drops every name in CREDENTIALS and NODE_TEST_CONTEXT, and keeps a name that only looks like one', () => {
  const env = { ...Object.fromEntries(CREDENTIALS.map((name) => [name, 'x'])), NODE_TEST_CONTEXT: 'child-v8', MY_APP_TOKEN: 'kept', PATH: '/bin' };
  assert.deepEqual(commandEnv(env), { MY_APP_TOKEN: 'kept', PATH: '/bin' });
});
