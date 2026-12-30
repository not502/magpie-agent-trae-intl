// Skeleton contract tests. They assert the frozen decisions and the export
// surface only; module behaviour is covered by the implementation tests that
// replace/extend this file. No test may read real Trae or Magpie credentials.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = file => readFileSync(path.join(ROOT, file), 'utf8');
const pkg = JSON.parse(read('package.json'));
const svg = readFileSync(path.join(ROOT, 'assets/trae.svg'));
const dataUri = 'data:image/svg+xml;base64,' + svg.toString('base64');

const constants = await import('../src/constants.mjs');
const { agent, connect } = await import('../trae.agent.js');

test('package identity and entry points are fixed', () => {
  assert.equal(pkg.name, 'magpie-agent-trae-intl');
  assert.equal(pkg.version, '0.2.0');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.main, './index.mjs');
  assert.equal(pkg.license, 'LicenseRef-MITNC-1.0');
  const licenseText = read('LICENSE').replace(/\r\n/g, '\n');
  assert.match(licenseText, /^MIT \+ NO CLAUDE License \(MITNC-1\.0\)\nSPDX-License-Identifier: LicenseRef-MITNC-1\.0\n/);
  assert.match(licenseText, /^Copyright \(c\) 2026 magpie-agent-trae-intl contributors\n/m);
  assert.match(licenseText, /Copyright \(c\) 2026 Mirror \(Emao Studio\)\n/);
  assert.match(licenseText, /2\. NO CLAUDE EXCLUSION AND RESERVATION OF RIGHTS\./);
  assert.equal(pkg.engines.node, '>=20');
  assert.equal(pkg.bin['magpie-trae-intl'], './cli.mjs');
  assert.equal(constants.PRODUCT.name, pkg.name);
  assert.equal(constants.PRODUCT.version, pkg.version);
});

test('magpie metadata follows the host contract and fixed decisions', () => {
  assert.equal(pkg.magpie.agent, './trae.agent.js');
  assert.equal(pkg.magpie.name, 'Trae (International)');
  assert.equal(pkg.magpie.options.port, 3499);
  assert.equal(constants.DEFAULT_PORT, 3499);
  assert.equal(constants.AGENT_ID, 'trae-intl');
  assert.equal(constants.AGENT_NAME, 'Trae (International)');
  assert.equal(constants.CONFIG_DIR_NAME, 'magpie-trae-intl');
  assert.equal(constants.LOCAL_TOKEN, 'magpie-trae-intl-local-bridge-v1');
  assert.match(constants.LOCAL_TOKEN, /^[\x21-\x7e]+$/);
  assert.equal(typeof pkg.magpie.summary.en, 'string');
  assert.equal(typeof pkg.magpie.summary.zh, 'string');
  for (const value of Object.values(pkg.magpie.summary)) assert.ok(Buffer.byteLength(value) <= 300);
});

test('icon is byte-identical in package.json, the descriptor and assets/trae.svg', () => {
  assert.equal(pkg.magpie.icon, dataUri);
  assert.equal(agent.icon, dataUri);
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/);
});

test('descriptor is connect-only and uses the international data dirs', async () => {
  assert.equal(agent.id, constants.AGENT_ID);
  assert.equal(agent.name, constants.AGENT_NAME);
  assert.equal(agent.dir, '$APPDATA/Trae');
  assert.equal(agent.config, '~/.config/magpie-trae-intl/connection.json');
  assert.equal(agent.format, 'json');
  assert.deepEqual(agent.ua, []);
  assert.equal(Object.hasOwn(agent, 'model'), false, 'a connect-only agent must not declare model');
  assert.equal(typeof connect, 'function');
  assert.equal(agent.library.mcpFormat, 'claude');
  assert.equal(agent.library.instructions, '~/.trae/user_rules/magpie.md');
  assert.equal(agent.library.mcp, '$APPDATA/Trae/User/mcp.json');
  assert.equal(agent.library.skills, '~/.trae/skills');
  assert.deepEqual(Object.keys(await import('../trae.agent.js')).sort(), ['agent', 'connect']);
});

