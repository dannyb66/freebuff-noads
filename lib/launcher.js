import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PRELOAD_SOURCE = path.resolve(MODULE_DIR, 'preload.cjs');

function makeError(message, exitCode = 1) {
  const error = new Error(message);
  error.exitCode = exitCode;
  return error;
}

function envValue(env, name, platform = process.platform) {
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (platform !== 'win32') return undefined;
  const key = Object.keys(env).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function isRunnableFile(filePath, platform) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsCandidateNames(command, env, platform) {
  const exts = String(envValue(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean);
  if (path.extname(command)) return [command];
  const names = new Set();
  for (const ext of exts) names.add(`${command}${ext.toLowerCase()}`);
  for (const ext of exts) names.add(`${command}${ext.toUpperCase()}`);
  names.add(command);
  return [...names];
}

function findOnPath(command, env, platform) {
  const hasSeparator = command.includes('/') || command.includes('\\') || path.isAbsolute(command);
  if (hasSeparator) {
    const names = platform === 'win32' ? windowsCandidateNames(command, env, platform) : [command];
    return names.find((candidate) => isRunnableFile(candidate, platform)) || null;
  }

  const pathValue = String(envValue(env, 'PATH', platform) || '');
  const delimiter = platform === 'win32' ? ';' : ':';
  const dirs = pathValue.split(delimiter).filter(Boolean);
  const names = platform === 'win32' ? windowsCandidateNames(command, env, platform) : [command];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isRunnableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function realPathOrNull(value) {
  if (!value) return null;
  try {
    return fs.realpathSync(value);
  } catch {
    return null;
  }
}

export function resolveFreebuff({
  env = process.env,
  platform = process.platform,
  wrapperPath = process.argv[1],
} = {}) {
  const configured = envValue(env, 'FREEBUFF_BIN', platform);
  let command;

  if (configured !== undefined) {
    const value = String(configured).trim();
    if (!value) throw makeError('FREEBUFF_BIN is empty.', 2);
    command = findOnPath(value, env, platform);
    if (!command) {
      throw makeError(`FREEBUFF_BIN does not point to a runnable file: ${value}`, 127);
    }
  } else {
    command = findOnPath('freebuff', env, platform);
    if (!command) {
      throw makeError(
        'Freebuff CLI not found. Install it with `npm install -g freebuff`, or set FREEBUFF_BIN to its path.',
        127,
      );
    }
  }

  const targetReal = realPathOrNull(command);
  const wrapperReal = realPathOrNull(wrapperPath);
  const sameWrapper =
    targetReal && wrapperReal
      ? platform === 'win32'
        ? targetReal.toLowerCase() === wrapperReal.toLowerCase()
        : targetReal === wrapperReal
      : false;
  if (sameWrapper) {
    throw makeError(
      'Refusing to start freebuff-noads from itself. Point FREEBUFF_BIN to the real Freebuff CLI.',
      2,
    );
  }

  return { command, realPath: targetReal || command };
}

export function quoteWindowsArg(arg) {
  const value = String(arg);
  if (value.length > 0 && !/[\s"&|<>^()%!]/.test(value)) return value;

  let quoted = '"';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      quoted += `${'\\'.repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
      continue;
    }
    if (backslashes > 0) {
      quoted += '\\'.repeat(backslashes);
      backslashes = 0;
    }
    quoted += ch;
  }
  quoted += `${'\\'.repeat(backslashes * 2)}"`;
  return quoted;
}

export function buildWindowsCommandLine(command, args = []) {
  return [command, ...args].map(quoteWindowsArg).join(' ');
}

export function buildChildEnv(env, preloadPath) {
  // Use --preload=<path>. Bun reads BUN_OPTIONS before the command line, and a
  // space-separated flag breaks child `bun test`/`bun run` subcommands.
  const append = `--preload=${preloadPath}`;
  const existing = typeof env.BUN_OPTIONS === 'string' ? env.BUN_OPTIONS.trim() : '';
  const next = { ...env };
  next.BUN_OPTIONS = existing ? `${existing} ${append}` : append;
  next.FREEBUFF_NOADS_ACTIVE = '1';
  next.FREEBUFF_NOADS_PRELOAD = preloadPath;
  next.FREEBUFF_NOADS_BUN_APPEND = append;
  return { env: next, append };
}

function selectTempBase() {
  const candidates = [];
  if (os.tmpdir()) candidates.push(os.tmpdir());
  if (process.platform !== 'win32') candidates.push('/tmp');
  return candidates.find((item) => item && !/\s/.test(item)) || null;
}

export function preparePreload(sourcePath, { tempBase } = {}) {
  if (!fs.existsSync(sourcePath)) {
    throw makeError(`Preload file not found: ${sourcePath}`, 1);
  }

  if (!/\s/.test(sourcePath)) {
    return { path: sourcePath, cleanup() {} };
  }

  const base = tempBase || selectTempBase();
  if (!base || /\s/.test(base)) {
    throw makeError(
      'Cannot prepare the preload because both the install path and temp path contain spaces. Move freebuff-noads to a path without spaces.',
      1,
    );
  }

  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(base, 'freebuff-noads-'));
    fs.chmodSync(dir, 0o700);
    const target = path.join(dir, 'preload.cjs');
    fs.copyFileSync(sourcePath, target);
    fs.chmodSync(target, 0o600);
    return {
      path: target,
      cleanup() {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best effort cleanup.
        }
      },
    };
  } catch (error) {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort cleanup.
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw makeError(`Could not prepare preload: ${message}`, 1);
  }
}

function exitCodeFor(code, signal) {
  if (typeof code === 'number') return code;
  if (signal && os.constants.signals[signal]) {
    return 128 + os.constants.signals[signal];
  }
  return 1;
}

export async function run(args = [], env = process.env, options = {}) {
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const wrapperPath = options.wrapperPath ?? process.argv[1];
  const target = resolveFreebuff({ env, platform, wrapperPath });
  const preload = preparePreload(PRELOAD_SOURCE, options);

  try {
    const { env: childEnv } = buildChildEnv(env, preload.path);
    const needsShell = platform === 'win32' && /\.(cmd|bat)$/i.test(target.command);
    const child = needsShell
      ? spawn(buildWindowsCommandLine(target.command, args), {
          cwd,
          env: childEnv,
          stdio: 'inherit',
          shell: true,
        })
      : spawn(target.command, args, {
          cwd,
          env: childEnv,
          stdio: 'inherit',
        });

    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const handlers = new Map();
    for (const signal of signals) {
      const handler = () => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill(signal);
          } catch {
            // The child may have just exited.
          }
        }
      };
      try {
        process.on(signal, handler);
        handlers.set(signal, handler);
      } catch {
        // Signal is not supported on this platform.
      }
    }

    const cleanupHandlers = () => {
      for (const [signal, handler] of handlers) {
        process.removeListener(signal, handler);
      }
      handlers.clear();
    };

    return await new Promise((resolve, reject) => {
      child.once('error', (error) => {
        cleanupHandlers();
        const spawnCode = error?.code === 'ENOENT' ? 127 : error?.code === 'EACCES' ? 126 : 1;
        const message = error instanceof Error ? error.message : String(error);
        reject(makeError(`Could not start Freebuff (${target.command}): ${message}`, spawnCode));
      });

      child.once('exit', (code, signal) => {
        cleanupHandlers();
        resolve(exitCodeFor(code, signal));
      });
    });
  } finally {
    preload.cleanup();
  }
}
