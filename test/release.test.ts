// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
const { publishRelease, jsonResponse, liveApi } = require('../scripts/publish-release');
const { packInfo, checkFiles } = require('../scripts/package-release');
const native = { name: '@serialport-rs/linux-x64-gnu', filename: 'native.tgz', integrity: 'sha512-native' };
const parent = { name: 'serialport-rs', filename: 'parent.tgz', integrity: 'sha512-parent' };
const immediate = async () => {};

const meta = {
  name: 'serialport-rs',
  version: '1.2.3',
  tag: 'v1.2.3',
  commit: 'a'.repeat(40),
  filename: 'serialport-rs-1.2.3.tar.gz',
  packages: [native, parent],
  integrity: 'sha512-package',
  sha256: 'b'.repeat(64),
  distTag: 'latest',
  notes: "## What's Changed in v1.2.3 (2026-09-16)\n\n* fix(io): preserve progress by @DragonWork\n",
};

function provider(overrides = {}) {
  const calls: string[] = [];
  const registry = new Map<string, { dist: { integrity: string } }>();
  const draft = { id: 1, draft: true, target_commitish: meta.commit, assets: [], body: meta.notes };
  return {
    calls,
    api: {
      async tagCommit() {
        return null;
      },
      async npmPackage(pkg: typeof parent) {
        return registry.get(pkg.name);
      },
      async release() {
        return null;
      },
      async createDraft() {
        calls.push('draft');
        return draft;
      },
      async updateDraftNotes() {
        calls.push('notes');
      },
      async upload() {
        calls.push('upload');
      },
      async publishNpm(pkg: typeof parent) {
        calls.push('publish ' + pkg.name);
        registry.set(pkg.name, { dist: { integrity: pkg.integrity } });
      },
      async verifyNpm(pkg: typeof parent) {
        calls.push('verify ' + pkg.name);
        return true;
      },
      async publishDraft() {
        calls.push('publish');
      },
      ...overrides,
    },
  };
}

test('release publication follows archive upload and npm success', async () => {
  const { api, calls } = provider();
  await publishRelease(meta, api, immediate);
  assert.deepEqual(calls, [
    'draft',
    'upload',
    'publish ' + native.name,
    'verify ' + native.name,
    'publish ' + parent.name,
    'verify ' + parent.name,
    'publish',
  ]);
});

test('npm failure leaves the release unpublished and a retry reuses its draft', async () => {
  const failure = new Error('registry unavailable');
  const first = provider({
    async publishNpm() {
      throw failure;
    },
  });
  await assert.rejects(publishRelease(meta, first.api, immediate), error => error === failure);
  assert.deepEqual(first.calls, ['draft', 'upload']);
  const retry = provider({
    async release() {
      return { id: 1, draft: true, target_commitish: meta.commit };
    },
    async npmPackage(pkg: typeof parent) {
      return { dist: { integrity: pkg.integrity } };
    },
  });
  await publishRelease(meta, retry.api, immediate);
  assert.deepEqual(retry.calls, ['notes', 'upload', 'verify ' + native.name, 'verify ' + parent.name, 'publish']);
});

test('an ambiguous native publish is verified before publishing the parent', async () => {
  const { api, calls } = provider();
  const publish = api.publishNpm;
  api.publishNpm = async pkg => {
    await publish(pkg);
    if (pkg.name === native.name) throw new Error('connection dropped after upload');
  };
  await publishRelease(meta, api, immediate);
  assert.equal(calls.filter(call => call === 'publish ' + native.name).length, 1);
  assert(calls.indexOf('verify ' + native.name) < calls.indexOf('publish ' + parent.name));
});

test('a native tarball readback failure prevents parent publication', async () => {
  const { api, calls } = provider({
    async verifyNpm() {
      throw new Error('registry tarball differs');
    },
  });
  await assert.rejects(publishRelease(meta, api, immediate), /registry tarball differs/);
  assert(!calls.includes('publish ' + parent.name));
  assert(!calls.includes('publish'));
});

test('a public manifest can precede its tarball without republishing or exposing the parent', async t => {
  const real = liveApi(meta, '/unused', 'DragonWork/node-serialport-rs', 'unused');
  t.mock.method(global, 'fetch', async () => new Response(null, { status: 404 }));
  const { api, calls } = provider();
  const verify = api.verifyNpm;
  let delayed = true;
  api.verifyNpm = async pkg => {
    if (pkg.name === native.name && delayed) {
      delayed = false;
      calls.push('tarball pending');
      return real.verifyNpm(pkg, {
        name: pkg.name,
        version: meta.version,
        dist: { tarball: 'https://registry.npmjs.org/native.tgz' },
      });
    }
    return verify(pkg);
  };
  await publishRelease(meta, api, immediate);
  assert.deepEqual(calls, [
    'draft',
    'upload',
    'publish ' + native.name,
    'tarball pending',
    'verify ' + native.name,
    'publish ' + parent.name,
    'verify ' + parent.name,
    'publish',
  ]);
});

