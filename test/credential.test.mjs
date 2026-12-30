// src/credential.mjs — profile extraction from synthetic DLL buffers, AES-GCM
// envelope round-trips, cache reuse, self-check failure and plaintext mode.
// All key material is synthesized in a random os.tmpdir() folder; nothing here
// reads the installed Trae DLLs or any real credential.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  credentialMode,
  decodeCredential,
  encodeCredential,
  localCredential,
  readNativeCredentialProfile,
  recordVerifiedBuild,
  verifyCredentialProfileAgainstCatalog,
} from '../src/credential.mjs';
import { BUILD_CACHE_VERSION, CREDENTIAL_TRUST, CRYPTO, ENV, LOCAL_TOKEN } from '../src/constants.mjs';
import { createTempDir, exists, readJson, writeJson } from './helpers/temp.mjs';
import {
  AI_AGENT_MARKER,
  AI_SALT_HEX,
  AAD,
  HARNESS_MARKER,
  KEY_HEX,
  SALT_HEX,
  aadInstructionBytes,
  dllBytes,
  harnessOnlyBytes,
  keyMaterial,
  sha256Hex,
} from './helpers/dll.mjs';

const VERSION = '9.9.9';
const HARNESS_ONLY_VERSION = '3.6.38';

/**
 * @param {import('node:test').TestContext} t
 * @param {{ harnessPrefix?: string, aiAgentPrefix?: string, harness?: Buffer, aiAgent?: Buffer, writeHarness?: boolean, writeAiAgent?: boolean, version?: string }} [options]
 */
function fakeInstall(t, options = {}) {
  const material = keyMaterial({
    keyHex: options.keyHex,
    saltHex: options.saltHex,
    aiSaltHex: options.aiSaltHex,
  });
  const harnessPrefix = options.harnessPrefix ?? material.harnessPrefix;
  const aiAgentPrefix = options.aiAgentPrefix ?? material.aiAgentPrefix;
  const harness = options.harness ?? dllBytes(harnessPrefix, HARNESS_MARKER, {
    before: 'harness-prelude',
    after: 'harness-epilogue',
  });
  const aiAgent = options.aiAgent ?? dllBytes(aiAgentPrefix, AI_AGENT_MARKER, {
    before: 'ai-agent-prelude',
    after: 'ai-agent-epilogue',
  });
  const version = options.version ?? VERSION;
  const dir = createTempDir(t, 'credential');
  const appDir = path.join(dir, 'app');
  const moduleDir = path.join(appDir, 'modules', 'ai-agent');
  fs.mkdirSync(moduleDir, { recursive: true });
  writeJson(path.join(appDir, 'product.json'), { appVersion: version, providerCode: 'i18n' });
  if (options.writeHarness !== false) fs.writeFileSync(path.join(moduleDir, 'harness.dll'), harness);
  if (options.writeAiAgent !== false) fs.writeFileSync(path.join(moduleDir, 'ai_agent.dll'), aiAgent);
  const builds = { [version]: { harness: sha256Hex(harness), aiAgent: sha256Hex(aiAgent) } };
  return { dir, appDir, harness, aiAgent, builds, harnessPrefix, aiAgentPrefix };
}

/**
 * Synthetic harness-only fixture: 84-hex prefix + harness marker + one AAD
 * immediate instruction, with no ai_agent.dll unless explicitly requested.
 * All hashes, keys and AAD digits are synthesized (never real build values).
 * @param {import('node:test').TestContext} t
 * @param {{
 *   harnessPrefix?: string,
 *   harness?: Buffer,
 *   writeHarness?: boolean,
 *   writeAiAgent?: boolean,
 *   aad?: string,
 *   aadSha256?: string,
 *   version?: string,
 * }} [options]
 */
function fakeHarnessOnlyInstall(t, options = {}) {
  const prefix = options.harnessPrefix ?? `${KEY_HEX}${SALT_HEX}`;
  const aad = options.aad ?? AAD;
  const harness = options.harness ?? harnessOnlyBytes(prefix, HARNESS_MARKER, {
    before: 'harness-prelude',
    aad,
    after: 'harness-epilogue',
  });
  const version = options.version ?? HARNESS_ONLY_VERSION;
  const dir = createTempDir(t, 'credential-harness-only');
  const appDir = path.join(dir, 'app');
  const moduleDir = path.join(appDir, 'modules', 'ai-agent');
  fs.mkdirSync(moduleDir, { recursive: true });
  writeJson(path.join(appDir, 'product.json'), { appVersion: version, providerCode: 'i18n' });
  if (options.writeHarness !== false) fs.writeFileSync(path.join(moduleDir, 'harness.dll'), harness);
  if (options.writeAiAgent === true) {
    fs.writeFileSync(path.join(moduleDir, 'ai_agent.dll'), Buffer.from('harness-only-ignored', 'ascii'));
  }
  const builds = {
    [version]: {
      layout: 'harness-only',
      harness: sha256Hex(harness),
      aadSha256: options.aadSha256 ?? sha256Hex(Buffer.from(aad, 'ascii')),
    },
  };
  return { dir, appDir, harness, builds, prefix, aad, version };
}

/** Expected profile key: harness key bytes with the first 8 XORed with the salt. */
function expectedKey() {
  const key = Buffer.from(KEY_HEX, 'hex');
  const salt = Buffer.from(SALT_HEX, 'hex');
  for (let index = 0; index < CRYPTO.keyXorBytes; index++) key[index] ^= salt[index];
  return key;
}

/** @param {string} code */
function throwsCode(code) {
  return (error) => {
    assert.equal(error.code, code);
    return true;
  };
}

test('derives the AES-256-GCM profile from synthetic DLLs and caches it', (t) => {
  const install = fakeInstall(t);
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });

  assert.equal(profile.version, VERSION);
  assert.equal(profile.id, `trae-intl-${VERSION}:${install.builds[VERSION].harness}`);
  assert.equal(profile.identity, `${VERSION}|${[
    path.join(install.appDir, 'modules', 'ai-agent', 'harness.dll'),
    path.join(install.appDir, 'modules', 'ai-agent', 'ai_agent.dll'),
  ].map((file) => {
    const stat = fs.statSync(file);
    return `${file}:${stat.size}:${stat.mtimeMs}`;
  }).join('|')}`);
  assert.equal(Buffer.isBuffer(profile.key), true);
  assert.equal(profile.key.length, CRYPTO.keyBytes);
  assert.deepEqual(profile.key, expectedKey());
  assert.equal(Buffer.isBuffer(profile.aad), true);
  assert.equal(profile.aad.toString('ascii'), AAD);
  assert.equal(profile.aad.length, CRYPTO.aadBytes);
  assert.equal(profile.harnessSha256, install.builds[VERSION].harness);
  assert.equal(profile.aiAgentSha256, install.builds[VERSION].aiAgent);
  assert.equal(Object.isFrozen(profile), true);

  // The in-memory cache is keyed by version + file size/mtime.
  assert.equal(readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds }), profile);
});

