// cli.mjs — exit codes and output for `status` and `models` when the bridge is
// unavailable, plus the live contract on a loopback bridge. A free ephemeral
// port is obtained per test; no fixed port is shared.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBridge } from '../src/bridge.mjs';
import { BRIDGE_NAME, CREDENTIAL_TRUST, ENV, LOCAL_TOKEN, STATUS_STATES } from '../src/constants.mjs';
import { createTempDir, exists, writeJson } from './helpers/temp.mjs';
import { closeServer, listen } from './helpers/http.mjs';
import { AAD, HARNESS_MARKER, KEY_HEX, SALT_HEX, harnessOnlyBytes } from './helpers/dll.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = path.join(ROOT, 'cli.mjs');

/**
 * @param {string[]} args
 * @param {{env?: Record<string, string|undefined>, timeoutMs?: number}} [options]
 */
function runCli(args, options = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, stdout, stderr, timedOut: true });
    }, options.timeoutMs ?? 15_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

/** Reserve and immediately release a loopback port for the CLI to dial. */
async function freePort() {
  const server = net.createServer();
  await listen(server);
  const { port } = server.address();
  await closeServer(server);
  return port;
}

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>} connection
 */
async function liveBridge(t, connection) {
  const dir = createTempDir(t, 'cli-bridge');
  const file = path.join(dir, 'connection.json');
  writeJson(file, connection);
  const bridge = createBridge({ file, port: 0 });
  const address = await bridge.listen();
  t.after(() => bridge.close());
  return { file, port: address.port };
}

/** @param {Record<string, unknown>[]} models */
function connection(models) {
  return {
    version: 2,
    baseURL: 'http://127.0.0.1:1/v1',
    gatewayKey: 'test-only-gateway-key',
    models,
  };
}

/** @param {Record<string, unknown>} result */
function assertNoSecrets(result) {
  for (const text of [result.stdout, result.stderr]) {
    assert.equal(text.includes('test-only-gateway-key'), false);
    assert.equal(text.includes(LOCAL_TOKEN), false);
  }
}

test('status exits 1 and explains the bridge is not answering', async (t) => {
  const port = await freePort();
  const home = createTempDir(t, 'cli-home');
  const result = await runCli(['status', '--port', String(port)], {
    env: { USERPROFILE: home, HOME: home },
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, new RegExp(`127\\.0\\.0\\.1:${port} is not answering`));
  assertNoSecrets(result);
});

test('models exits 1 and explains the bridge is not answering', async (t) => {
  const port = await freePort();
  const home = createTempDir(t, 'cli-home');
  const result = await runCli(['models', '--port', String(port)], {
    env: { USERPROFILE: home, HOME: home },
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, new RegExp(`127\\.0\\.0\\.1:${port} is not answering`));
  assertNoSecrets(result);
});

test('status prints the redacted health document from a live bridge', async (t) => {
  const bridge = await liveBridge(t, connection([{ id: 'model-a', name: 'Model A' }]));
  const home = createTempDir(t, 'cli-home');
  const result = await runCli(['status', '--port', String(bridge.port)], {
    env: { USERPROFILE: home, HOME: home },
  });

  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const health = JSON.parse(result.stdout);
  assert.equal(health.name, BRIDGE_NAME);
  assert.equal(health.connected, true);
  assert.equal(health.credential.mode, 'native');
  assert.equal(Object.hasOwn(health, 'models'), false);
  assertNoSecrets(result);
});

test('models prints the catalog array from a live bridge', async (t) => {
  const bridge = await liveBridge(t, connection([
    { id: 'model-a', name: 'Model A', context: 128000 },
    { id: 'model-b' },
  ]));
  const home = createTempDir(t, 'cli-home');
  const result = await runCli(['models', '--port', String(bridge.port)], {
    env: { USERPROFILE: home, HOME: home },
  });

  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const models = JSON.parse(result.stdout);
  assert.equal(Array.isArray(models), true);
  assert.deepEqual(models.map((model) => model.id), ['model-a', 'model-b']);
  assert.equal(models[0].name, 'Model A');
  assert.equal(models[1].name, 'model-b');
  assert.equal(Object.hasOwn(models[0], 'ak'), false);
  assertNoSecrets(result);
});

test('status rejects a server that answers with a different identity', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: 'not-the-bridge', ok: true }));
  });
  await listen(server);
  t.after(() => closeServer(server));
  const home = createTempDir(t, 'cli-home');
  const result = await runCli(['status', '--port', String(server.address().port)], {
    env: { USERPROFILE: home, HOME: home },
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /not answering/);
});

