// src/sync.mjs — journal state machine against an in-memory catalog.
// Temporary config dirs only; the fake API never leaves the process.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncModels, startModelSync, modelRequest } from '../src/sync.mjs';
import { TraeAPI } from '../src/api.mjs';
import {
  decodeCredential,
  encodeCredential,
  localCredential,
} from '../src/credential.mjs';
import { DEFAULT_PORT, ENV, LOCAL_TOKEN, MODEL_DEFAULTS, PROVIDER, REASONING_PARAMETER } from '../src/constants.mjs';
import { createTempDir, exists, readJson, writeJson } from './helpers/temp.mjs';
import { FakeTraeAPI, remoteEntry } from './helpers/fake-trae-api.mjs';

const ORIGIN = 'https://core-normal.trae.ai';
const ACCOUNT = 'a'.repeat(64);
const AK = 'test-only-envelope-ak';
const ENDPOINT = `http://127.0.0.1:${DEFAULT_PORT}/v1/chat/completions`;
const FIXED_NOW = '2026-01-01T00:00:00.000Z';

const MODEL_A = Object.freeze({
  id: 'model-a',
  name: 'Model A',
  context: 1000,
  output: 200,
  images: true,
  efforts: ['low', 'high'],
});
const MODEL_B = Object.freeze({
  id: 'model-b',
  name: 'Model B',
  context: 32000,
  output: 4096,
  images: false,
  efforts: [],
});

const previousMode = process.env[ENV.credentialMode];
delete process.env[ENV.credentialMode];
after(() => {
  if (previousMode === undefined) delete process.env[ENV.credentialMode];
  else process.env[ENV.credentialMode] = previousMode;
});

/** @param {readonly Record<string, unknown>[]} models */
function controlDoc(models) {
  return {
    version: 2,
    baseURL: 'http://127.0.0.1:41234/v1',
    gatewayKey: 'test-only-gateway-key',
    models,
  };
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ models?: readonly Record<string, unknown>[], remote?: Record<string, any>[], state?: unknown, account?: string, control?: boolean }} [options]
 */
function fixture(t, options = {}) {
  const dir = createTempDir(t, 'sync');
  const paths = {
    control: path.join(dir, 'connection.json'),
    state: path.join(dir, 'managed-models.json'),
    credential: path.join(dir, 'local-credential.json'),
    lock: path.join(dir, 'model-sync.lock'),
    status: path.join(dir, 'sync-status.json'),
    verifiedBuilds: path.join(dir, 'verified-builds.json'),
  };
  if (options.control !== false) writeJson(paths.control, controlDoc(options.models ?? []));
  if (Object.hasOwn(options, 'state')) writeJson(paths.state, options.state);
  const api = new FakeTraeAPI({
    account: options.account ?? ACCOUNT,
    remote: options.remote ?? [],
  });
  let credentialCalls = 0;
  let apiFactoryCalls = 0;

  const run = async (overrides = {}) => syncModels({
    paths,
    apiFactory: async () => {
      apiFactoryCalls += 1;
      return api;
    },
    credentialFactory: async () => {
      credentialCalls += 1;
      return AK;
    },
    endpoint: ENDPOINT,
    port: DEFAULT_PORT,
    sleep: async () => {},
    now: () => FIXED_NOW,
    ...overrides,
  });

  return {
    dir,
    paths,
    api,
    run,
    stats: {
      get credentialCalls() {
        return credentialCalls;
      },
      get apiFactoryCalls() {
        return apiFactoryCalls;
      },
      reset() {
        credentialCalls = 0;
        apiFactoryCalls = 0;
      },
    },
  };
}

test('first sync creates every desired model and journals each creation', async (t) => {
  const f = fixture(t, { models: [MODEL_A, MODEL_B] });
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.equal(result.models, 2);
  assert.deepEqual(result.warnings, []);
  assert.match(result.revision, /^[a-f0-9]{64}$/);
  assert.equal(result.updatedAt, FIXED_NOW);
  assert.equal(result.origin, 'core-normal.trae.ai');

  assert.equal(f.api.count('add_custom_model'), 2);
  assert.equal(f.api.count('update_custom_model'), 0);
  assert.equal(f.stats.credentialCalls, 1);

  const journal = readJson(f.paths.state);
  assert.equal(journal.version, 2);
  assert.equal(journal.account, ACCOUNT);
  assert.equal(journal.pending, null);
  assert.deepEqual(Object.keys(journal.entries), ['model-a', 'model-b']);
  for (const entry of Object.values(journal.entries)) {
    assert.equal(entry.created, true);
    assert.equal(entry.credentialFormat, 2);
    assert.equal(typeof entry.last, 'string');
    assert.equal(entry.last.length > 0, true);
  }

  const add = f.api.lastCall('add_custom_model').body;
  assert.equal(add.model_name, 'model-b');
  assert.equal(add.provider, PROVIDER);
  assert.equal(add.ak, AK);
  assert.equal(add.is_custom, true);
  assert.equal(add.auth_type, 0);
  assert.equal(add.region, '');
  assert.equal(add.sk, '');
  assert.equal(add.base_url, ENDPOINT);
  assert.equal(add.custom_model_type, '');
  assert.equal(add.display_name, 'Model B · Magpie');
  assert.equal(add.config_detail.multimodal, false);
  assert.equal(add.config_detail.max_turn, MODEL_DEFAULTS.maxTurn);

  assert.deepEqual(readJson(f.paths.status), JSON.parse(JSON.stringify(result)));
});