test('finds a marker and its 84-byte prefix across the 1 MiB scan boundary', (t) => {
  const material = keyMaterial();
  const chunk = 1024 * 1024;
  const before = 'p'.repeat(chunk - 10 - material.harnessPrefix.length);
  const harness = dllBytes(material.harnessPrefix, HARNESS_MARKER, { before });
  const install = fakeInstall(t, { harness });
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  assert.deepEqual(profile.key, expectedKey());
  assert.equal(profile.aad.toString('ascii'), AAD);
});

test('derives the harness-only 3.6.38 profile without ai_agent.dll and caches it', (t) => {
  const install = fakeHarnessOnlyInstall(t);
  const moduleDir = path.join(install.appDir, 'modules', 'ai-agent');
  const harnessFile = path.join(moduleDir, 'harness.dll');
  assert.equal(exists(path.join(moduleDir, 'ai_agent.dll')), false);
  assert.equal(exists(harnessFile), true);

  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  assert.equal(profile.version, HARNESS_ONLY_VERSION);
  assert.equal(profile.id, `trae-intl-${HARNESS_ONLY_VERSION}:${install.builds[HARNESS_ONLY_VERSION].harness}`);
  const stat = fs.statSync(harnessFile);
  assert.equal(profile.identity, `${HARNESS_ONLY_VERSION}|${harnessFile}:${stat.size}:${stat.mtimeMs}`);
  assert.equal(profile.identity.includes('ai_agent.dll'), false);
  assert.equal(Buffer.isBuffer(profile.key), true);
  assert.equal(profile.key.length, CRYPTO.keyBytes);
  assert.deepEqual(profile.key, expectedKey());
  assert.equal(Buffer.isBuffer(profile.aad), true);
  assert.equal(profile.aad.toString('ascii'), AAD);
  assert.equal(profile.aad.length, CRYPTO.aadBytes);
  assert.equal(profile.harnessSha256, install.builds[HARNESS_ONLY_VERSION].harness);
  assert.equal(profile.aiAgentSha256, null);
  assert.equal(profile.aadSha256, sha256Hex(Buffer.from(AAD, 'ascii')));
  assert.equal(Object.isFrozen(profile), true);

  // The in-memory cache hit only tracks/compares the harness file.
  assert.equal(readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds }), profile);

  // A foreign ai_agent.dll is ignored by the harness-only layout.
  const stray = fakeHarnessOnlyInstall(t, { writeAiAgent: true });
  const strayProfile = readNativeCredentialProfile({ appDir: stray.appDir, builds: stray.builds });
  assert.equal(strayProfile.aiAgentSha256, null);
  assert.equal(strayProfile.identity.includes('ai_agent.dll'), false);

  // A changed allowlisted AAD digest must not reuse the cached profile.
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: install.appDir,
      builds: {
        [HARNESS_ONLY_VERSION]: { ...install.builds[HARNESS_ONLY_VERSION], aadSha256: '0'.repeat(64) },
      },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );
});

test('finds the harness-only AAD instruction across the 1 MiB scan boundary', (t) => {
  const prefix = `${KEY_HEX}${SALT_HEX}`;
  const chunk = 1024 * 1024;
  const split = 11;
  const instruction = aadInstructionBytes(AAD);
  const paddingLength = chunk - split
    - Buffer.byteLength(prefix, 'ascii')
    - Buffer.byteLength(HARNESS_MARKER, 'ascii');
  const harness = harnessOnlyBytes(prefix, HARNESS_MARKER, { between: 'p'.repeat(paddingLength) });
  assert.equal(harness.indexOf(instruction), chunk - split);
  const install = fakeHarnessOnlyInstall(t, { harness });
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  assert.deepEqual(profile.key, expectedKey());
  assert.equal(profile.aad.toString('ascii'), AAD);
  assert.equal(profile.aadSha256, sha256Hex(Buffer.from(AAD, 'ascii')));
});

test('rejects malformed, missing, duplicated or unallowlisted harness-only AAD profiles', (t) => {
  const prefix = `${KEY_HEX}${SALT_HEX}`;

  const missingInstruction = fakeHarnessOnlyInstall(t, {
    harness: harnessOnlyBytes(prefix, HARNESS_MARKER, { aadRepeat: 0 }),
  });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: missingInstruction.appDir, builds: missingInstruction.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const duplicatedInstruction = fakeHarnessOnlyInstall(t, {
    harness: harnessOnlyBytes(prefix, HARNESS_MARKER, { aadRepeat: 2 }),
  });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: duplicatedInstruction.appDir, builds: duplicatedInstruction.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const nonDigits = 'abcdefghij';
  const malformedInstruction = fakeHarnessOnlyInstall(t, {
    harness: harnessOnlyBytes(prefix, HARNESS_MARKER, { aad: nonDigits }),
    aad: nonDigits,
  });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: malformedInstruction.appDir, builds: malformedInstruction.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const missingMarker = fakeHarnessOnlyInstall(t, {
    harness: Buffer.concat([
      Buffer.from(prefix, 'ascii'),
      aadInstructionBytes(AAD),
    ]),
  });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: missingMarker.appDir, builds: missingMarker.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const badShape = fakeHarnessOnlyInstall(t, { harnessPrefix: 'z'.repeat(84) });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: badShape.appDir, builds: badShape.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const valid = fakeHarnessOnlyInstall(t);
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: valid.appDir,
      builds: {
        [HARNESS_ONLY_VERSION]: { ...valid.builds[HARNESS_ONLY_VERSION], harness: '0'.repeat(64) },
      },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: valid.appDir,
      builds: {
        [HARNESS_ONLY_VERSION]: { ...valid.builds[HARNESS_ONLY_VERSION], aadSha256: '0'.repeat(64) },
      },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: valid.appDir,
      builds: {
        [HARNESS_ONLY_VERSION]: {
          layout: 'harness-only',
          harness: valid.builds[HARNESS_ONLY_VERSION].harness,
        },
      },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );
});

test('reports a missing harness-only harness.dll as trae_installation_unavailable', (t) => {
  const install = fakeHarnessOnlyInstall(t, { writeHarness: false });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds }),
    throwsCode('trae_installation_unavailable'),
  );
});

test('accepts an explicit dual-dll layout and infers it when omitted', (t) => {
  const install = fakeInstall(t);
  const builds = { [VERSION]: { layout: 'dual-dll', ...install.builds[VERSION] } };
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds });
  assert.deepEqual(profile.key, expectedKey());
  assert.equal(profile.aad.toString('ascii'), AAD);
  assert.equal(profile.aiAgentSha256, install.builds[VERSION].aiAgent);
});

test('rejects builds outside the allowlist or with mismatched digests', (t) => {
  const install = fakeInstall(t);
  assert.throws(
    () => readNativeCredentialProfile({ appDir: install.appDir, builds: {} }),
    throwsCode('trae_credential_version_unsupported'),
  );
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: install.appDir,
      builds: { [VERSION]: { harness: 'f'.repeat(64), aiAgent: install.builds[VERSION].aiAgent } },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );
  assert.throws(
    () => readNativeCredentialProfile({ appDir: install.appDir, builds: { [VERSION]: { harness: '', aiAgent: '' } } }),
    throwsCode('trae_credential_build_unsupported'),
  );
});

test('reports a missing installation or DLL as trae_installation_unavailable', (t) => {
  const install = fakeInstall(t, { writeHarness: false });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds }),
    throwsCode('trae_installation_unavailable'),
  );
});