test('rejects an invalid port before contacting anything', async () => {
  for (const port of ['0', '65536', 'not-a-number']) {
    const result = await runCli(['status', '--port', port]);
    assert.equal(result.code, 1, port);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /invalid port/);
  }
});

test('prints usage for --help and unknown commands', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: magpie-trae-intl/);
  assert.equal(help.stderr, '');

  const unknown = await runCli(['no-such-command']);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /Usage: magpie-trae-intl/);
});

test('doctor keeps the hot-refresh allowlist separate from the credential allowlist', async (t) => {
  const home = createTempDir(t, 'cli-home');
  for (const [version, expected] of [['3.6.38', 'unsupported'], ['3.6.20', 'off']]) {
    const installDir = createTempDir(t, 'cli-doctor');
    const appDir = path.join(installDir, 'resources', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'Trae.exe'), 'test-only-exe');
    writeJson(path.join(appDir, 'product.json'), {
      applicationName: 'trae',
      providerCode: 'i18n',
      packageType: 'TRAE_I18N',
      appVersion: version,
    });
    const result = await runCli(['doctor'], {
      env: {
        USERPROFILE: home,
        HOME: home,
        // resolveDataDirs prefers an absolute APPDATA over HOME; isolate it so
        // doctor's readSession() can only look under the temporary home.
        APPDATA: home,
        LOCALAPPDATA: home,
        [ENV.appOverride]: installDir,
      },
    });
    assert.equal(result.timedOut, false, version);
    assert.equal(result.code, 0, version);
    assert.equal(result.stderr, '', version);
    const report = JSON.parse(result.stdout);
    assert.equal(report.product.appVersion, version);
    assert.equal(report.product.providerCode, 'i18n');
    assert.equal(report.credential.buildAllowed, true, version);
    assert.equal(report.clientRefresh, expected, version);
    assert.equal(report.session.signedIn, false, version);
    assert.equal(report.session.deviceKeys, 0, version);
    assertNoSecrets(result);
  }
});

/** Build a temporary install with Trae.exe, product.json and a synthetic harness.dll. */
function evergreenInstall(t, version = '3.6.99') {
  const installDir = createTempDir(t, 'cli-evergreen');
  const appDir = path.join(installDir, 'resources', 'app');
  const moduleDir = path.join(appDir, 'modules', 'ai-agent');
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'Trae.exe'), 'test-only-exe');
  writeJson(path.join(appDir, 'product.json'), {
    applicationName: 'trae',
    providerCode: 'i18n',
    packageType: 'TRAE_I18N',
    appVersion: version,
  });
  fs.writeFileSync(
    path.join(moduleDir, 'harness.dll'),
    harnessOnlyBytes(`${KEY_HEX}${SALT_HEX}`, HARNESS_MARKER, { aad: AAD }),
  );
  return installDir;
}