test('adopts an existing user configuration and updates it in place', async (t) => {
  const existing = remoteEntry({
    id: '55',
    name: 'User Existing',
    ak: 'test-only-user-ak',
    detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 500 },
  });
  const f = fixture(t, { models: [MODEL_A], remote: [existing] });
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.equal(result.models, 1);
  assert.equal(f.api.count('add_custom_model'), 0);
  assert.equal(f.api.count('update_custom_model'), 1);

  const journal = readJson(f.paths.state);
  const managed = journal.entries['model-a'];
  assert.equal(managed.id, '55');
  assert.equal(managed.created, false);
  assert.equal(managed.before.name, 'User Existing');
  assert.equal(managed.before.ak, 'test-only-user-ak');
  assert.equal(journal.pending, null);

  const update = f.api.lastCall('update_custom_model').body;
  assert.equal(update.action, 'update');
  // International wire type (verified live 2026-11-21 on 3.6.20): numeric ids only.
  assert.equal(update.id, 55);
  assert.equal(update.ak, AK);
  assert.equal(update.display_name, 'Model A · Magpie');
  assert.equal(update.config_detail.multimodal, true);
  assert.equal(update.base_url, ENDPOINT);
});

test('converges when the 3.6.38 catalog echoes matching hyper parameters', async (t) => {
  const f = fixture(t, { models: [MODEL_A] });
  await f.run();
  assert.equal(f.api.count('add_custom_model'), 1);
  const expected = modelRequest(MODEL_A, ENDPOINT, AK).config_detail;
  // FakeTraeAPI echoes config_detail verbatim, like the 3.6.38 read-back.
  assert.deepEqual(f.api.remote[0].detail, expected);
  f.stats.reset();
  f.api.resetCalls();

  const second = await f.run();

  assert.equal(second.state, 'synced');
  assert.equal(f.api.count('add_custom_model'), 0);
  assert.equal(f.api.count('update_custom_model'), 0);
  assert.equal(readJson(f.paths.state).pending, null);
});

test('updates when echoed max_tokens, prompt_max_tokens or reasoning_param diverge', async (t) => {
  const expected = modelRequest(MODEL_A, ENDPOINT, AK).config_detail;
  const cases = [
    ['max_tokens', (hyper) => {
      hyper.max_tokens = 128;
    }],
    ['prompt_max_tokens', (hyper) => {
      hyper.prompt_max_tokens = 4096;
    }],
    ['reasoning_param', (hyper) => {
      hyper.reasoning_param = { parameter: REASONING_PARAMETER, values: ['default', 'high'] };
    }],
  ];
  for (const [field, mutateEcho] of cases) {
    const f = fixture(t, { models: [MODEL_A] });
    const call = f.api.call.bind(f.api);
    f.api.call = async (method, body) => {
      const result = await call(method, body);
      if (method === 'add_custom_model') {
        // Simulate a catalog whose read-back echoes a divergent value.
        mutateEcho(f.api.remote.at(-1).detail.model_hyper_params);
      }
      return result;
    };

    const first = await f.run();
    assert.equal(first.state, 'synced', field);
    assert.equal(f.api.count('add_custom_model'), 1, field);
    // Read-back sees the divergent echo, so desiredMatches must trigger an update.
    assert.equal(f.api.count('update_custom_model'), 1, `${field} mismatch must trigger an update`);
    assert.deepEqual(f.api.lastCall('update_custom_model').body.config_detail, expected, field);
    assert.equal(readJson(f.paths.state).entries['model-a'].credentialFormat, 2, field);
    assert.equal(readJson(f.paths.state).pending, null, field);
    f.api.resetCalls();

    const second = await f.run();

    assert.equal(second.state, 'synced', field);
    assert.equal(second.warnings.length, 0, field);
    assert.equal(f.api.count('add_custom_model'), 0, field);
    assert.equal(f.api.count('update_custom_model'), 0, field);
    assert.deepEqual(f.api.remote[0].detail, expected, field);
  }
});

test('updates a managed model when the desired configuration changes', async (t) => {
  const f = fixture(t, { models: [MODEL_A] });
  await f.run();
  const firstJournal = readJson(f.paths.state);
  const firstLast = firstJournal.entries['model-a'].last;
  f.stats.reset();
  f.api.resetCalls();

  writeJson(f.paths.control, controlDoc([{ ...MODEL_A, context: 4096 }]));
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.equal(f.api.count('add_custom_model'), 0);
  assert.equal(f.api.count('update_custom_model'), 1);
  const update = f.api.lastCall('update_custom_model').body;
  assert.equal(update.id, Number(firstJournal.entries['model-a'].id));
  assert.equal(update.config_detail.model_hyper_params.prompt_max_tokens, 4096);
  assert.equal(update.config_detail.model_hyper_params.max_tokens, 200);

  const journal = readJson(f.paths.state);
  assert.notEqual(journal.entries['model-a'].last, firstLast);
  assert.equal(journal.pending, null);
});

test('deletes a created model when it leaves the desired catalog', async (t) => {
  const f = fixture(t, { models: [MODEL_A] });
  await f.run();
  const created = readJson(f.paths.state).entries['model-a'];
  f.stats.reset();
  f.api.resetCalls();

  writeJson(f.paths.control, controlDoc([]));
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.equal(result.models, 0);
  assert.equal(f.api.count('update_custom_model'), 1);
  const deleteCall = f.api.lastCall('update_custom_model').body;
  assert.deepEqual(deleteCall, { action: 'delete', id: Number(created.id) });
  assert.deepEqual(readJson(f.paths.state).entries, {});
  assert.equal(f.api.remote.length, 0);
});

