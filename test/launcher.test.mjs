import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildChildEnv,
  buildWindowsCommandLine,
  quoteWindowsArg,
  resolveFreebuff,
  preparePreload,
  run,
} from '../lib/launcher.js';

const IS_WINDOWS = process.platform === 'win32';

function tempDir(prefix = 'freebuff-noads-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content);
  fs.chmodSync(filePath, 0o755);
}

test('buildChildEnv appends the preload and keeps user options', () => {
  const original = { PATH: '/usr/bin', BUN_OPTIONS: '--smol', KEEP: '1' };
  const preloadPath = '/opt/freebuff-noads/lib/preload.cjs';
  const { env, append } = buildChildEnv(original, preloadPath);

  assert.equal(append, `--preload=${preloadPath}`);
  assert.equal(env.BUN_OPTIONS, `--smol --preload=${preloadPath}`);
  assert.equal(env.FREEBUFF_NOADS_ACTIVE, '1');
  assert.equal(env.FREEBUFF_NOADS_PRELOAD, preloadPath);
  assert.equal(env.FREEBUFF_NOADS_BUN_APPEND, append);
  assert.equal(env.KEEP, '1');
  assert.equal(original.BUN_OPTIONS, '--smol');
});

test('buildChildEnv works with no existing BUN_OPTIONS', () => {
  const preloadPath = '/opt/freebuff-noads/lib/preload.cjs';
  const { env } = buildChildEnv({}, preloadPath);
  assert.equal(env.BUN_OPTIONS, `--preload=${preloadPath}`);
});

test('buildChildEnv uses the equals form for Bun compatibility', () => {
  const preloadPath = '/opt/freebuff-noads/lib/preload.cjs';
  const { env, append } = buildChildEnv({ BUN_OPTIONS: '--smol' }, preloadPath);
  assert.equal(append.includes(' '), false);
  assert.equal(env.BUN_OPTIONS, `--smol --preload=${preloadPath}`);
});

test('quoteWindowsArg and buildWindowsCommandLine quote arguments safely', () => {
  assert.equal(quoteWindowsArg('plain'), 'plain');
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('a b'), '"a b"');
  assert.equal(quoteWindowsArg('a"b'), '"a\\"b"');
  assert.equal(quoteWindowsArg('C:\\dir name\\'), '"C:\\dir name\\\\"');
  assert.equal(
    buildWindowsCommandLine('C:\\Program Files\\freebuff.cmd', ['--cwd', 'a b']),
    '"C:\\Program Files\\freebuff.cmd" --cwd "a b"',
  );
});

test('resolveFreebuff finds Freebuff on PATH', { skip: IS_WINDOWS }, (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'freebuff');
  writeExecutable(fake, '#!/bin/sh\nexit 0\n');

  const result = resolveFreebuff({
    env: { PATH: dir },
    platform: 'linux',
    wrapperPath: path.join(dir, 'freebuff-noads.js'),
  });
  assert.equal(fs.realpathSync(result.command), fs.realpathSync(fake));
});

test('resolveFreebuff uses FREEBUFF_BIN over PATH', { skip: IS_WINDOWS }, (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'custom-freebuff');
  writeExecutable(fake, '#!/bin/sh\nexit 0\n');

  const result = resolveFreebuff({
    env: { PATH: path.join(dir, 'missing'), FREEBUFF_BIN: fake },
    platform: 'linux',
    wrapperPath: path.join(dir, 'freebuff-noads.js'),
  });
  assert.equal(fs.realpathSync(result.command), fs.realpathSync(fake));
});

test('resolveFreebuff reports a missing CLI with code 127', { skip: IS_WINDOWS }, (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(
    () =>
      resolveFreebuff({
        env: { PATH: dir },
        platform: 'linux',
        wrapperPath: path.join(dir, 'freebuff-noads.js'),
      }),
    (error) => error.exitCode === 127 && /Freebuff CLI not found/.test(error.message),
  );
});

test('resolveFreebuff rejects a bad FREEBUFF_BIN', () => {
  assert.throws(
    () =>
      resolveFreebuff({
        env: { FREEBUFF_BIN: '' },
        platform: 'linux',
        wrapperPath: '/tmp/freebuff-noads.js',
      }),
    (error) => error.exitCode === 2 && /FREEBUFF_BIN is empty/.test(error.message),
  );
});

test('resolveFreebuff refuses to start itself', { skip: IS_WINDOWS }, (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'freebuff');
  writeExecutable(fake, '#!/bin/sh\nexit 0\n');

  assert.throws(
    () =>
      resolveFreebuff({
        env: { PATH: dir, FREEBUFF_BIN: fake },
        platform: 'linux',
        wrapperPath: fake,
      }),
    (error) => error.exitCode === 2 && /Refusing to start freebuff-noads from itself/.test(error.message),
  );
});