test('rejects duplicated or prefix-less markers as trae_credential_profile_unknown', (t) => {
  const material = keyMaterial();
  const duplicate = dllBytes(material.harnessPrefix, HARNESS_MARKER, { repeat: 2 });
  const duplicated = fakeInstall(t, { harness: duplicate });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: duplicated.appDir, builds: duplicated.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const early = dllBytes('short', HARNESS_MARKER, { before: 'x' });
  const prefixLess = fakeInstall(t, { harness: early });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: prefixLess.appDir, builds: prefixLess.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );
});

test('rejects malformed prefixes and cross-file invariant violations', (t) => {
  const nonHex = fakeInstall(t, { harnessPrefix: 'z'.repeat(84) });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: nonHex.appDir, builds: nonHex.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const mismatched = fakeInstall(t, {
    harnessPrefix: `${'a'.repeat(64)}${SALT_HEX}`,
    aiAgentPrefix: `${'d'.repeat(64)}${AAD}${AI_SALT_HEX}`,
  });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: mismatched.appDir, builds: mismatched.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );

  const badAiSalt = fakeInstall(t, {
    harnessPrefix: `${'a'.repeat(64)}${SALT_HEX}`,
    aiAgentPrefix: `${'a'.repeat(64)}${AAD}${'x'.repeat(20)}`,
  });
  assert.throws(
    () => readNativeCredentialProfile({ appDir: badAiSalt.appDir, builds: badAiSalt.builds }),
    throwsCode('trae_credential_profile_unknown'),
  );
});

test('AES-GCM envelope round-trips and rejects malformed input', (t) => {
  const install = fakeInstall(t);
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  const value = 'test-only-placeholder';

  const first = encodeCredential(value, profile);
  const second = encodeCredential(value, profile);
  assert.notEqual(first, second);
  assert.equal(decodeCredential(first, profile), value);
  assert.equal(decodeCredential(second, profile), value);

  const nonce = Buffer.alloc(CRYPTO.nonceBytes, 7);
  const deterministic = encodeCredential(value, profile, nonce);
  assert.equal(decodeCredential(deterministic, profile), value);
  assert.equal(decodeCredential(encodeCredential(value, profile, nonce), profile), value);

  const empty = encodeCredential('', profile);
  assert.equal(Buffer.from(empty, 'base64').length, CRYPTO.nonceBytes + CRYPTO.tagBytes);
  assert.equal(empty.length, CRYPTO.emptyEnvelopeBase64Chars);
  assert.equal(decodeCredential(empty, profile), '');

  assert.throws(() => encodeCredential(42, profile), throwsCode('trae_credential_input_invalid'));
  assert.throws(() => encodeCredential('', { ...profile, key: Buffer.alloc(31, 1) }), throwsCode('trae_credential_input_invalid'));
  assert.throws(() => encodeCredential('', profile, Buffer.alloc(11, 1)), throwsCode('trae_credential_input_invalid'));
  assert.throws(() => encodeCredential('', profile, 'not-a-buffer'), throwsCode('trae_credential_input_invalid'));

  for (const bad of ['', 'not-base64!!', Buffer.alloc(10, 1).toString('base64'), `${first}\n`]) {
    assert.throws(() => decodeCredential(bad, profile), throwsCode('trae_credential_invalid'));
  }

  const bytes = Buffer.from(first, 'base64');
  bytes[bytes.length - 1] ^= 0xff;
  assert.throws(() => decodeCredential(bytes.toString('base64'), profile), throwsCode('trae_credential_invalid'));
  assert.throws(
    () => decodeCredential(first, { ...profile, key: Buffer.alloc(32, 9) }),
    throwsCode('trae_credential_invalid'),
  );
  assert.throws(() => decodeCredential(first, { key: Buffer.alloc(31), aad: Buffer.alloc(10) }), throwsCode('trae_credential_invalid'));
});

test('decode errors never echo the input value', (t) => {
  const install = fakeInstall(t);
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  const value = 'test-only-placeholder';
  const envelope = encodeCredential(value, profile);
  const bytes = Buffer.from(envelope, 'base64');
  bytes[bytes.length - 3] ^= 0x01;
  const tampered = bytes.toString('base64');
  try {
    decodeCredential(tampered, profile);
    assert.fail('expected decodeCredential to throw');
  } catch (error) {
    assert.equal(error.code, 'trae_credential_invalid');
    assert.equal(error.message, 'trae_credential_invalid');
    assert.equal(error.message.includes(value), false);
    assert.equal(error.message.includes(tampered.slice(0, 8)), false);
  }
});

test('localCredential writes, reuses and repairs the native cache', (t) => {
  const install = fakeInstall(t);
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  const file = path.join(createTempDir(t, 'credential-cache'), 'local-credential.json');

  const first = localCredential(file, { profile, mode: 'native' });
  assert.equal(decodeCredential(first, profile), LOCAL_TOKEN);
  const cached = readJson(file);
  assert.equal(cached.version, CRYPTO.cacheVersion);
  assert.equal(cached.mode, 'native');
  assert.equal(cached.profile, profile.id);
  assert.equal(cached.ak, first);

  assert.equal(localCredential(file, { profile, mode: 'native' }), first);

  // A stale envelope is regenerated, not trusted.
  const stale = Buffer.alloc(CRYPTO.nonceBytes + CRYPTO.tagBytes, 3).toString('base64');
  writeJson(file, { version: CRYPTO.cacheVersion, mode: 'native', profile: profile.id, ak: stale });
  const repaired = localCredential(file, { profile, mode: 'native' });
  assert.notEqual(repaired, stale);
  assert.equal(decodeCredential(repaired, profile), LOCAL_TOKEN);
  assert.equal(readJson(file).ak, repaired);

  // A cache is reused whenever the current profile decrypts its envelope back
  // to LOCAL_TOKEN; the recorded profile id is diagnostic, not a reuse gate.
  writeJson(file, { version: CRYPTO.cacheVersion, mode: 'native', profile: 'other-profile', ak: first });
  assert.equal(localCredential(file, { profile, mode: 'native' }), first);
  assert.equal(readJson(file).profile, 'other-profile');
  assert.equal(decodeCredential(readJson(file).ak, profile), LOCAL_TOKEN);

  // An envelope the current profile cannot decrypt is regenerated.
  const foreign = encodeCredential(LOCAL_TOKEN, { ...profile, key: Buffer.alloc(CRYPTO.keyBytes, 9) });
  writeJson(file, { version: CRYPTO.cacheVersion, mode: 'native', profile: profile.id, ak: foreign });
  const rotated = localCredential(file, { profile, mode: 'native' });
  assert.notEqual(rotated, foreign);
  assert.equal(decodeCredential(rotated, profile), LOCAL_TOKEN);
  assert.equal(readJson(file).profile, profile.id);
  assert.equal(readJson(file).ak, rotated);
});