test('recovers a pending add from the exact tuple without adding twice', async (t) => {
  const request = modelRequest(MODEL_A, ENDPOINT, AK);
  const remote = remoteEntry({
    id: '77',
    model: request.model_name,
    provider: request.provider,
    name: request.display_name,
    ak: request.ak,
    baseURL: request.base_url,
    detail: structuredClone(request.config_detail),
  });
  const f = fixture(t, {
    models: [MODEL_A],
    remote: [remote],
    state: {
      version: 2,
      account: ACCOUNT,
      entries: {},
      pending: { kind: 'add', model: 'model-a', request, credentialFormat: 2 },
    },
  });
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.equal(f.api.count('add_custom_model'), 0);
  const journal = readJson(f.paths.state);
  assert.equal(journal.pending, null);
  assert.equal(journal.entries['model-a'].id, '77');
  assert.equal(journal.entries['model-a'].created, true);
  assert.equal(journal.entries['model-a'].credentialFormat, 2);
});

test('recovers a pending update by replaying it and verifying the read-back', async (t) => {
  const desired = modelRequest(MODEL_A, ENDPOINT, AK);
  const before = remoteEntry({
    id: '88',
    name: 'Before Name',
    ak: 'test-only-before-ak',
    detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 500 },
  });
  const body = {
    action: 'update',
    id: '88',
    ak: desired.ak,
    provider: desired.provider,
    model_name: desired.model_name,
    status: true,
    auth_type: 0,
    region: '',
    sk: '',
    base_url: desired.base_url,
    custom_model_type: '',
    config_detail: desired.config_detail,
    display_name: desired.display_name,
  };
  const f = fixture(t, {
    models: [MODEL_A],
    remote: [before],
    state: {
      version: 2,
      account: ACCOUNT,
      entries: { 'model-a': { id: '88', created: true, last: 'stale', credentialFormat: 2 } },
      pending: { kind: 'update', model: 'model-a', before: structuredClone(before), body, credentialFormat: 2 },
    },
  });
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.equal(f.api.count('update_custom_model'), 1);
  assert.equal(readJson(f.paths.state).pending, null);
  assert.notEqual(readJson(f.paths.state).entries['model-a'].last, 'stale');
  assert.equal(f.api.remote[0].name, desired.display_name);
});

test('refuses to replay a pending update when the user edited the entry', async (t) => {
  const before = remoteEntry({ id: '89', name: 'Before Name' });
  const edited = remoteEntry({ id: '89', name: 'User Changed' });
  const desired = modelRequest(MODEL_A, ENDPOINT, AK);
  const f = fixture(t, {
    models: [MODEL_A],
    remote: [edited],
    state: {
      version: 2,
      account: ACCOUNT,
      entries: { 'model-a': { id: '89', created: true, last: 'stale', credentialFormat: 2 } },
      pending: {
        kind: 'update',
        model: 'model-a',
        before: structuredClone(before),
        body: {
          action: 'update',
          id: '89',
          ak: desired.ak,
          provider: desired.provider,
          model_name: desired.model_name,
          status: true,
          auth_type: 0,
          region: '',
          sk: '',
          base_url: desired.base_url,
          custom_model_type: '',
          config_detail: desired.config_detail,
          display_name: desired.display_name,
        },
        credentialFormat: 2,
      },
    },
  });

  await assert.rejects(f.run(), (error) => error.code === 'trae_pending_model_edited');
  assert.equal(f.api.count('update_custom_model'), 0);
});

test('recovers a pending delete', async (t) => {
  const before = remoteEntry({ id: '66' });
  const f = fixture(t, {
    models: [],
    remote: [before],
    state: {
      version: 2,
      account: ACCOUNT,
      entries: { 'model-a': { id: '66', created: true, last: 'stale', credentialFormat: 2 } },
      pending: { kind: 'delete', model: 'model-a', before: structuredClone(before) },
    },
  });
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.equal(result.models, 0);
  assert.equal(f.api.count('update_custom_model'), 1);
  assert.deepEqual(f.api.lastCall('update_custom_model').body, { action: 'delete', id: 66 });
  assert.deepEqual(readJson(f.paths.state).entries, {});
  assert.equal(readJson(f.paths.state).pending, null);
});

test('preserves user edits with a warning instead of overwriting or deleting', async (t) => {
  const f = fixture(t, { models: [MODEL_A] });
  await f.run();
  f.stats.reset();
  f.api.resetCalls();
  f.api.remote[0].name = 'User Renamed';

  writeJson(f.paths.control, controlDoc([]));
  const result = await f.run();

  assert.equal(result.state, 'synced');
  assert.deepEqual(result.warnings, [{ model: 'model-a', code: 'model_edited_in_trae' }]);
  assert.equal(f.api.count('update_custom_model'), 0);
  const journal = readJson(f.paths.state);
  assert.equal(journal.entries['model-a'].id, f.api.remote[0].id);
});

test('disconnect deletes models this plugin created and releases the rest', async (t) => {
  const f = fixture(t, { models: [MODEL_A] });
  await f.run();
  const created = readJson(f.paths.state).entries['model-a'];
  f.stats.reset();
  f.api.resetCalls();
  fs.rmSync(f.paths.control, { force: true });

  const result = await f.run();

  assert.equal(result.state, 'disconnected');
  assert.equal(result.models, 0);
  assert.deepEqual(result.warnings, []);
  assert.match(result.revision, /^[a-f0-9]{64}$/);
  assert.equal(f.stats.credentialCalls, 0, 'a disconnected pass must not build credentials');
  assert.equal(f.api.count('update_custom_model'), 1);
  assert.deepEqual(f.api.lastCall('update_custom_model').body, { action: 'delete', id: Number(created.id) });
  assert.deepEqual(readJson(f.paths.state).entries, {});
  assert.equal(readJson(f.paths.status).state, 'disconnected');
});

