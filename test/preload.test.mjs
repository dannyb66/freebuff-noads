import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const preload = require('../lib/preload.cjs');

function tempDir(prefix = 'freebuff-noads-preload-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTarget() {
  const calls = [];
  const target = {
    fetch: async (...args) => {
      calls.push(args);
      return new Response('REAL', { status: 200 });
    },
  };
  return { calls, target };
}

test('blocks normal ad serving routes with an empty list', async () => {
  const { calls, target } = makeTarget();
  const handle = preload.installFetchFilter(target);
  assert.ok(handle);

  for (const url of [
    'https://www.codebuff.com/api/v1/ads',
    'https://freebuff.com/api/ads?surface=cli',
    'https://localhost:3002/api/ads',
  ]) {
    const response = await target.fetch(url, { method: 'POST', body: '{}' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), { ads: [], provider: 'first_party' });
  }

  const request = new Request('https://www.codebuff.com/api/v1/ads', {
    method: 'POST',
    body: '{}',
  });
  const requestResponse = await target.fetch(request);
  assert.deepEqual(await requestResponse.json(), { ads: [], provider: 'first_party' });
  assert.equal(calls.length, 0);
});

test('blocks sponsored proposal and agentic offer routes', async () => {
  const { calls, target } = makeTarget();
  preload.installFetchFilter(target);

  const proposal = await target.fetch(
    'https://freebuff.com/api/v1/ads/proposal/?repo=acme%2Fdemo&surface=cli',
  );
  assert.deepEqual(await proposal.json(), { proposal: null });

  const offer = await target.fetch('https://freebuff.com/api/v1/ads/agentic/offer', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(await offer.json(), null);

  const lowerCaseOffer = await target.fetch(
    'https://freebuff.com/api/v1/ads/agentic/offer',
    { method: 'post', body: '{}' },
  );
  assert.equal(await lowerCaseOffer.json(), null);
  assert.equal(calls.length, 0);
});

test('accepts Freebuff hosts with a trailing dot and rejects lookalike hosts', async () => {
  const { calls, target } = makeTarget();
  preload.installFetchFilter(target);

  let response = await target.fetch('https://freebuff.com./api/ads', { method: 'POST' });
  assert.deepEqual(await response.json(), { ads: [], provider: 'first_party' });

  for (const url of [
    'https://evilfreebuff.com/api/ads',
    'https://freebuff.com.evil.com/api/ads',
    'https://codebuff.com.evil.com/api/ads',
    'https://notcodebuff.com/api/v1/ads/agentic/offer',
  ]) {
    response = await target.fetch(url, { method: 'POST', body: '{}' });
    assert.equal(await response.text(), 'REAL');
  }
  assert.equal(calls.length, 4);
});

test('passes through non-ad requests and keeps request objects intact', async () => {
  const { calls, target } = makeTarget();
  preload.installFetchFilter(target);

  const init = { method: 'POST', headers: { 'x-test': '1' }, body: '{"ok":true}' };
  const passUrl = 'https://www.codebuff.com/api/v1/freebuff/models';
  let response = await target.fetch(passUrl, init);
  assert.equal(await response.text(), 'REAL');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], passUrl);
  assert.equal(calls[0][1], init);

  for (const [url, options] of [
    ['https://www.codebuff.com/api/v1/ads/policy', undefined],
    ['https://www.codebuff.com/api/v1/ads/prefs', { method: 'POST' }],
    ['https://www.codebuff.com/api/v1/ads', undefined],
    ['https://www.codebuff.com/api/v1/ads/other', { method: 'POST' }],
    ['https://www.codebuff.com/api/v1/ads/impression', { method: 'POST' }],
    ['https://www.codebuff.com/api/ads/report', { method: 'POST' }],
    ['https://example.com/api/v1/ads', { method: 'POST' }],
    ['https://www.codebuff.com/api/v1/freebuff/me', undefined],
  ]) {
    response = await target.fetch(url, options);
    assert.equal(await response.text(), 'REAL');
  }
  assert.equal(calls.length, 9);

  const request = new Request('https://www.codebuff.com/api/v1/freebuff/me');
  const requestInit = { headers: { accept: 'application/json' } };
  await target.fetch(request, requestInit);
  assert.equal(calls.at(-1)[0], request);
  assert.equal(calls.at(-1)[1], requestInit);
});