test('localCredential reuses a 3.6.20 cache under a compatible 3.6.38 profile', (t) => {
  const dual = fakeInstall(t, { version: '3.6.20' });
  const harnessOnly = fakeHarnessOnlyInstall(t, { version: HARNESS_ONLY_VERSION });
  const dualProfile = readNativeCredentialProfile({ appDir: dual.appDir, builds: dual.builds });
  const harnessOnlyProfile = readNativeCredentialProfile({
    appDir: harnessOnly.appDir,
    builds: harnessOnly.builds,
  });
  assert.notEqual(dualProfile.id, harnessOnlyProfile.id);
  assert.deepEqual(dualProfile.key, harnessOnlyProfile.key);
  assert.deepEqual(dualProfile.aad, harnessOnlyProfile.aad);

  const file = path.join(createTempDir(t, 'credential-cache'), 'local-credential.json');
  const cached = localCredential(file, { profile: dualProfile, mode: 'native' });
  assert.equal(readJson(file).profile, dualProfile.id);
  assert.equal(decodeCredential(cached, harnessOnlyProfile), LOCAL_TOKEN);

  // Upgrade to 3.6.38: the existing envelope still decrypts to LOCAL_TOKEN, so
  // it is reused verbatim instead of rotating AK and triggering model updates.
  const reused = localCredential(file, { profile: harnessOnlyProfile, mode: 'native' });
  assert.equal(reused, cached);
  assert.equal(decodeCredential(reused, harnessOnlyProfile), LOCAL_TOKEN);
  assert.equal(readJson(file).ak, cached);
  assert.equal(readJson(file).profile, dualProfile.id);
});

test('localCredential reports an unreadable cache and unusable profiles', (t) => {
  const install = fakeInstall(t);
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  const dir = createTempDir(t, 'credential-cache');
  const file = path.join(dir, 'local-credential.json');

  fs.writeFileSync(file, '{not json');
  assert.throws(() => localCredential(file, { profile, mode: 'native' }), throwsCode('trae_credential_cache_unreadable'));

  assert.throws(
    () => localCredential(file, { profile: { key: Buffer.alloc(31), aad: Buffer.alloc(10) }, mode: 'native' }),
    throwsCode('trae_credential_unavailable'),
  );
  assert.throws(() => localCredential(file, { profile, mode: 'weird' }), throwsCode('trae_credential_mode_invalid'));
});

test('localCredential fails closed when the self-check cannot verify the envelope', (t) => {
  const file = path.join(createTempDir(t, 'credential-cache'), 'local-credential.json');
  const key = Buffer.alloc(CRYPTO.keyBytes, 7);
  const aads = [Buffer.from('0123456789', 'ascii'), Buffer.from('9876543210', 'ascii')];
  let reads = 0;
  const profile = {
    id: 'test-only-profile',
    get key() {
      return key;
    },
    get aad() {
      // The pre-check and the whole encode pass see the first AAD; the
      // self-check decode pass sees a rotated AAD, so GCM authentication fails.
      reads += 1;
      return reads <= 3 ? aads[0] : aads[1];
    },
  };
  assert.throws(() => localCredential(file, { profile, mode: 'native' }));
  assert.equal(exists(file), false, 'a failed self-check must not write the cache');
});

test('localCredential reports a failed self-check with the documented code', (t) => {
  const file = path.join(createTempDir(t, 'credential-cache'), 'local-credential.json');
  const key = Buffer.alloc(CRYPTO.keyBytes, 7);
  const aads = [Buffer.from('0123456789', 'ascii'), Buffer.from('9876543210', 'ascii')];
  let reads = 0;
  const profile = {
    id: 'test-only-profile',
    get key() {
      return key;
    },
    get aad() {
      reads += 1;
      return reads <= 3 ? aads[0] : aads[1];
    },
  };
  assert.throws(
    () => localCredential(file, { profile, mode: 'native' }),
    throwsCode('trae_credential_self_check_failed'),
  );
});

test('plaintext mode returns the public marker and never writes a cache', (t) => {
  const dir = createTempDir(t, 'credential-cache');
  const file = path.join(dir, 'local-credential.json');
  assert.equal(localCredential(file, { mode: 'plaintext' }), LOCAL_TOKEN);
  assert.equal(exists(file), false);

  const install = fakeInstall(t);
  const profile = readNativeCredentialProfile({ appDir: install.appDir, builds: install.builds });
  assert.equal(localCredential(file, { profile, mode: 'plaintext' }), LOCAL_TOKEN);
  assert.equal(exists(file), false);
});

test('credentialMode reads and validates the environment', (t) => {
  const previous = process.env[ENV.credentialMode];
  t.after(() => {
    if (previous === undefined) delete process.env[ENV.credentialMode];
    else process.env[ENV.credentialMode] = previous;
  });

  delete process.env[ENV.credentialMode];
  assert.equal(credentialMode(), 'native');
  process.env[ENV.credentialMode] = '';
  assert.equal(credentialMode(), 'native');
  process.env[ENV.credentialMode] = 'native';
  assert.equal(credentialMode(), 'native');
  process.env[ENV.credentialMode] = 'plaintext';
  assert.equal(credentialMode(), 'plaintext');
  process.env[ENV.credentialMode] = 'bogus';
  assert.throws(() => credentialMode(), throwsCode('trae_credential_mode_invalid'));
});

const EVERGREEN_VERSION = '3.6.99';
let importSequence = 0;

/** Import a fresh credential module instance (new in-memory cache). */
async function freshCredentialModule() {
  importSequence += 1;
  const url = new URL('../src/credential.mjs', import.meta.url);
  url.searchParams.set('fresh', `${Date.now()}-${importSequence}`);
  return import(url.href);
}

/** Build the public cache descriptor for a derived profile. */
function cacheDescriptor(profile) {
  return {
    version: profile.version,
    layout: profile.layout,
    arch: profile.arch,
    harnessSha256: profile.harnessSha256,
    aiAgentSha256: profile.aiAgentSha256,
    aadSha256: profile.aadSha256,
  };
}

test('derives evergreen harness-only and dual-dll profiles with self-check', (t) => {
  const harnessOnly = fakeHarnessOnlyInstall(t, { version: EVERGREEN_VERSION });
  const profileH = readNativeCredentialProfile({
    appDir: harnessOnly.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.equal(profileH.version, EVERGREEN_VERSION);
  assert.equal(profileH.layout, 'harness-only');
  assert.equal(profileH.platform, 'win32');
  assert.equal(profileH.arch, process.arch);
  assert.equal(profileH.trust, CREDENTIAL_TRUST.evergreen);
  assert.equal(profileH.verified, false);
  assert.equal(profileH.id, `trae-intl-${EVERGREEN_VERSION}:${sha256Hex(harnessOnly.harness)}`);
  assert.equal(profileH.harnessSha256, sha256Hex(harnessOnly.harness));
  assert.equal(profileH.aiAgentSha256, null);
  assert.equal(profileH.aadSha256, sha256Hex(Buffer.from(AAD, 'ascii')));
  assert.deepEqual(profileH.key, expectedKey());
  assert.equal(profileH.aad.toString('ascii'), AAD);
  assert.equal(Object.isFrozen(profileH), true);
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, profileH), profileH), LOCAL_TOKEN);
  assert.equal(decodeCredential(encodeCredential('', profileH), profileH), '');
  const harnessFile = path.join(harnessOnly.appDir, 'modules', 'ai-agent', 'harness.dll');
  const harnessStat = fs.statSync(harnessFile);
  assert.equal(profileH.identity, `${EVERGREEN_VERSION}|${harnessFile}:${harnessStat.size}:${harnessStat.mtimeMs}`);

  const dual = fakeInstall(t, { version: EVERGREEN_VERSION });
  const profileD = readNativeCredentialProfile({
    appDir: dual.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.equal(profileD.version, EVERGREEN_VERSION);
  assert.equal(profileD.layout, 'dual-dll');
  assert.equal(profileD.platform, 'win32');
  assert.equal(profileD.arch, process.arch);
  assert.equal(profileD.trust, CREDENTIAL_TRUST.evergreen);
  assert.equal(profileD.verified, false);
  assert.equal(profileD.harnessSha256, sha256Hex(dual.harness));
  assert.equal(profileD.aiAgentSha256, sha256Hex(dual.aiAgent));
  assert.equal(profileD.aadSha256, sha256Hex(Buffer.from(AAD, 'ascii')));
  assert.deepEqual(profileD.key, expectedKey());
  assert.equal(profileD.aad.toString('ascii'), AAD);
  assert.equal(Object.isFrozen(profileD), true);
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, profileD), profileD), LOCAL_TOKEN);
});