test('disconnect restores an adopted configuration instead of deleting it', async (t) => {
  const existing = remoteEntry({
    id: '55',
    name: 'User Existing',
    ak: 'test-only-user-ak',
    detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 500 },
  });
  const f = fixture(t, { models: [MODEL_A], remote: [existing] });
  await f.run();
  assert.equal(f.api.remote[0].name, 'Model A · Magpie');
  f.stats.reset();
  f.api.resetCalls();
  fs.rmSync(f.paths.control, { force: true });

  const result = await f.run();

  assert.equal(result.state, 'disconnected');
  assert.equal(f.api.count('update_custom_model'), 1);
  const restore = f.api.lastCall('update_custom_model').body;
  assert.equal(restore.display_name, 'User Existing');
  assert.equal(restore.ak, 'test-only-user-ak');
  assert.equal(restore.status, true);
  assert.deepEqual(restore.config_detail, existing.detail);
  assert.deepEqual(readJson(f.paths.state).entries, {});
  assert.equal(f.api.remote.length, 1);
});

test('rejects a journal from a different account before any catalog call', async (t) => {
  const f = fixture(t, {
    models: [MODEL_A],
    state: { version: 2, account: 'b'.repeat(64), entries: {}, pending: null },
  });
  const before = fs.readFileSync(f.paths.state, 'utf8');

  await assert.rejects(f.run(), (error) => error.code === 'trae_account_changed');
  assert.equal(f.api.listCalls, 0);
  assert.equal(f.api.calls.length, 0);
  assert.equal(fs.readFileSync(f.paths.state, 'utf8'), before);
  assert.equal(exists(f.paths.status), false);
});

test('rejects an unknown journal version', async (t) => {
  const f = fixture(t, {
    models: [MODEL_A],
    state: { version: 3, account: ACCOUNT, entries: {}, pending: null },
  });
  await assert.rejects(f.run(), (error) => error.code === 'sync_state_version_unknown');
  assert.equal(f.api.listCalls, 1);
  assert.equal(exists(f.paths.status), false);
});

test('returns early without touching the API when nothing is connected or journaled', async (t) => {
  const f = fixture(t, { control: false });
  const result = await f.run();

  assert.deepEqual(result, {
    state: 'disconnected',
    models: 0,
    warnings: [],
    revision: '',
    updatedAt: FIXED_NOW,
  });
  assert.equal(f.stats.apiFactoryCalls, 0);
  assert.equal(exists(f.paths.status), false);
});

test('startModelSync records a whitelisted pending status on failure', async (t) => {
  const f = fixture(t, { models: [MODEL_A] });
  const messages = [];
  const original = console.error;
  console.error = (...args) => messages.push(args.join(' '));
  t.after(() => {
    console.error = original;
  });

  const failed = new Error('synthetic failure');
  failed.code = 'trae_account_changed';
  const sync = startModelSync({
    paths: f.paths,
    apiFactory: async () => {
      throw failed;
    },
    interval: 60_000,
    now: () => FIXED_NOW,
  });
  await sync.ready;
  await sync.stop();

  const status = readJson(f.paths.status);
  assert.deepEqual(status, { state: 'pending', code: 'trae_account_changed', updatedAt: FIXED_NOW });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /trae_account_changed/);
});

test('startModelSync falls back to trae_sync_failed for non-machine messages', async (t) => {
  const f = fixture(t, { models: [MODEL_A] });
  const original = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = original;
  });

  const sync = startModelSync({
    paths: f.paths,
    apiFactory: async () => {
      throw new Error('Unexpected Failure!');
    },
    interval: 60_000,
    now: () => FIXED_NOW,
  });
  await sync.ready;
  await sync.stop();

  assert.equal(readJson(f.paths.status).code, 'trae_sync_failed');
});

test('modelRequest builds the documented 11-field body', () => {
  const request = modelRequest(MODEL_A, ENDPOINT, AK);
  assert.deepEqual(request, {
    ak: AK,
    provider: PROVIDER,
    model_name: 'model-a',
    is_custom: true,
    auth_type: 0,
    region: '',
    sk: '',
    base_url: ENDPOINT,
    custom_model_type: '',
    config_detail: {
      multimodal: true,
      model_hyper_params: {
        thinking_enable: 1,
        prompt_max_tokens: 1000,
        max_tokens: 200,
        reasoning_param: { parameter: REASONING_PARAMETER, values: ['default', 'low', 'high'] },
      },
      max_turn: MODEL_DEFAULTS.maxTurn,
    },
    display_name: 'Model A · Magpie',
  });
  assert.equal(request.display_name.length <= MODEL_DEFAULTS.displayNameMaxLength, true);

  const minimal = modelRequest({ id: 'model-min' }, ENDPOINT, AK);
  assert.equal(minimal.display_name, 'model-min · Magpie');
  assert.deepEqual(minimal.config_detail, {
    multimodal: false,
    model_hyper_params: { thinking_enable: 0 },
    max_turn: MODEL_DEFAULTS.maxTurn,
  });
  assert.equal(Object.hasOwn(minimal.config_detail.model_hyper_params, 'prompt_max_tokens'), false);
  assert.equal(Object.hasOwn(minimal.config_detail.model_hyper_params, 'max_tokens'), false);
  assert.equal(Object.hasOwn(minimal.config_detail.model_hyper_params, 'reasoning_param'), false);

  const deduped = modelRequest(
    { id: 'model-d', efforts: ['high', 'default', 'high', 42, 'low'] },
    ENDPOINT,
    AK,
  );
  assert.deepEqual(
    deduped.config_detail.model_hyper_params.reasoning_param.values,
    ['default', 'high', 'low'],
  );

  const zeroes = modelRequest({ id: 'model-z', context: 0, output: -1 }, ENDPOINT, AK);
  assert.equal(Object.hasOwn(zeroes.config_detail.model_hyper_params, 'max_tokens'), false);
  assert.equal(Object.hasOwn(zeroes.config_detail.model_hyper_params, 'prompt_max_tokens'), false);

  const longName = modelRequest({ id: 'model-l', name: 'x'.repeat(200) }, ENDPOINT, AK);
  assert.equal(longName.display_name.length, MODEL_DEFAULTS.displayNameMaxLength);

  for (const ak of ['', null, undefined, 42]) {
    assert.throws(
      () => modelRequest(MODEL_A, ENDPOINT, ak),
      (error) => error.code === 'trae_credential_required',
      `ak ${String(ak)}`,
    );
  }
  for (const model of [null, {}, { id: '' }, { id: 42 }]) {
    assert.throws(
      () => modelRequest(model, ENDPOINT, AK),
      (error) => error.code === 'trae_model_invalid',
    );
  }
});

