#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWindowsCommandLine } from '../lib/launcher.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRAPPER = path.join(ROOT, 'bin', 'freebuff-noads.js');
const IS_WINDOWS = process.platform === 'win32';

function run(command, args) {
  const options = {
    encoding: 'utf8',
    timeout: 60000,
  };
  if (IS_WINDOWS) {
    return spawnSync(buildWindowsCommandLine(command, args), {
      ...options,
      shell: true,
    });
  }
  return spawnSync(command, args, options);
}

function fail(message) {
  console.error(`verify-real: ${message}`);
  process.exit(1);
}

function checkFlag(flag) {
  const direct = run('freebuff', [flag]);
  if (direct.error) fail(`cannot run freebuff: ${direct.error.message}`);
  if (direct.status !== 0) fail(`freebuff ${flag} exited with ${direct.status}`);

  const wrapped = run(process.execPath, [WRAPPER, flag]);
  if (wrapped.error) fail(`cannot run freebuff-noads: ${wrapped.error.message}`);
  if (wrapped.status !== direct.status) {
    fail(`exit code differs for ${flag}: direct=${direct.status}, wrapper=${wrapped.status}`);
  }
  if (wrapped.stdout !== direct.stdout) {
    fail(`stdout differs for ${flag}`);
  }
  if (wrapped.stderr !== '') {
    fail(`wrapper wrote to stderr for ${flag}:\n${wrapped.stderr}`);
  }
  return wrapped.stdout;
}

// A fresh install downloads the binary on the first run and prints progress to stdout.
// Warm up once so the direct and wrapped runs use the same installed binary.
const warmup = run('freebuff', ['--version']);
if (warmup.error) fail(`cannot warm up freebuff: ${warmup.error.message}`);
if (warmup.status !== 0) fail(`freebuff warmup exited with ${warmup.status}`);

const version = checkFlag('--version').trim() || '(unknown)';
checkFlag('--help');
console.log(`real CLI check passed: Freebuff ${version}`);