test('rejects builds outside the evergreen 3.6.x shape', (t) => {
  for (const version of ['3.6', '3.6.x', '3.6.99-beta', '3.7.0', '4.0.0', '3.5.99', '3.6.99.1']) {
    const install = fakeHarnessOnlyInstall(t, { version });
    assert.throws(
      () => readNativeCredentialProfile({
        appDir: install.appDir,
        builds: {},
        cacheFile: null,
        strictBuildGuard: false,
      }),
      throwsCode('trae_credential_version_unsupported'),
      version,
    );
  }
});

test('allowlist hash/AAD mismatches fail closed even with a matching disk cache', (t) => {
  const cacheDir = createTempDir(t, 'verified-cache');
  const cacheFile = path.join(cacheDir, 'verified-builds.json');

  const harnessOnly = fakeHarnessOnlyInstall(t, { version: '3.6.38' });
  const harnessDescriptor = {
    version: '3.6.38',
    layout: 'harness-only',
    arch: process.arch,
    harnessSha256: sha256Hex(harnessOnly.harness),
    aiAgentSha256: null,
    aadSha256: sha256Hex(Buffer.from(AAD, 'ascii')),
  };
  recordVerifiedBuild(cacheFile, harnessDescriptor);

  assert.throws(
    () => readNativeCredentialProfile({
      appDir: harnessOnly.appDir,
      cacheFile,
      strictBuildGuard: false,
      builds: {
        '3.6.38': { ...harnessOnly.builds['3.6.38'], harness: '0'.repeat(64) },
      },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: harnessOnly.appDir,
      cacheFile,
      strictBuildGuard: false,
      builds: {
        '3.6.38': { ...harnessOnly.builds['3.6.38'], aadSha256: '0'.repeat(64) },
      },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );

  const dual = fakeInstall(t, { version: '3.6.20' });
  const dualDescriptor = {
    version: '3.6.20',
    layout: 'dual-dll',
    arch: process.arch,
    harnessSha256: sha256Hex(dual.harness),
    aiAgentSha256: sha256Hex(dual.aiAgent),
    aadSha256: sha256Hex(Buffer.from(AAD, 'ascii')),
  };
  recordVerifiedBuild(cacheFile, dualDescriptor);
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: dual.appDir,
      cacheFile,
      strictBuildGuard: false,
      builds: {
        '3.6.20': { ...dual.builds['3.6.20'], aiAgent: '0'.repeat(64) },
      },
    }),
    throwsCode('trae_credential_build_unsupported'),
  );

  // The allowlisted entry that does match reports trust=verified.
  const allowed = readNativeCredentialProfile({
    appDir: harnessOnly.appDir,
    cacheFile,
    strictBuildGuard: false,
    builds: harnessOnly.builds,
  });
  assert.equal(allowed.trust, CREDENTIAL_TRUST.verified);
  assert.equal(allowed.verified, true);
  assert.equal(allowed.layout, 'harness-only');
  assert.equal(allowed.aiAgentSha256, null);
  assert.equal(allowed.aadSha256, sha256Hex(Buffer.from(AAD, 'ascii')));
});

test('strict build guard rejects unlisted builds before the disk cache is used', async (t) => {
  const install = fakeHarnessOnlyInstall(t, { version: EVERGREEN_VERSION });
  const cacheFile = path.join(createTempDir(t, 'verified-cache'), 'verified-builds.json');
  const builds = {};
  const profile = readNativeCredentialProfile({
    appDir: install.appDir,
    builds,
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(profile.trust, CREDENTIAL_TRUST.evergreen);
  recordVerifiedBuild(cacheFile, cacheDescriptor(profile));
  // Sanity: a fresh module instance in non-strict mode sees the cache.
  const fresh = await freshCredentialModule();
  assert.equal(
    fresh.readNativeCredentialProfile({ appDir: install.appDir, builds: {}, cacheFile, strictBuildGuard: false }).trust,
    CREDENTIAL_TRUST.cached,
  );

  // Explicit option true rejects even though the cache matches exactly.
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: install.appDir,
      builds,
      cacheFile,
      strictBuildGuard: true,
    }),
    throwsCode('trae_credential_version_unsupported'),
  );

  // Injected env default rejects, and an explicit false overrides it.
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: install.appDir,
      builds,
      cacheFile,
      env: { HOME: install.dir, [ENV.strictBuildGuard]: '1' },
    }),
    throwsCode('trae_credential_version_unsupported'),
  );
  const override = readNativeCredentialProfile({
    appDir: install.appDir,
    builds,
    cacheFile,
    strictBuildGuard: false,
    env: { HOME: install.dir, [ENV.strictBuildGuard]: '1' },
  });
  // Same-process cache returns the already-read evergreen profile; a fresh
  // module would read the disk cache as 'cached'. Both must bypass strict only
  // because of the explicit false override.
  assert.equal(override.trust, CREDENTIAL_TRUST.evergreen);

  // Ambient process.env default also applies when no explicit option is given.
  const previous = process.env[ENV.strictBuildGuard];
  t.after(() => {
    if (previous === undefined) delete process.env[ENV.strictBuildGuard];
    else process.env[ENV.strictBuildGuard] = previous;
  });
  process.env[ENV.strictBuildGuard] = '1';
  assert.throws(
    () => readNativeCredentialProfile({ appDir: install.appDir, builds, cacheFile }),
    throwsCode('trae_credential_version_unsupported'),
  );
  process.env[ENV.strictBuildGuard] = '0';
  assert.equal(
    readNativeCredentialProfile({ appDir: install.appDir, builds, cacheFile }).trust,
    CREDENTIAL_TRUST.evergreen,
  );
  const freshStrictOff = await freshCredentialModule();
  assert.equal(
    freshStrictOff.readNativeCredentialProfile({
      appDir: install.appDir,
      builds: {},
      cacheFile,
      strictBuildGuard: false,
    }).trust,
    CREDENTIAL_TRUST.cached,
  );
});