const TRUST_CACHE_VERSION = 1;

/** Synthetic evergreen profile (no real DLL or key material). */
function evergreenProfile(overrides = {}) {
  const key = Buffer.alloc(32, 0x11);
  const aad = Buffer.from('0123456789', 'ascii');
  return Object.freeze({
    id: 'trae-intl-3.6.99:test-only-harness',
    identity: 'test-only-identity',
    version: '3.6.99',
    key,
    aad,
    layout: 'dual-dll',
    platform: 'win32',
    arch: process.arch,
    harnessSha256: 'a'.repeat(64),
    aiAgentSha256: 'b'.repeat(64),
    aadSha256: createHash('sha256').update(aad).digest('hex'),
    trust: 'evergreen',
    verified: false,
    ...overrides,
  });
}

/** Encode normalized catalog entries into a batch_get_detail_param payload. */
function batchPayload(entries) {
  return {
    function_configs: entries.map((entry) => {
      const hyper = entry.detail?.model_hyper_params ?? {};
      return {
        function: 'chat',
        config_name: entry.name,
        config_info_list: [{
          config_name: entry.name,
          display_config: {
            display_name: entry.name,
            multimodal: Boolean(entry.detail?.multimodal),
          },
          model_detail_list: [{
            model_name: entry.model,
            provider: entry.provider,
            custom_config: {
              custom_model_id: Number(entry.id),
              ak: entry.ak,
              base_url: entry.baseURL,
              status: entry.status !== false,
              auth_type: entry.authType ?? 0,
              ...(hyper.thinking_enable !== undefined ? { thinking_enable: hyper.thinking_enable } : {}),
              ...(hyper.reasoning_param !== undefined ? { reasoning_param: hyper.reasoning_param } : {}),
            },
            max_tokens: hyper.max_tokens,
            prompt_max_tokens: hyper.prompt_max_tokens,
            max_turn: entry.detail?.max_turn,
          }],
        }],
      };
    }),
  };
}

/**
 * Real TraeAPI wired to an in-memory fetch-compatible transport. Sync passes
 * its own `encodeEmptySecret` through `apiFactory({encodeEmptySecret})`; this
 * harness wraps it to count invocations.
 */
function realApiHarness() {
  const requests = [];
  const remote = [];
  let nextId = 700;
  let encodeCalls = 0;
  const session = {
    account: ACCOUNT,
    token: 'test-only-token',
    userId: 'test-only-user',
    deviceId: 'test-only-device',
    region: 'US',
    aiRegion: 'US',
    authHost: '',
    expiresAt: '2099-01-01T00:00:00.000Z',
    storageFile: '',
    productVersion: '3.6.99',
  };
  const product = {
    appVersion: '3.6.99',
    agentAppId: 'test-only-app-id',
    ideVersionCode: '20260212',
  };
  const parser = new TraeAPI(session, {
    product,
    origin: ORIGIN,
    request: async () => {
      throw new Error('unexpected parse-only request');
    },
  });
  const normalize = (rawEntries) => parser.parseBatch(batchPayload(rawEntries));

  const applyUpdate = (entry, body) => {
    if (body.ak !== undefined) entry.ak = body.ak;
    if (body.provider !== undefined) entry.provider = body.provider;
    if (body.model_name !== undefined) entry.model = body.model_name;
    if (body.display_name !== undefined) entry.name = body.display_name;
    if (body.status !== undefined) entry.status = body.status;
    if (body.base_url !== undefined) entry.baseURL = body.base_url;
    if (body.auth_type !== undefined) entry.authType = body.auth_type;
    if (body.config_detail !== undefined) entry.detail = structuredClone(body.config_detail);
  };

  const request = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    if (url.endsWith('/batch_get_detail_param')) {
      return { ok: true, status: 200, json: async () => batchPayload(remote) };
    }
    if (url.endsWith('/add_custom_model')) {
      remote.push(normalize([{
        id: String(nextId++),
        model: body.model_name,
        provider: body.provider,
        name: body.display_name,
        ak: body.ak,
        baseURL: body.base_url,
        status: true,
        authType: body.auth_type,
        detail: body.config_detail,
      }])[0]);
      return { ok: true, status: 200, json: async () => ({ code: 0 }) };
    }
    if (url.endsWith('/update_custom_model')) {
      if (body.action === 'delete') {
        const index = remote.findIndex((entry) => entry.id === String(body.id));
        if (index >= 0) remote.splice(index, 1);
      } else {
        const entry = remote.find((candidate) => candidate.id === String(body.id));
        if (entry) applyUpdate(entry, body);
      }
      return { ok: true, status: 200, json: async () => ({ code: 0 }) };
    }
    throw new Error(`unexpected request ${url}`);
  };

  return {
    requests,
    remote,
    normalize,
    get encodeCalls() {
      return encodeCalls;
    },
    apiFactory: async ({ encodeEmptySecret }) => new TraeAPI(session, {
      product,
      origin: ORIGIN,
      request,
      encodeEmptySecret: (...args) => {
        encodeCalls += 1;
        return encodeEmptySecret(...args);
      },
    }),
  };
}