test('Bun entry exports exactly one plugin function', async () => {
  const namespace = await import('../index.mjs');
  assert.deepEqual(Object.keys(namespace), ['default']);
  assert.equal(typeof namespace.default, 'function');
});

test('src modules expose the documented surface', async () => {
  const expected = {
    '../src/paths.mjs': ['resolvePaths', 'resolveAppDir', 'readProduct', 'ensureConfigDir'],
    '../src/session.mjs': ['readSession', 'buildHeaders'],
    '../src/credential.mjs': ['readNativeCredentialProfile', 'encodeCredential', 'decodeCredential', 'localCredential', 'credentialMode', 'verifyCredentialProfileAgainstCatalog', 'recordVerifiedBuild'],
    '../src/api.mjs': ['TraeAPI', 'resolveOrigin'],
    '../src/state.mjs': ['syncPaths', 'readJson', 'writeJsonAtomic', 'withLock'],
    '../src/sync.mjs': ['syncModels', 'startModelSync', 'modelRequest'],
    '../src/bridge.mjs': ['createBridge', 'startHost', 'connectionPath'],
    '../src/client-refresh.mjs': ['installClientRefresh', 'restoreClient'],
    '../src/vendor/trae-client-codec.mjs': ['clientDecode'],
  };
  for (const [file, names] of Object.entries(expected)) {
    const namespace = await import(file);
    for (const name of names) assert.equal(typeof namespace[name], 'function', `${file} must export ${name}()`);
  }
  const bridge = await import('../src/bridge.mjs');
  assert.equal(bridge.DEFAULT_PORT, constants.DEFAULT_PORT);
  assert.equal(bridge.LOCAL_TOKEN, constants.LOCAL_TOKEN);
});