test('preparePreload copies a preload path with spaces', { skip: IS_WINDOWS }, (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spacedDir = path.join(root, 'source dir');
  fs.mkdirSync(spacedDir);
  const source = path.join(spacedDir, 'preload.cjs');
  fs.writeFileSync(source, '// test preload\n');

  const prepared = preparePreload(source);
  assert.equal(/\s/.test(prepared.path), false);
  assert.equal(fs.readFileSync(prepared.path, 'utf8'), '// test preload\n');
  assert.notEqual(prepared.path, source);

  prepared.cleanup();
  assert.equal(fs.existsSync(prepared.path), false);
  assert.equal(fs.existsSync(source), true);
});

test('preparePreload leaves a path without spaces unchanged', { skip: IS_WINDOWS }, (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'preload.cjs');
  fs.writeFileSync(source, '// test preload\n');

  const prepared = preparePreload(source);
  assert.equal(prepared.path, source);
  prepared.cleanup();
  assert.equal(fs.existsSync(source), true);
});

test('run forwards arguments, cwd, env, and exit code', { skip: IS_WINDOWS }, async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'freebuff');
  writeExecutable(
    fake,
    `#!/bin/sh
{
  printf 'cwd=%s\\n' "$PWD"
  printf 'bun=%s\\n' "$BUN_OPTIONS"
  printf 'active=%s\\n' "$FREEBUFF_NOADS_ACTIVE"
  printf 'preload=%s\\n' "$FREEBUFF_NOADS_PRELOAD"
  printf 'append=%s\\n' "$FREEBUFF_NOADS_BUN_APPEND"
  printf 'preload_exists=%s\\n' "$([ -f "$FREEBUFF_NOADS_PRELOAD" ] && echo yes || echo no)"
  printf 'keep=%s\\n' "$KEEP_ME"
  for arg in "$@"; do printf 'arg=%s\\n' "$arg"; done
} > "$FAKE_OUT"
exit "\${FAKE_EXIT:-0}"
`,
  );
  const workDir = path.join(dir, 'work dir');
  fs.mkdirSync(workDir);
  const outFile = path.join(dir, 'out.txt');
  const env = {
    ...process.env,
    PATH: `${dir}${path.delimiter}${process.env.PATH || ''}`,
    FREEBUFF_BIN: fake,
    FAKE_OUT: outFile,
    FAKE_EXIT: '7',
    BUN_OPTIONS: '--smol',
    KEEP_ME: 'yes',
  };
  delete env.FREEBUFF_NOADS_ACTIVE;
  delete env.FREEBUFF_NOADS_PRELOAD;
  delete env.FREEBUFF_NOADS_BUN_APPEND;

  const code = await run(['--version', '--cwd', 'a b'], env, {
    cwd: workDir,
    wrapperPath: path.join(dir, 'wrapper.js'),
    platform: process.platform,
  });
  assert.equal(code, 7);

  const lines = fs.readFileSync(outFile, 'utf8').trim().split('\n');
  const values = new Map(
    lines
      .filter((line) => !line.startsWith('arg='))
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
  const args = lines.filter((line) => line.startsWith('arg=')).map((line) => line.slice(4));
  const preloadPath = values.get('preload');

  assert.deepEqual(args, ['--version', '--cwd', 'a b']);
  assert.equal(fs.realpathSync(values.get('cwd')), fs.realpathSync(workDir));
  assert.equal(values.get('bun'), `--smol --preload=${preloadPath}`);
  assert.equal(values.get('append'), `--preload=${preloadPath}`);
  assert.equal(/\s/.test(preloadPath), false);
  assert.equal(values.get('active'), '1');
  assert.equal(values.get('preload_exists'), 'yes');
  assert.equal(values.get('keep'), 'yes');
  assert.equal(env.BUN_OPTIONS, '--smol');
  assert.equal(env.FREEBUFF_NOADS_ACTIVE, undefined);
});

test('run forwards SIGHUP and returns a signal exit code', { skip: IS_WINDOWS }, async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'freebuff');
  const pidFile = path.join(dir, 'child.pid');
  writeExecutable(fake, `#!/bin/sh\nprintf '%s\\n' "$$" > "$FAKE_PIDFILE"\nexec sleep 10\n`);
  const env = {
    ...process.env,
    FREEBUFF_BIN: fake,
    FAKE_PIDFILE: pidFile,
  };
  delete env.FREEBUFF_NOADS_ACTIVE;
  delete env.FREEBUFF_NOADS_PRELOAD;
  delete env.FREEBUFF_NOADS_BUN_APPEND;

  const before = process.listenerCount('SIGHUP');
  const promise = run([], env, {
    cwd: dir,
    wrapperPath: path.join(dir, 'wrapper.js'),
    platform: process.platform,
  });

  try {
    const start = Date.now();
    while (!fs.existsSync(pidFile) && Date.now() - start < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.existsSync(pidFile), true, 'fake Freebuff did not start');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(process.emit('SIGHUP'), true);
    const code = await promise;
    assert.equal(code, 128 + os.constants.signals.SIGHUP);
    assert.equal(process.listenerCount('SIGHUP'), before);
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
    }
  }
});