test('sync proves an evergreen profile against a catalog ak and writes the public cache', async (t) => {
  const profile = evergreenProfile();
  const provingEntry = remoteEntry({
    id: '55',
    model: 'other-model',
    name: 'Other Model',
    ak: encodeCredential('test-only-user-key', profile),
    baseURL: 'https://example.test/v1/chat/completions',
  });
  const f = fixture(t, { models: [MODEL_A], remote: [provingEntry] });
  const result = await f.run({
    credentialFactory: undefined,
    profileFactory: () => profile,
    apiFactory: async () => f.api,
  });

  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'cryptographically_verified');
  assert.equal(f.api.count('add_custom_model'), 1);
  const add = f.api.lastCall('add_custom_model').body;
  assert.equal(decodeCredential(add.ak, profile), LOCAL_TOKEN);
  assert.equal(exists(f.paths.credential), true);
  assert.equal(exists(f.paths.verifiedBuilds), true);
  const cache = readJson(f.paths.verifiedBuilds);
  const key = `win32:${process.arch}:3.6.99:dual-dll`;
  assert.equal(cache.version, TRUST_CACHE_VERSION);
  assert.equal(cache.builds[key].harness, profile.harnessSha256);
  assert.equal(cache.builds[key].aiAgent, profile.aiAgentSha256);
  assert.equal(cache.builds[key].aadSha256, profile.aadSha256);
  assert.deepEqual(Object.keys(cache.builds[key]).sort(), [
    'aadSha256', 'aiAgent', 'arch', 'harness', 'layout', 'platform', 'verifiedAt', 'version',
  ]);
  const status = readJson(f.paths.status);
  assert.equal(status.trust, 'cryptographically_verified');
  assert.equal(status.revision, result.revision);
});

test('catalog verification failure leaves cloud calls and journal untouched', async (t) => {
  const profile = evergreenProfile();
  const foreign = remoteEntry({
    id: '55',
    model: 'other-model',
    name: 'Other Model',
    ak: 'test-only-foreign-ak',
    baseURL: 'https://example.test/v1/chat/completions',
  });

  const fresh = fixture(t, { models: [MODEL_A], remote: [foreign] });
  await assert.rejects(
    fresh.run({
      credentialFactory: undefined,
      profileFactory: () => profile,
      apiFactory: async () => fresh.api,
    }),
    (error) => error.code === 'trae_credential_key_unverified',
  );
  assert.deepEqual(fresh.api.calls.map((call) => call.method), ['list']);
  assert.equal(fresh.api.count('add_custom_model'), 0);
  assert.equal(fresh.api.count('update_custom_model'), 0);
  assert.equal(exists(fresh.paths.state), false);
  assert.equal(exists(fresh.paths.status), false);
  assert.equal(exists(fresh.paths.verifiedBuilds), false);
  assert.equal(exists(fresh.paths.credential), false);

  const existing = fixture(t, {
    models: [MODEL_A],
    remote: [foreign],
    state: { version: 2, account: ACCOUNT, entries: {}, pending: null },
  });
  const before = fs.readFileSync(existing.paths.state, 'utf8');
  await assert.rejects(
    existing.run({
      credentialFactory: undefined,
      profileFactory: () => profile,
      apiFactory: async () => existing.api,
    }),
    (error) => error.code === 'trae_credential_key_unverified',
  );
  assert.equal(fs.readFileSync(existing.paths.state, 'utf8'), before);
  assert.equal(exists(existing.paths.status), false);
  assert.equal(existing.api.count('add_custom_model'), 0);
  assert.equal(existing.api.count('update_custom_model'), 0);
});

test('empty catalog rejects by default; dual-dll provisional upgrades on first add', async (t) => {
  const profile = evergreenProfile();

  const rejected = fixture(t, { models: [MODEL_A], remote: [] });
  await assert.rejects(
    rejected.run({
      credentialFactory: undefined,
      profileFactory: () => profile,
      apiFactory: async () => rejected.api,
    }),
    (error) => error.code === 'trae_credential_empty_catalog_unverified',
  );
  assert.deepEqual(rejected.api.calls.map((call) => call.method), ['list']);
  assert.equal(exists(rejected.paths.state), false);
  assert.equal(exists(rejected.paths.verifiedBuilds), false);

  const provisional = fixture(t, { models: [MODEL_A], remote: [] });
  const result = await provisional.run({
    credentialFactory: undefined,
    profileFactory: () => profile,
    apiFactory: async () => provisional.api,
    allowUnverifiedEmptyCatalog: true,
  });
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'cryptographically_verified');
  assert.equal(provisional.api.count('add_custom_model'), 1);
  assert.equal(
    decodeCredential(provisional.api.lastCall('add_custom_model').body.ak, profile),
    LOCAL_TOKEN,
  );
  assert.equal(exists(provisional.paths.verifiedBuilds), true);
  assert.equal(readJson(provisional.paths.status).trust, 'cryptographically_verified');

  const emptyDesired = fixture(t, { models: [], remote: [] });
  const emptyResult = await emptyDesired.run({
    credentialFactory: undefined,
    profileFactory: () => profile,
    apiFactory: async () => emptyDesired.api,
    allowUnverifiedEmptyCatalog: true,
  });
  assert.equal(emptyResult.state, 'synced');
  assert.equal(emptyResult.trust, 'empty_catalog_provisional');
  assert.equal(readJson(emptyDesired.paths.status).trust, 'empty_catalog_provisional');
  assert.equal(exists(emptyDesired.paths.verifiedBuilds), false);

  const previous = process.env[ENV.allowUnverifiedEmptyCatalog];
  t.after(() => {
    if (previous === undefined) delete process.env[ENV.allowUnverifiedEmptyCatalog];
    else process.env[ENV.allowUnverifiedEmptyCatalog] = previous;
  });
  process.env[ENV.allowUnverifiedEmptyCatalog] = '1';
  const envDesired = fixture(t, { models: [], remote: [] });
  const envResult = await envDesired.run({
    credentialFactory: undefined,
    profileFactory: () => profile,
    apiFactory: async () => envDesired.api,
  });
  assert.equal(envResult.trust, 'empty_catalog_provisional');

  const harnessProfile = evergreenProfile({ layout: 'harness-only', aiAgentSha256: null });
  const harnessOnly = fixture(t, { models: [], remote: [] });
  await assert.rejects(
    harnessOnly.run({
      credentialFactory: undefined,
      profileFactory: () => harnessProfile,
      apiFactory: async () => harnessOnly.api,
      allowUnverifiedEmptyCatalog: true,
    }),
    (error) => error.code === 'trae_credential_empty_catalog_unverified',
  );
  assert.equal(exists(harnessOnly.paths.state), false);
});