test('build allowlists are 64-char lowercase hex and fail closed by omission', async () => {
  const { MAIN_SHA256 } = await import('../src/client-refresh.mjs');
  // Credential and hot-refresh allowlists are separate: 3.6.38 and 3.6.46 are
  // credential-supported but not exposed for client-refresh writes yet.
  assert.deepEqual(Object.keys(MAIN_SHA256).sort(), ['3.6.20']);
  assert.equal(Object.hasOwn(MAIN_SHA256, '3.6.38'), false);
  assert.equal(Object.hasOwn(MAIN_SHA256, '3.6.46'), false);
  for (const digest of Object.values(MAIN_SHA256)) assert.match(digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(constants.VERIFIED_BUILDS).sort(), ['3.6.20', '3.6.38', '3.6.46']);

  const dual = constants.VERIFIED_BUILDS['3.6.20'];
  assert.equal(dual.layout, 'dual-dll');
  assert.equal(dual.layout, constants.CREDENTIAL_LAYOUT.dualDll);
  assert.match(dual.harness, /^[a-f0-9]{64}$/);
  assert.match(dual.aiAgent, /^[a-f0-9]{64}$/);
  assert.match(dual.mainJs, /^[a-f0-9]{64}$/);
  assert.equal(Number.isInteger(dual.mainJsSize) && dual.mainJsSize > 0, true);
  assert.equal(Object.hasOwn(dual, 'aadSha256'), false);

  for (const version of ['3.6.38', '3.6.46']) {
    const harnessOnly = constants.VERIFIED_BUILDS[version];
    assert.equal(harnessOnly.layout, 'harness-only');
    assert.equal(harnessOnly.layout, constants.CREDENTIAL_LAYOUT.harnessOnly);
    assert.match(harnessOnly.harness, /^[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(harnessOnly, 'aiAgent'), false);
    assert.match(harnessOnly.aadSha256, /^[a-f0-9]{64}$/);
    assert.match(harnessOnly.mainJs, /^[a-f0-9]{64}$/);
    assert.equal(Number.isInteger(harnessOnly.mainJsSize) && harnessOnly.mainJsSize > 0, true);
  }

  for (const [version, build] of Object.entries(constants.VERIFIED_BUILDS)) {
    assert.match(build.harness, /^[a-f0-9]{64}$/);
    assert.match(build.mainJs, /^[a-f0-9]{64}$/);
  }
  for (const [version, digest] of Object.entries(MAIN_SHA256)) {
    assert.equal(Object.hasOwn(constants.VERIFIED_BUILDS, version), true);
    assert.equal(digest, constants.VERIFIED_BUILDS[version].mainJs);
  }
  assert.equal(MAIN_SHA256['3.6.20'], dual.mainJs);
  assert.equal(Object.hasOwn(constants.MAIN_SHA256_TABLE, '3.6.38'), false);
  assert.equal(Object.hasOwn(constants.MAIN_SHA256_TABLE, '3.6.46'), false);
  assert.equal(constants.AAD_INSTRUCTION_PATTERN.leadingDigitBytes
    + constants.AAD_INSTRUCTION_PATTERN.trailingDigitBytes, constants.CRYPTO.aadBytes);
  assert.equal(constants.AAD_INSTRUCTION_PATTERN.totalBytes, 22);
  assert.equal(constants.DLL_MARKERS.harnessPrefixBytes, 84);
  assert.equal(constants.DLL_MARKERS.aiAgentPrefixBytes, 94);
  assert.equal(constants.CRYPTO.nonceBytes, 12);
  assert.equal(constants.CRYPTO.tagBytes, 16);
  assert.equal(constants.CRYPTO.aadBytes, 10);

  assert.deepEqual(constants.CREDENTIAL_TRUST, {
    verified: 'verified',
    cached: 'cached',
    evergreen: 'evergreen',
    cryptographicallyVerified: 'cryptographically_verified',
    emptyCatalogProvisional: 'empty_catalog_provisional',
  });
  assert.equal(constants.CREDENTIAL_EVERGREEN_PATTERN, '^3\\.6\\.\\d+$');
  assert.equal(constants.BUILD_CACHE_VERSION, 1);
  assert.equal(constants.ENV.strictBuildGuard, 'MAGPIE_TRAE_INTL_STRICT_BUILD_GUARD');
  assert.equal(constants.ENV.allowUnverifiedEmptyCatalog, 'MAGPIE_TRAE_INTL_ALLOW_UNVERIFIED_EMPTY_CATALOG');
  assert.equal(constants.ENV.port, 'MAGPIE_TRAE_INTL_PORT');
  assert.equal(constants.ENV.credentialMode, 'MAGPIE_TRAE_INTL_CREDENTIAL');
  assert.equal(constants.ENV.clientRefresh, 'MAGPIE_TRAE_INTL_CLIENT_REFRESH');
  assert.equal(constants.ENV.appOverride, 'MAGPIE_TRAE_INTL_APP');
});

test('refresh notifier channel matches the client contract', () => {
  const require = createRequire(import.meta.url);
  const notifier = require('../src/refresh-notifier.cjs');
  assert.equal(typeof notifier.startNotifier, 'function');
  assert.equal(notifier.CHANNEL, constants.HOT_REFRESH.mainToRenderer);
  assert.equal(constants.HOT_REFRESH.mainToRenderer, 'vscode:main::sandbox-icubeModelManagementChange');
});

test('files whitelist publishes runtime files only', () => {
  const files = pkg.files;
  for (const required of ['trae.agent.js', 'index.mjs', 'cli.mjs', 'restore.mjs', 'src', 'assets']) {
    assert.ok(files.includes(required), `files must include ${required}`);
  }
  for (const entry of files) {
    assert.doesNotMatch(entry, /^(docs|test|tests|scripts|\.reference|\.zcode|node_modules)\//, `files must not include ${entry}`);
  }
  for (const script of ['test', 'check', 'privacy', 'pack:check']) {
    assert.equal(typeof pkg.scripts[script], 'string', `missing npm script ${script}`);
  }
});