test('module cache key separates strict, cacheFile and builds identity', (t) => {
  const install = fakeHarnessOnlyInstall(t, { version: EVERGREEN_VERSION });
  const cacheDir = createTempDir(t, 'verified-cache');
  const cacheFile = path.join(cacheDir, 'verified-builds.json');
  const builds = {};
  const uncached = readNativeCredentialProfile({
    appDir: install.appDir,
    builds,
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.equal(uncached.trust, CREDENTIAL_TRUST.evergreen);
  // Same inputs reuse the in-memory profile object.
  assert.equal(
    readNativeCredentialProfile({ appDir: install.appDir, builds, cacheFile: null, strictBuildGuard: false }),
    uncached,
  );

  // A different cacheFile uses a different cache key and reads the disk cache.
  recordVerifiedBuild(cacheFile, cacheDescriptor(uncached));
  const cached = readNativeCredentialProfile({
    appDir: install.appDir,
    builds,
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(cached.trust, CREDENTIAL_TRUST.cached);
  assert.notEqual(cached, uncached);

  // A different builds table object (same contents) must not share the cache.
  const otherBuilds = {};
  const otherProfile = readNativeCredentialProfile({
    appDir: install.appDir,
    builds: otherBuilds,
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.notEqual(otherProfile, uncached);
  assert.equal(otherProfile.trust, CREDENTIAL_TRUST.evergreen);

  // Strict mode changes the cache key; the cached profile is never returned.
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: install.appDir,
      builds,
      cacheFile,
      strictBuildGuard: true,
    }),
    throwsCode('trae_credential_version_unsupported'),
  );
});

test('candidate priority: inline harness AAD wins over a matching ai_agent.dll', (t) => {
  const install = fakeHarnessOnlyInstall(t, { version: EVERGREEN_VERSION });
  const moduleDir = path.join(install.appDir, 'modules', 'ai-agent');
  // Cross-file invariants hold and the AAD equals the harness inline AAD.
  const aiAgent = dllBytes(`${KEY_HEX}${AAD}${SALT_HEX}`, AI_AGENT_MARKER, {
    before: 'ai-agent-prelude',
    after: 'ai-agent-epilogue',
  });
  fs.writeFileSync(path.join(moduleDir, 'ai_agent.dll'), aiAgent);

  const profile = readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.equal(profile.layout, 'harness-only');
  assert.equal(profile.aiAgentSha256, null);
  const harnessFile = path.join(moduleDir, 'harness.dll');
  const stat = fs.statSync(harnessFile);
  assert.equal(profile.identity, `${EVERGREEN_VERSION}|${harnessFile}:${stat.size}:${stat.mtimeMs}`);
  assert.equal(profile.identity.includes('ai_agent.dll'), false);

  const cacheFile = path.join(createTempDir(t, 'verified-cache'), 'verified-builds.json');
  // Harness-only builds are never allowed to become provisional.
  assert.throws(
    () => verifyCredentialProfileAgainstCatalog(profile, [], { allowEmpty: true, cacheFile }),
    throwsCode('trae_credential_empty_catalog_unverified'),
  );
  assert.equal(exists(cacheFile), false);
});

test('candidate selection fails closed on conflicting AADs or zero candidates', (t) => {
  // Both candidates valid but with different AADs.
  const conflict = fakeHarnessOnlyInstall(t, { version: EVERGREEN_VERSION });
  const conflictDir = path.join(conflict.appDir, 'modules', 'ai-agent');
  fs.writeFileSync(
    path.join(conflictDir, 'ai_agent.dll'),
    dllBytes(`${KEY_HEX}${'9876543210'}${SALT_HEX}`, AI_AGENT_MARKER),
  );
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: conflict.appDir,
      builds: {},
      cacheFile: null,
      strictBuildGuard: false,
    }),
    throwsCode('trae_credential_profile_unknown'),
  );

  // Harness without an inline AAD and no ai_agent.dll: zero valid candidates.
  const zero = fakeHarnessOnlyInstall(t, {
    version: EVERGREEN_VERSION,
    harness: harnessOnlyBytes(`${KEY_HEX}${SALT_HEX}`, HARNESS_MARKER, { aadRepeat: 0 }),
  });
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: zero.appDir,
      builds: {},
      cacheFile: null,
      strictBuildGuard: false,
    }),
    throwsCode('trae_credential_profile_unknown'),
  );

  // Dual-layout DLLs without an inline AAD and no ai_agent.dll: zero candidates.
  const missingDual = fakeInstall(t, { version: EVERGREEN_VERSION });
  fs.rmSync(path.join(missingDual.appDir, 'modules', 'ai-agent', 'ai_agent.dll'));
  assert.throws(
    () => readNativeCredentialProfile({
      appDir: missingDual.appDir,
      builds: {},
      cacheFile: null,
      strictBuildGuard: false,
    }),
    throwsCode('trae_credential_profile_unknown'),
  );
});