test('disconnected passes never resolve a credential profile', async (t) => {
  const remote = remoteEntry({ id: '66', name: 'Model A · Magpie' });
  const f = fixture(t, {
    control: false,
    models: [],
    remote: [remote],
    state: {
      version: 2,
      account: ACCOUNT,
      entries: { 'model-a': { id: '66', created: true, credentialFormat: 2 } },
      pending: null,
    },
  });
  let profileCalls = 0;
  const result = await f.run({
    credentialFactory: undefined,
    profileFactory: () => {
      profileCalls += 1;
      throw Object.assign(new Error('trae_credential_version_unsupported'), {
        code: 'trae_credential_version_unsupported',
      });
    },
    apiFactory: async () => f.api,
  });

  assert.equal(result.state, 'disconnected');
  assert.equal(Object.hasOwn(result, 'trust'), false);
  assert.equal(profileCalls, 0);
  assert.equal(f.api.count('update_custom_model'), 1);
  assert.deepEqual(f.api.lastCall('update_custom_model').body, { action: 'delete', id: 66 });
  assert.deepEqual(readJson(f.paths.state).entries, {});
});

test('production wiring: disconnected pending update omits empty sk and never resolves a profile', async (t) => {
  const harness = realApiHarness();
  const before = harness.normalize([{
    id: '88',
    model: 'model-a',
    provider: PROVIDER,
    name: 'Before Name',
    ak: 'test-only-before-ak',
    baseURL: ENDPOINT,
    status: true,
    authType: 0,
    detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 500 },
  }])[0];
  harness.remote.push(structuredClone(before));

  const desired = modelRequest(MODEL_A, ENDPOINT, 'test-only-new-ak');
  const body = {
    action: 'update',
    id: '88',
    ak: desired.ak,
    provider: desired.provider,
    model_name: desired.model_name,
    status: true,
    auth_type: 0,
    region: '',
    sk: '',
    base_url: desired.base_url,
    custom_model_type: '',
    config_detail: desired.config_detail,
    display_name: desired.display_name,
  };
  const f = fixture(t, {
    control: false,
    models: [],
    state: {
      version: 2,
      account: ACCOUNT,
      entries: { 'model-a': { id: '88', created: true, last: 'stale', credentialFormat: 2 } },
      pending: {
        kind: 'update',
        model: 'model-a',
        before: structuredClone(before),
        body,
        credentialFormat: 2,
      },
    },
  });
  let profileCalls = 0;
  const result = await f.run({
    credentialFactory: undefined,
    profileFactory: () => {
      profileCalls += 1;
      throw Object.assign(new Error('trae_credential_version_unsupported'), {
        code: 'trae_credential_version_unsupported',
      });
    },
    apiFactory: harness.apiFactory,
  });

  assert.equal(result.state, 'disconnected');
  assert.equal(profileCalls, 0);
  assert.equal(harness.encodeCalls, 0);
  const updates = harness.requests.filter((entry) => entry.url.endsWith('/update_custom_model'));
  assert.equal(updates.length, 2);
  assert.equal(updates[0].body.action, 'update');
  assert.equal(Object.hasOwn(updates[0].body, 'sk'), false);
  assert.equal(updates[0].body.display_name, desired.display_name);
  assert.equal(updates[1].body.action, 'delete');
  assert.equal(Object.hasOwn(updates[1].body, 'sk'), false);
  assert.equal(harness.remote.length, 0);
  const journal = readJson(f.paths.state);
  assert.deepEqual(journal.entries, {});
  assert.equal(journal.pending, null);
  assert.equal(readJson(f.paths.status).state, 'disconnected');
});