test('doctor reports evergreen and strict credential fields for an unlisted build', async (t) => {
  const home = createTempDir(t, 'cli-home');
  const installDir = evergreenInstall(t);
  const env = {
    USERPROFILE: home,
    HOME: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    [ENV.appOverride]: installDir,
    [ENV.strictBuildGuard]: undefined,
  };
  const open = await runCli(['doctor'], { env });
  assert.equal(open.timedOut, false);
  assert.equal(open.code, 0);
  assert.equal(open.stderr, '');
  const report = JSON.parse(open.stdout);
  assert.equal(report.product.appVersion, '3.6.99');
  assert.equal(report.credential.buildAllowed, false);
  assert.equal(report.credential.profileAvailable, true);
  assert.equal(report.credential.profileTrust, 'evergreen');
  assert.equal(report.credential.layout, 'harness-only');
  assert.equal(report.credential.strictBuildGuard, false);
  assert.equal(report.credential.profileCode, null);
  assert.equal(report.clientRefresh, 'unsupported');
  assert.equal(open.stdout.includes(installDir), false);
  assertNoSecrets(open);

  const strict = await runCli(['doctor'], {
    env: { ...env, [ENV.strictBuildGuard]: '1' },
  });
  assert.equal(strict.timedOut, false);
  assert.equal(strict.code, 0);
  assert.equal(strict.stderr, '');
  const strictReport = JSON.parse(strict.stdout);
  assert.equal(strictReport.product.appVersion, '3.6.99');
  assert.equal(strictReport.credential.buildAllowed, false);
  assert.equal(strictReport.credential.profileAvailable, false);
  assert.equal(strictReport.credential.profileTrust, null);
  assert.equal(strictReport.credential.layout, null);
  assert.equal(strictReport.credential.strictBuildGuard, true);
  assert.equal(strictReport.credential.profileCode, 'trae_credential_version_unsupported');
  assert.equal(strict.stdout.includes(installDir), false);
  assertNoSecrets(strict);
});

test('cli sync failure only prints the machine code and does not rewrite status', async (t) => {
  const home = createTempDir(t, 'cli-home');
  writeJson(path.join(home, '.config', 'magpie-trae-intl', 'connection.json'), connection([
    { id: 'model-a', name: 'Model A' },
  ]));
  const result = await runCli(['sync'], {
    env: {
      USERPROFILE: home,
      HOME: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      [ENV.appOverride]: undefined,
      [ENV.port]: '1',
    },
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
  const payload = JSON.parse(result.stdout);
  assert.equal(typeof payload.error, 'string');
  assert.match(payload.error, /^[a-z][a-z0-9_]*$/);
  assert.equal(
    exists(path.join(home, '.config', 'magpie-trae-intl', 'sync-status.json')),
    false,
  );
  assertNoSecrets(result);
});

test('cli sync sanitizer forwards only whitelisted trust values', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  const start = source.indexOf('function sanitizeWarnings');
  const end = source.indexOf('async function commandSync');
  assert.equal(start >= 0 && end > start, true);
  const context = {
    STATUS_STATES,
    SHA256: /^[a-f0-9]{64}$/,
    CREDENTIAL_TRUST_VALUES: new Set(Object.values(CREDENTIAL_TRUST)),
    Number,
  };
  vm.runInNewContext(
    `${source.slice(start, end)}; globalThis.sanitizeSyncResult = sanitizeSyncResult;`,
    context,
  );
  const base = {
    state: 'synced',
    models: 2,
    warnings: [],
    revision: 'a'.repeat(64),
    updatedAt: '2026-01-01T00:00:00.000Z',
    origin: 'core-normal.trae.ai',
  };
  for (const trust of Object.values(CREDENTIAL_TRUST)) {
    const sanitized = context.sanitizeSyncResult({ ...base, trust });
    assert.equal(sanitized.trust, trust);
  }
  for (const trust of ['bogus', 'VERIFIED', '', 42, null]) {
    const sanitized = context.sanitizeSyncResult({ ...base, trust });
    assert.equal(Object.hasOwn(sanitized, 'trust'), false, String(trust));
  }
  const clean = context.sanitizeSyncResult(base);
  assert.equal(Object.hasOwn(clean, 'trust'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(clean)), base);
});