test('uninstall restores the original fetch', async () => {
  const { target } = makeTarget();
  const original = target.fetch;
  const handle = preload.installFetchFilter(target);
  assert.notEqual(target.fetch, original);
  handle.uninstall();
  assert.equal(target.fetch, original);
});

test('activates only for the Freebuff executable with the marker', () => {
  assert.equal(preload.isFreebuffExecutable('/home/me/.config/manicode/freebuff'), true);
  assert.equal(preload.isFreebuffExecutable('C:\\Users\\me\\freebuff.exe'), true);
  assert.equal(preload.isFreebuffExecutable('/opt/homebrew/bin/bun'), false);
  assert.equal(preload.isFreebuffExecutable('/tmp/freebuff-noads.js'), false);

  assert.equal(
    preload.shouldActivate({
      env: { FREEBUFF_NOADS_ACTIVE: '1' },
      execPath: '/home/me/.config/manicode/freebuff',
    }),
    true,
  );
  assert.equal(
    preload.shouldActivate({
      env: { FREEBUFF_NOADS_ACTIVE: '1' },
      execPath: '/opt/homebrew/bin/bun',
    }),
    false,
  );
  assert.equal(
    preload.shouldActivate({
      env: {},
      execPath: '/home/me/.config/manicode/freebuff',
    }),
    false,
  );
  assert.equal(
    preload.shouldActivate({
      env: { FREEBUFF_NOADS_ACTIVE: '1', BUN_BE_BUN: '1' },
      execPath: '/home/me/.config/manicode/freebuff',
    }),
    false,
  );
});

test('cleanup removes our preload by real path and keeps user options', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const realDir = path.join(root, 'real');
  const linkDir = path.join(root, 'link');
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, linkDir, 'dir');

  const preloadReal = path.join(realDir, 'preload.cjs');
  const preloadArg = path.join(linkDir, 'preload.cjs');
  fs.writeFileSync(preloadReal, '// preload\n');
  const otherOne = path.join(root, 'other-one.js');
  const otherTwo = path.join(root, 'other-two.js');
  fs.writeFileSync(otherOne, '// other one\n');
  fs.writeFileSync(otherTwo, '// other two\n');

  const env = {
    BUN_OPTIONS: `--smol --preload=${preloadArg}`,
    FREEBUFF_NOADS_ACTIVE: '1',
    FREEBUFF_NOADS_PRELOAD: preloadArg,
    FREEBUFF_NOADS_BUN_APPEND: `--preload=${preloadArg}`,
    KEEP_ME: 'yes',
  };
  const execArgv = [
    '--smol',
    '--preload',
    preloadArg,
    '-r',
    otherOne,
    '--preload',
    otherTwo,
    `--require=${otherOne}`,
    `--preload=${preloadArg}`,
  ];
  const cache = {
    [preloadReal]: {},
    [otherOne]: {},
    [otherTwo]: {},
  };

  const result = preload.cleanupPreloadState({
    preloadPath: preloadReal,
    env,
    execArgv,
    cache,
  });

  assert.deepEqual(result.execArgv, [
    '--smol',
    '-r',
    otherOne,
    '--preload',
    otherTwo,
    `--require=${otherOne}`,
  ]);
  assert.equal(env.BUN_OPTIONS, '--smol');
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal('FREEBUFF_NOADS_ACTIVE' in env, false);
  assert.equal('FREEBUFF_NOADS_PRELOAD' in env, false);
  assert.equal('FREEBUFF_NOADS_BUN_APPEND' in env, false);
  assert.equal(preloadReal in cache, false);
  assert.equal(otherOne in cache, true);
  assert.equal(otherTwo in cache, true);
  assert.equal(result.removedCache, 1);
});

test('cleanup removes BUN_OPTIONS when only our preload was present', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preloadFile = path.join(root, 'preload.cjs');
  fs.writeFileSync(preloadFile, '// preload\n');
  const append = `--preload ${preloadFile}`;
  const env = {
    BUN_OPTIONS: append,
    FREEBUFF_NOADS_BUN_APPEND: append,
  };

  const result = preload.cleanupPreloadState({
    preloadPath: preloadFile,
    env,
    execArgv: ['--preload', preloadFile],
    cache: {},
  });

  assert.deepEqual(result.execArgv, []);
  assert.equal('BUN_OPTIONS' in env, false);
});