test('production wiring: disconnected release-restore pending update never encodes', async (t) => {
  const harness = realApiHarness();
  const current = harness.normalize([{
    id: '90',
    model: 'model-a',
    provider: PROVIDER,
    name: 'Model A · Magpie',
    ak: 'test-only-magpie-ak',
    baseURL: ENDPOINT,
    status: true,
    authType: 0,
    detail: modelRequest(MODEL_A, ENDPOINT, 'test-only-magpie-ak').config_detail,
  }])[0];
  const original = harness.normalize([{
    id: '90',
    model: 'model-a',
    provider: PROVIDER,
    name: 'Original Name',
    ak: 'test-only-original-ak',
    baseURL: ENDPOINT,
    status: true,
    authType: 0,
    detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 500 },
  }])[0];
  harness.remote.push(structuredClone(current));

  const restoreBody = {
    action: 'update',
    id: 90,
    ak: original.ak,
    provider: original.provider,
    model_name: original.model,
    status: original.status,
    auth_type: original.authType ?? 0,
    region: '',
    base_url: original.baseURL,
    custom_model_type: '',
    config_detail: original.detail,
    display_name: original.name,
  };
  const f = fixture(t, {
    control: false,
    models: [],
    state: {
      version: 2,
      account: ACCOUNT,
      entries: { 'model-a': { id: '90', created: false, before: structuredClone(original), last: 'stale' } },
      pending: {
        kind: 'update',
        model: 'model-a',
        before: structuredClone(current),
        body: restoreBody,
        release: true,
      },
    },
  });
  let profileCalls = 0;
  const result = await f.run({
    credentialFactory: undefined,
    profileFactory: () => {
      profileCalls += 1;
      throw Object.assign(new Error('trae_credential_version_unsupported'), {
        code: 'trae_credential_version_unsupported',
      });
    },
    apiFactory: harness.apiFactory,
  });

  assert.equal(result.state, 'disconnected');
  assert.equal(profileCalls, 0);
  assert.equal(harness.encodeCalls, 0);
  const updates = harness.requests.filter((entry) => entry.url.endsWith('/update_custom_model'));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].body.action, 'update');
  assert.equal(Object.hasOwn(updates[0].body, 'sk'), false);
  assert.equal(updates[0].body.display_name, 'Original Name');
  assert.equal(harness.remote[0].name, 'Original Name');
  assert.equal(harness.remote[0].ak, original.ak);
  const journal = readJson(f.paths.state);
  assert.deepEqual(journal.entries, {});
  assert.equal(journal.pending, null);
});

test('production wiring: connected pending update replay still encodes the empty sk', async (t) => {
  const profile = evergreenProfile({ trust: 'verified', verified: true });
  const f = fixture(t, { models: [MODEL_A] });
  const ak = localCredential(f.paths.credential, { profile, mode: 'native' });
  const desired = modelRequest(MODEL_A, ENDPOINT, ak);
  const harness = realApiHarness();
  const current = harness.normalize([{
    id: '88',
    model: desired.model_name,
    provider: desired.provider,
    name: desired.display_name,
    ak: desired.ak,
    baseURL: desired.base_url,
    status: true,
    authType: 0,
    detail: desired.config_detail,
  }])[0];
  harness.remote.push(structuredClone(current));

  const body = {
    action: 'update',
    id: '88',
    ak: desired.ak,
    provider: desired.provider,
    model_name: desired.model_name,
    status: true,
    auth_type: 0,
    region: '',
    sk: '',
    base_url: desired.base_url,
    custom_model_type: '',
    config_detail: desired.config_detail,
    display_name: desired.display_name,
  };
  writeJson(f.paths.state, {
    version: 2,
    account: ACCOUNT,
    entries: { 'model-a': { id: '88', created: true, last: 'stale', credentialFormat: 2 } },
    pending: {
      kind: 'update',
      model: 'model-a',
      before: structuredClone(current),
      body,
      credentialFormat: 2,
    },
  });

  const result = await f.run({
    credentialFactory: undefined,
    profileFactory: () => profile,
    apiFactory: harness.apiFactory,
  });

  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'verified');
  assert.equal(harness.encodeCalls, 1);
  const updates = harness.requests.filter((entry) => entry.url.endsWith('/update_custom_model'));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].body.action, 'update');
  assert.equal(typeof updates[0].body.sk, 'string');
  assert.notEqual(updates[0].body.sk, '');
  assert.equal(decodeCredential(updates[0].body.sk, profile), '');
  assert.equal(readJson(f.paths.state).pending, null);
  assert.equal(readJson(f.paths.status).trust, 'verified');
});

test('sync forwards cached trust and skips verification for plaintext mode', async (t) => {
  const cachedProfile = evergreenProfile({ trust: 'cached', verified: true });
  const cachedFixture = fixture(t, { models: [], remote: [] });
  const cachedResult = await cachedFixture.run({
    credentialFactory: undefined,
    profileFactory: () => cachedProfile,
    apiFactory: async () => cachedFixture.api,
  });
  assert.equal(cachedResult.trust, 'cached');
  assert.equal(readJson(cachedFixture.paths.status).trust, 'cached');
  assert.equal(exists(cachedFixture.paths.verifiedBuilds), false);

  const previous = process.env[ENV.credentialMode];
  t.after(() => {
    if (previous === undefined) delete process.env[ENV.credentialMode];
    else process.env[ENV.credentialMode] = previous;
  });
  process.env[ENV.credentialMode] = 'plaintext';
  const plain = fixture(t, { models: [MODEL_A], remote: [] });
  let profileCalls = 0;
  const plainResult = await plain.run({
    credentialFactory: undefined,
    profileFactory: () => {
      profileCalls += 1;
      throw Object.assign(new Error('trae_credential_unavailable'), { code: 'trae_credential_unavailable' });
    },
    apiFactory: async () => plain.api,
  });
  assert.equal(plainResult.state, 'synced');
  assert.equal(Object.hasOwn(plainResult, 'trust'), false);
  assert.equal(profileCalls, 0);
  assert.equal(plain.api.count('add_custom_model'), 1);
  assert.equal(plain.api.lastCall('add_custom_model').body.ak, LOCAL_TOKEN);
  assert.equal(exists(plain.paths.verifiedBuilds), false);
});