test('verified-builds cache stores public fingerprints and invalidates on tamper', async (t) => {
  const install = fakeInstall(t, { version: EVERGREEN_VERSION });
  const cacheFile = path.join(createTempDir(t, 'verified-cache'), 'verified-builds.json');
  const builds = {};
  const profile = readNativeCredentialProfile({
    appDir: install.appDir,
    builds,
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(profile.trust, CREDENTIAL_TRUST.evergreen);
  assert.equal(exists(cacheFile), false);

  const userAk = encodeCredential('test-only-user-upstream-key', profile);
  const verified = verifyCredentialProfileAgainstCatalog(profile, [{ ak: userAk }], { cacheFile });
  assert.deepEqual(
    { ok: verified.ok, trust: verified.trust, matched: verified.matched },
    { ok: true, trust: CREDENTIAL_TRUST.cryptographicallyVerified, matched: 1 },
  );
  assert.equal(verified.profile.trust, CREDENTIAL_TRUST.cryptographicallyVerified);
  assert.equal(verified.profile.verified, true);
  assert.equal(Object.isFrozen(verified.profile), true);
  assert.equal(profile.trust, CREDENTIAL_TRUST.evergreen, 'the input evergreen profile is not mutated');
  assert.equal(profile.verified, false);

  const entryKeys = ['aadSha256', 'aiAgent', 'arch', 'harness', 'layout', 'platform', 'verifiedAt', 'version'];
  const cache = readJson(cacheFile);
  assert.equal(cache.version, BUILD_CACHE_VERSION);
  const cacheKey = `win32:${process.arch}:${EVERGREEN_VERSION}:dual-dll`;
  assert.deepEqual(Object.keys(cache.builds), [cacheKey]);
  const entry = cache.builds[cacheKey];
  assert.deepEqual(Object.keys(entry).sort(), entryKeys);
  assert.equal(entry.version, EVERGREEN_VERSION);
  assert.equal(entry.platform, 'win32');
  assert.equal(entry.arch, process.arch);
  assert.equal(entry.layout, 'dual-dll');
  assert.equal(entry.harness, sha256Hex(install.harness));
  assert.equal(entry.aiAgent, sha256Hex(install.aiAgent));
  assert.equal(entry.aadSha256, sha256Hex(Buffer.from(AAD, 'ascii')));
  assert.equal(typeof entry.verifiedAt, 'string');
  const raw = fs.readFileSync(cacheFile, 'utf8');
  for (const secret of [LOCAL_TOKEN, KEY_HEX, SALT_HEX, AAD, userAk]) {
    assert.equal(raw.includes(secret), false);
  }

  // Same module instance returns the upgraded frozen profile.
  const sameProcess = readNativeCredentialProfile({
    appDir: install.appDir,
    builds,
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(sameProcess, verified.profile);
  assert.equal(sameProcess.trust, CREDENTIAL_TRUST.cryptographicallyVerified);

  // A fresh module instance reads the disk cache as 'cached'.
  const fresh = await freshCredentialModule();
  const cached = fresh.readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(cached.trust, CREDENTIAL_TRUST.cached);
  assert.equal(cached.verified, true);
  assert.deepEqual(cached.key, profile.key);
  assert.equal(cached.aiAgentSha256, sha256Hex(install.aiAgent));

  // Tampering ai_agent.dll invalidates the dual-dll cache entry.
  const moduleDir = path.join(install.appDir, 'modules', 'ai-agent');
  const aiAgentFile = path.join(moduleDir, 'ai_agent.dll');
  const harnessFile = path.join(moduleDir, 'harness.dll');
  const originalAiAgent = fs.readFileSync(aiAgentFile);
  const originalHarness = fs.readFileSync(harnessFile);
  fs.writeFileSync(aiAgentFile, Buffer.concat([originalAiAgent, Buffer.from('tamper')]));
  const afterAiTamper = await freshCredentialModule();
  const tamperedAi = afterAiTamper.readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(tamperedAi.trust, CREDENTIAL_TRUST.evergreen);
  assert.equal(tamperedAi.verified, false);
  assert.notEqual(tamperedAi.aiAgentSha256, entry.aiAgent);

  // Tampering harness.dll invalidates the cache entry (harness digest differs).
  fs.writeFileSync(aiAgentFile, originalAiAgent);
  fs.writeFileSync(harnessFile, Buffer.concat([originalHarness, Buffer.from('tamper')]));
  const afterHarnessTamper = await freshCredentialModule();
  const tamperedHarness = afterHarnessTamper.readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(tamperedHarness.trust, CREDENTIAL_TRUST.evergreen);
  assert.equal(tamperedHarness.verified, false);
  assert.notEqual(tamperedHarness.harnessSha256, entry.harness);

  // Restore the DLLs so subsequent cache mutations test cache matching only.
  fs.writeFileSync(aiAgentFile, originalAiAgent);
  fs.writeFileSync(harnessFile, originalHarness);
  const originalCache = JSON.parse(JSON.stringify(cache));
  const mutations = [
    ['version', (doc) => { doc.builds[cacheKey].version = '3.6.98'; }],
    ['platform', (doc) => { doc.builds[cacheKey].platform = 'darwin'; }],
    ['arch', (doc) => { doc.builds[cacheKey].arch = 'arm64'; }],
    ['layout', (doc) => { doc.builds[cacheKey].layout = 'harness-only'; }],
    ['harness', (doc) => { doc.builds[cacheKey].harness = '0'.repeat(64); }],
    ['aiAgent', (doc) => { doc.builds[cacheKey].aiAgent = '0'.repeat(64); }],
    ['aiAgent-null', (doc) => { doc.builds[cacheKey].aiAgent = null; }],
    ['aadSha256', (doc) => { doc.builds[cacheKey].aadSha256 = '0'.repeat(64); }],
    ['verifiedAt', (doc) => { doc.builds[cacheKey].verifiedAt = ''; }],
  ];
  for (const [label, mutate] of mutations) {
    const doc = JSON.parse(JSON.stringify(originalCache));
    mutate(doc);
    writeJson(cacheFile, doc);
    const mutationModule = await freshCredentialModule();
    const result = mutationModule.readNativeCredentialProfile({
      appDir: install.appDir,
      builds: {},
      cacheFile,
      strictBuildGuard: false,
    });
    assert.equal(result.trust, CREDENTIAL_TRUST.evergreen, label);
    assert.equal(result.verified, false, label);
  }

  // Corrupt or unknown-version cache files are treated as uncached.
  for (const content of ['{not json', JSON.stringify({ version: 2, builds: {} }), JSON.stringify([])]) {
    fs.writeFileSync(cacheFile, content);
    const corruptModule = await freshCredentialModule();
    const result = corruptModule.readNativeCredentialProfile({
      appDir: install.appDir,
      builds: {},
      cacheFile,
      strictBuildGuard: false,
    });
    assert.equal(result.trust, CREDENTIAL_TRUST.evergreen);
    assert.equal(result.verified, false);
  }
});

test('harness-only cache tracks aiAgent as null and rejects mismatches', async (t) => {
  const install = fakeHarnessOnlyInstall(t, { version: EVERGREEN_VERSION });
  const cacheFile = path.join(createTempDir(t, 'verified-cache'), 'verified-builds.json');
  const profile = readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile,
    strictBuildGuard: false,
  });
  const verified = verifyCredentialProfileAgainstCatalog(
    profile,
    [{ ak: encodeCredential('test-only-user-key', profile) }],
    { cacheFile },
  );
  assert.equal(verified.profile.layout, 'harness-only');
  const key = `win32:${process.arch}:${EVERGREEN_VERSION}:harness-only`;
  const cache = readJson(cacheFile);
  assert.equal(cache.builds[key].aiAgent, null);
  assert.equal(cache.builds[key].layout, 'harness-only');
  const raw = fs.readFileSync(cacheFile, 'utf8');
  assert.equal(raw.includes('ai_agent.dll'), false);

  const fresh = await freshCredentialModule();
  const cached = fresh.readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(cached.trust, CREDENTIAL_TRUST.cached);
  assert.equal(cached.aiAgentSha256, null);

  writeJson(cacheFile, {
    version: BUILD_CACHE_VERSION,
    builds: { [key]: { ...cache.builds[key], aiAgent: '0'.repeat(64) } },
  });
  const mismatch = await freshCredentialModule();
  const result = mismatch.readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(result.trust, CREDENTIAL_TRUST.evergreen);
  assert.equal(result.verified, false);
});

test('verifyCredentialProfileAgainstCatalog trust, requirePlaintext, failure and provisional rules', async (t) => {
  const install = fakeInstall(t, { version: EVERGREEN_VERSION });
  const cacheDir = createTempDir(t, 'verified-cache');
  const cacheFile = path.join(cacheDir, 'verified-builds.json');
  const profile = readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.equal(profile.trust, CREDENTIAL_TRUST.evergreen);

  // Allowlisted profiles pass directly, even with an empty catalog.
  const allowedInstall = fakeInstall(t);
  const allowedProfile = readNativeCredentialProfile({
    appDir: allowedInstall.appDir,
    builds: allowedInstall.builds,
    cacheFile: null,
  });
  const direct = verifyCredentialProfileAgainstCatalog(allowedProfile, [], { cacheFile: null });
  assert.deepEqual(direct, {
    ok: true,
    trust: CREDENTIAL_TRUST.verified,
    matched: 0,
    profile: allowedProfile,
  });

  // Any successfully authenticated plaintext counts (user's own upstream key).
  const userAk = encodeCredential('test-only-user-upstream-key', profile);
  const proved = verifyCredentialProfileAgainstCatalog(profile, [{ ak: userAk }], { cacheFile });
  assert.equal(proved.trust, CREDENTIAL_TRUST.cryptographicallyVerified);
  assert.equal(proved.matched, 1);
  assert.equal(proved.profile.trust, CREDENTIAL_TRUST.cryptographicallyVerified);
  assert.equal(proved.profile.verified, true);
  assert.equal(Object.isFrozen(proved.profile), true);
  assert.equal(exists(cacheFile), true);

  // A fresh cached profile passes directly with trust=cached.
  const fresh = await freshCredentialModule();
  const cachedProfile = fresh.readNativeCredentialProfile({
    appDir: install.appDir,
    builds: {},
    cacheFile,
    strictBuildGuard: false,
  });
  assert.equal(cachedProfile.trust, CREDENTIAL_TRUST.cached);
  const cachedDirect = fresh.verifyCredentialProfileAgainstCatalog(cachedProfile, [], { cacheFile });
  assert.equal(cachedDirect.ok, true);
  assert.equal(cachedDirect.trust, CREDENTIAL_TRUST.cached);
  assert.equal(cachedDirect.matched, 0);

  // requirePlaintext only accepts exactly that plaintext.
  const otherInstall = fakeInstall(t, { version: EVERGREEN_VERSION });
  const otherCacheFile = path.join(createTempDir(t, 'verified-cache'), 'verified-builds.json');
  const otherProfile = readNativeCredentialProfile({
    appDir: otherInstall.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  const foreignPlaintextAk = encodeCredential('test-only-foreign-key', otherProfile);
  assert.throws(
    () => verifyCredentialProfileAgainstCatalog(otherProfile, [{ ak: foreignPlaintextAk }], {
      cacheFile: otherCacheFile,
      requirePlaintext: LOCAL_TOKEN,
    }),
    throwsCode('trae_credential_key_unverified'),
  );
  assert.equal(exists(otherCacheFile), false);
  assert.equal(otherProfile.trust, CREDENTIAL_TRUST.evergreen);
  const ownAk = encodeCredential(LOCAL_TOKEN, otherProfile);
  const ownProof = verifyCredentialProfileAgainstCatalog(otherProfile, [{ ak: ownAk }], {
    cacheFile: otherCacheFile,
    requirePlaintext: LOCAL_TOKEN,
  });
  assert.equal(ownProof.trust, CREDENTIAL_TRUST.cryptographicallyVerified);
  assert.equal(ownProof.matched, 1);

  // All ak entries fail -> key_unverified, no cache write, profile untouched.
  const failInstall = fakeInstall(t, { version: EVERGREEN_VERSION });
  const failCacheFile = path.join(createTempDir(t, 'verified-cache'), 'verified-builds.json');
  const failProfile = readNativeCredentialProfile({
    appDir: failInstall.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.throws(
    () => verifyCredentialProfileAgainstCatalog(failProfile, [
      { ak: 'not-base64!!' },
      { ak: encodeCredential('x', { ...failProfile, key: Buffer.alloc(CRYPTO.keyBytes, 9) }) },
      { id: 'no-ak' },
    ], { cacheFile: failCacheFile }),
    throwsCode('trae_credential_key_unverified'),
  );
  assert.equal(exists(failCacheFile), false);
  assert.equal(failProfile.trust, CREDENTIAL_TRUST.evergreen);
  assert.equal(failProfile.verified, false);

  // Empty/absent ak catalog: default rejects; allowEmpty only permits dual-dll.
  assert.throws(
    () => verifyCredentialProfileAgainstCatalog(failProfile, [{ id: 'no-ak' }], { cacheFile: failCacheFile }),
    throwsCode('trae_credential_empty_catalog_unverified'),
  );
  // An empty-string ak counts as no usable ak entry.
  assert.throws(
    () => verifyCredentialProfileAgainstCatalog(failProfile, [{ ak: '' }], {
      cacheFile: failCacheFile,
    }),
    throwsCode('trae_credential_empty_catalog_unverified'),
  );
  const provisional = verifyCredentialProfileAgainstCatalog(failProfile, [], {
    allowEmpty: true,
    cacheFile: failCacheFile,
  });
  assert.deepEqual(provisional, {
    ok: true,
    trust: CREDENTIAL_TRUST.emptyCatalogProvisional,
    provisional: true,
    matched: 0,
    profile: failProfile,
  });
  assert.equal(exists(failCacheFile), false);
  assert.equal(failProfile.trust, CREDENTIAL_TRUST.evergreen);

  // Harness-only builds are never provisional, even with allowEmpty.
  const harnessOnly = fakeHarnessOnlyInstall(t, { version: EVERGREEN_VERSION });
  const harnessProfile = readNativeCredentialProfile({
    appDir: harnessOnly.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  assert.equal(harnessProfile.layout, 'harness-only');
  assert.throws(
    () => verifyCredentialProfileAgainstCatalog(harnessProfile, [], { allowEmpty: true }),
    throwsCode('trae_credential_empty_catalog_unverified'),
  );
});

test('recordVerifiedBuild preserves other entries, ignores corrupt files and reports write failures', (t) => {
  const cacheFile = path.join(createTempDir(t, 'verified-cache'), 'verified-builds.json');
  const harnessOnly = fakeHarnessOnlyInstall(t, { version: '3.6.98' });
  const harnessProfile = readNativeCredentialProfile({
    appDir: harnessOnly.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });
  const dual = fakeInstall(t, { version: '3.6.97' });
  const dualProfile = readNativeCredentialProfile({
    appDir: dual.appDir,
    builds: {},
    cacheFile: null,
    strictBuildGuard: false,
  });

  assert.equal(recordVerifiedBuild(cacheFile, null), null);
  assert.equal(recordVerifiedBuild(null, harnessProfile), null);
  assert.equal(recordVerifiedBuild(cacheFile, { ...harnessProfile, harnessSha256: '' }), null);

  recordVerifiedBuild(cacheFile, harnessProfile);
  recordVerifiedBuild(cacheFile, dualProfile);
  const doc = readJson(cacheFile);
  assert.equal(Object.keys(doc.builds).length, 2);
  assert.equal(doc.builds[`win32:${process.arch}:3.6.98:harness-only`].aiAgent, null);
  assert.equal(doc.builds[`win32:${process.arch}:3.6.97:dual-dll`].aiAgent, dualProfile.aiAgentSha256);

  // A corrupt file is replaced by a valid single-entry cache.
  fs.writeFileSync(cacheFile, '{not json');
  recordVerifiedBuild(cacheFile, harnessProfile);
  const replaced = readJson(cacheFile);
  assert.equal(replaced.version, BUILD_CACHE_VERSION);
  assert.equal(Object.keys(replaced.builds).length, 1);

  // A write failure surfaces as sync_file_unwritable.
  const blocker = path.join(createTempDir(t, 'verified-cache-blocker'), 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  assert.throws(
    () => recordVerifiedBuild(path.join(blocker, 'verified-builds.json'), harnessProfile),
    throwsCode('sync_file_unwritable'),
  );
});