test('tag and npm version collisions fail before any release mutation', async () => {
  for (const overrides of [
    {
      async tagCommit() {
        return 'c'.repeat(40);
      },
    },
    {
      async npmPackage() {
        return { dist: { integrity: 'sha512-different' } };
      },
    },
    {
      async release() {
        return { draft: true, target_commitish: 'c'.repeat(40) };
      },
    },
  ]) {
    const { api, calls } = provider(overrides);
    await assert.rejects(publishRelease(meta, api));
    assert.deepEqual(calls, []);
  }
});

test('completed immutable releases are verified without rewriting assets or tags', async () => {
  const { api, calls } = provider({
    async tagCommit() {
      return meta.commit;
    },
    async npmPackage(pkg: typeof parent) {
      return { dist: { integrity: pkg.integrity } };
    },
    async release() {
      return { draft: false, assets: [{ name: meta.filename, digest: `sha256:${meta.sha256}` }] };
    },
  });
  await publishRelease(meta, api);
  assert.deepEqual(calls, ['verify ' + native.name, 'verify ' + parent.name]);
});

test('authentication and server errors cannot be mistaken for absent releases', async t => {
  t.mock.method(global, 'fetch', async () => new Response(null, { status: 403 }));
  await assert.rejects(jsonResponse('https://example.invalid/release', {}, true), /HTTP 403/);
});

test('release reads recover from throttling and interrupted bodies without replaying mutations', async t => {
  const url = 'https://example.invalid/release';
  const delays: number[] = [];
  const wait = (ms: number) => delays.push(ms);
  const responses = [
    new Response(null, { status: 429, headers: { 'Retry-After': '5' } }),
    new Response(new ReadableStream({ start: controller => controller.error(new TypeError('connection reset')) })),
    Response.json({ id: 7 }),
  ];
  const fetch = t.mock.method(global, 'fetch', async () => responses.shift() ?? new Response(null, { status: 503 }));
  assert.deepEqual(await jsonResponse(url, {}, false, wait), { id: 7 });
  assert.deepEqual(delays, [5000, 2000]);
  await assert.rejects(jsonResponse(url, { method: 'POST' }, false, wait), /HTTP 503/);
  assert.equal(fetch.mock.callCount(), 4);
  await assert.rejects(jsonResponse(url, {}, false, wait), /HTTP 503/);
  assert.deepEqual(delays, [5000, 2000, 1000, 2000, 4000]);
  assert.equal(fetch.mock.callCount(), 8);
});

test('draft lookup and annotated tag resolution support publication retries', async t => {
  const responses = new Map([
    ['git/ref/tags/v1.2.3', { object: { type: 'tag', sha: 'tag-object' } }],
    ['git/tags/tag-object', { object: { type: 'commit', sha: meta.commit } }],
    ['releases?per_page=100&page=1', [{ id: 1, tag_name: meta.tag, draft: true }]],
  ]);
  t.mock.method(global, 'fetch', async (url: Parameters<typeof fetch>[0]) => {
    assert(typeof url === 'string');
    const path = url.replace('https://api.github.com/repos/DragonWork/node-serialport-rs/', '');
    if (path === 'releases/tags/v1.2.3') return new Response(null, { status: 404 });
    assert(responses.has(path), `Unexpected request: ${path}`);
    return new Response(JSON.stringify(responses.get(path)));
  });
  const api = liveApi(meta, '/unused', 'DragonWork/node-serialport-rs', 'test-token');
  assert.equal(await api.tagCommit(), meta.commit);
  assert.equal((await api.release()).draft, true);
});

test('pack metadata accepts npm array and keyed formats while rejecting development files', () => {
  const info = {
    name: 'serialport-rs',
    files: [
      'index.js',
      'index.d.ts',
      'lib/targets.json',
      'CHANGELOG.md',
      'LICENSE',
      'NOTICE',
      'THIRD_PARTY_LICENSES.md',
    ].map(path => ({ path })),
  };
  assert.deepEqual(packInfo(JSON.stringify([info])), info);
  assert.deepEqual(packInfo(JSON.stringify({ 'serialport-rs': info })), info);
  checkFiles(info.files);
  for (const path of ['ts/index.ts', 'src/lib.rs', 'index.js.map', 'test/serial.test.js']) {
    assert.throws(() => checkFiles([...info.files, { path }]));
  }
});

test('draft creation and retries use archived notes without publishing early', async t => {
  const requests: { url: string; method?: string; body: Record<string, unknown> }[] = [];
  t.mock.method(global, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    assert(typeof url === 'string');
    assert(typeof options?.body === 'string');
    requests.push({ url, method: options.method, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ id: 7, draft: true }));
  });
  const api = liveApi(meta, '/unused', 'DragonWork/node-serialport-rs', 'test-token');
  await api.createDraft();
  await api.updateDraftNotes({ id: 7 });
  assert.equal(requests[0].body.body, meta.notes);
  assert.equal(requests[0].body.draft, true);
  assert(!('generate_release_notes' in requests[0].body));
  assert.deepEqual(requests[1].body, { body: meta.notes });
  assert.equal(requests[1].method, 'PATCH');
});
