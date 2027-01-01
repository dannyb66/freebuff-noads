'use strict';

const fs = require('node:fs');
const path = require('node:path');

const HOST_SUFFIXES = ['freebuff.com', 'codebuff.com'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const TARGETS = [
  {
    method: 'POST',
    paths: new Set(['/api/ads', '/api/v1/ads']),
    body: { ads: [], provider: 'first_party' },
  },
  {
    method: 'GET',
    paths: new Set(['/api/v1/ads/proposal']),
    body: { proposal: null },
  },
  {
    method: 'POST',
    paths: new Set(['/api/v1/ads/agentic/offer']),
    body: null,
  },
];

function isFreebuffExecutable(execPath) {
  if (typeof execPath !== 'string') return false;
  const normalized = execPath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === 'freebuff' || base === 'freebuff.exe';
}

function shouldActivate({ env = process.env, execPath = process.execPath } = {}) {
  return Boolean(
    env &&
      env.FREEBUFF_NOADS_ACTIVE === '1' &&
      env.BUN_BE_BUN !== '1' &&
      isFreebuffExecutable(execPath),
  );
}

function isAllowedAdHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (LOOPBACK_HOSTS.has(host)) return true;
  return HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function normalizePathname(pathname) {
  if (!pathname || pathname === '/') return '/';
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

function adResponseBody(method, url) {
  let parsed;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return undefined;
  }
  if (!parsed || !isAllowedAdHost(parsed.hostname)) return undefined;
  const upperMethod = String(method || 'GET').toUpperCase();
  const pathname = normalizePathname(parsed.pathname);
  for (const target of TARGETS) {
    if (target.method === upperMethod && target.paths.has(pathname)) return target.body;
  }
  return undefined;
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function requestDetails(input, init) {
  let raw;
  let method = 'GET';

  if (input && typeof input === 'object' && typeof input.url === 'string') {
    raw = input.url;
    method = init?.method || input.method || 'GET';
  } else if (input instanceof URL) {
    raw = input.toString();
    method = init?.method || 'GET';
  } else {
    raw = String(input);
    method = init?.method || 'GET';
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  return { parsed, method: String(method).toUpperCase() };
}

function writeTrace(method, parsed) {
  const traceFile = process.env.FREEBUFF_NOADS_TRACE;
  if (!traceFile) return;
  try {
    fs.appendFileSync(
      traceFile,
      `${JSON.stringify({ method, host: parsed.hostname, path: parsed.pathname })}\n`,
    );
  } catch {
    // Tracing must never break the CLI.
  }
}

function installFetchFilter(target = globalThis) {
  const originalFetch = target.fetch;
  if (typeof originalFetch !== 'function') return null;

  const wrappedFetch = function freebuffNoadsFetch(input, init) {
    const details = requestDetails(input, init);
    if (details) {
      const body = adResponseBody(details.method, details.parsed);
      if (body !== undefined) {
        writeTrace(details.method, details.parsed);
        return Promise.resolve(jsonResponse(body));
      }
    }
    return originalFetch.apply(this, arguments);
  };

  target.fetch = wrappedFetch;
  return {
    originalFetch,
    wrappedFetch,
    uninstall() {
      if (target.fetch === wrappedFetch) target.fetch = originalFetch;
    },
  };
}

function realPathOrNull(value, fsImpl = fs) {
  try {
    return fsImpl.realpathSync(value);
  } catch {
    return null;
  }
}

function sameFile(a, b, fsImpl = fs) {
  const realA = realPathOrNull(a, fsImpl);
  const realB = realPathOrNull(b, fsImpl);
  if (!realA || !realB) return false;
  if (process.platform === 'win32') return realA.toLowerCase() === realB.toLowerCase();
  return realA === realB;
}

function stripPreloadArgs(execArgv, preloadPath, fsImpl = fs) {
  const args = Array.isArray(execArgv) ? execArgv : [];
  const kept = [];
  const flags = new Set(['--preload', '-r', '--require']);
  const eqPrefixes = ['--preload=', '--require=', '-r='];

  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (flags.has(arg)) {
      const next = args[index + 1];
      if (next !== undefined && sameFile(next, preloadPath, fsImpl)) {
        index += 1;
        continue;
      }
      kept.push(args[index]);
      continue;
    }
    const prefix = eqPrefixes.find((item) => arg.startsWith(item));
    if (prefix && sameFile(arg.slice(prefix.length), preloadPath, fsImpl)) {
      continue;
    }
    kept.push(args[index]);
  }
  return kept;
}

function cleanupPreloadState({
  preloadPath = __filename,
  env = process.env,
  execArgv = process.execArgv,
  cache = require.cache,
  fsImpl = fs,
} = {}) {
  const cleanedArgv = stripPreloadArgs(execArgv, preloadPath, fsImpl);
  let removedCache = 0;

  if (cache && typeof cache === 'object') {
    for (const key of Object.keys(cache)) {
      if (sameFile(key, preloadPath, fsImpl)) {
        delete cache[key];
        removedCache += 1;
      }
    }
  }

  if (env) {
    const appended = env.FREEBUFF_NOADS_BUN_APPEND;
    const current = env.BUN_OPTIONS;
    if (typeof appended === 'string' && appended && typeof current === 'string') {
      const trimmed = current.trimEnd();
      if (trimmed.endsWith(appended)) {
        const left = trimmed.slice(0, -appended.length).trim();
        if (left) env.BUN_OPTIONS = left;
        else delete env.BUN_OPTIONS;
      }
    }
    delete env.FREEBUFF_NOADS_ACTIVE;
    delete env.FREEBUFF_NOADS_PRELOAD;
    delete env.FREEBUFF_NOADS_BUN_APPEND;
  }

  return { execArgv: cleanedArgv, removedCache };
}

function activate() {
  if (!shouldActivate()) return false;
  const result = cleanupPreloadState({ preloadPath: __filename });
  try {
    process.execArgv = result.execArgv;
  } catch {
    // Continue; the fetch filter is still useful if cleanup is blocked.
  }
  const installed = installFetchFilter(globalThis);
  return Boolean(installed);
}

if (shouldActivate()) activate();

module.exports = {
  TARGETS,
  isFreebuffExecutable,
  shouldActivate,
  isAllowedAdHost,
  normalizePathname,
  adResponseBody,
  requestDetails,
  installFetchFilter,
  stripPreloadArgs,
  cleanupPreloadState,
  activate,
};
