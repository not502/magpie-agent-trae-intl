// Native credential envelope for the loopback marker. Owner: implementer B.
//
// Contract: docs/design/interfaces.md §4.
// Key material is derived at runtime from the installed client's DLLs, lives
// only in memory, and is never written to disk, logs, fixtures or tests.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import {
  AAD_INSTRUCTION_PATTERN,
  BUILD_CACHE_VERSION,
  CLIENT_LAYOUT,
  CREDENTIAL_EVERGREEN_PATTERN,
  CREDENTIAL_LAYOUT,
  CREDENTIAL_TRUST,
  CRYPTO,
  DLL_MARKERS,
  ENV,
  LOCAL_TOKEN,
  VERIFIED_BUILDS,
} from './constants.mjs';
import { readProduct, resolveAppDir, resolvePaths } from './paths.mjs';

const HARNESS_SHAPE = /^[0-9a-f]{84}$/;
const AI_AGENT_SHAPE = /^[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const EVERGREEN_VERSION = new RegExp(CREDENTIAL_EVERGREEN_PATTERN);
const SCAN_CHUNK_BYTES = 1024 * 1024;

const AAD_LEAD_BYTES = Buffer.from(AAD_INSTRUCTION_PATTERN.leadHex, 'hex');
const AAD_SEPARATOR_BYTES = Buffer.from(AAD_INSTRUCTION_PATTERN.separatorHex, 'hex');
const AAD_TAIL_BYTES = Buffer.from(AAD_INSTRUCTION_PATTERN.tailHex, 'hex');

/** In-memory profile cache: `{key, profile}` keyed by identity + options. */
let cachedEntry = null;
/** Stable WeakMap ids for injected `builds` tables (cache separation). */
const BUILD_IDS = new WeakMap();
let nextBuildId = 1;
/** Maps a returned profile object to its in-memory cache key. */
const PROFILE_KEYS = new WeakMap();

/**
 * @typedef {object} CredentialProfile
 * @property {string} id              Stable cache key, e.g. `trae-intl-<version>:<harnessSha256>`.
 * @property {string} identity        Cache key for the in-memory profile (version + file size/mtime).
 * @property {string} version         Trae `appVersion` the profile was derived from.
 * @property {Buffer} key             32-byte AES-256-GCM key.
 * @property {Buffer} aad             10-byte ASCII AAD.
 * @property {'dual-dll'|'harness-only'} layout Credential extraction layout.
 * @property {'win32'} platform       Platform the profile was derived on.
 * @property {string} arch            `process.arch` the profile was derived on.
 * @property {string} harnessSha256   Measured harness.dll digest.
 * @property {string|null} aiAgentSha256 Measured ai_agent.dll digest for the
 *   dual-dll layout; null for the harness-only layout.
 * @property {string} aadSha256       SHA-256 of the 10-byte AAD (both layouts).
 * @property {'verified'|'cached'|'evergreen'|'cryptographically_verified'} trust
 *   Profile trust. `empty_catalog_provisional` is only a
 *   `verifyCredentialProfileAgainstCatalog` result and never appears on a
 *   profile itself (an unproved profile stays `evergreen` until upgraded).
 * @property {boolean} verified       True for verified/cached/upgraded profiles;
 *   false for an evergreen profile that still needs catalog proof.
 */

/**
 * @typedef {object} ProfileOptions
 * @property {string} [appDir]   `<install>/resources/app`; discovered when omitted.
 * @property {string} [local]    `%LOCALAPPDATA%`-style root (tests).
 * @property {Readonly<Record<string, {layout?: string, harness: string, aiAgent?: string, aadSha256?: string}>>} [builds]
 *   Allowlist override for tests; production must use VERIFIED_BUILDS.
 * @property {Record<string, string|undefined>} [env] Injectable environment
 *   (defaults to process.env) for app discovery, strict guard and cache path.
 * @property {boolean} [strictBuildGuard] Explicit strict guard override.
 * @property {string|null} [cacheFile] `verified-builds.json` override; null disables.
 */

/** @param {string} code @returns {Error} */
function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

/** @param {unknown} value @returns {value is string} */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Scan a file once: hash the whole stream and locate exactly the marker prefix.
 * Uses bounded memory (1 MiB chunks) and accepts only candidates whose
 * `prefixBytes` bytes are fully available in the sliding window. No fixed file
 * offsets are used.
 * @param {string} file
 * @param {string} marker
 * @param {number} prefixBytes
 * @returns {{prefix: Buffer, digest: string}}
 */
function inspect(file, marker, prefixBytes) {
  const markerBytes = Buffer.from(marker, 'ascii');
  const tailBytes = prefixBytes + markerBytes.length;
  const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
  const hash = createHash('sha256');
  const candidates = [];
  let tail = Buffer.alloc(0);
  let total = 0;
  let handle;
  try {
    handle = fs.openSync(file, 'r');
  } catch {
    throw failure('trae_installation_unavailable');
  }
  try {
    let count;
    while ((count = fs.readSync(handle, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count);
      hash.update(current);
      const window = tail.length ? Buffer.concat([tail, current]) : current;
      const windowStart = total - tail.length;
      let at = -1;
      while ((at = window.indexOf(markerBytes, at + 1)) >= 0) {
        // A candidate's prefix must be complete, and the marker must not have
        // been counted in an earlier chunk (its end lies beyond this chunk start).
        if (at >= prefixBytes && windowStart + at + markerBytes.length > total) {
          candidates.push(Buffer.from(window.subarray(at - prefixBytes, at)));
        }
      }
      total += count;
      tail = Buffer.from(window.subarray(Math.max(0, window.length - tailBytes)));
    }
  } finally {
    fs.closeSync(handle);
  }
  if (candidates.length !== 1) throw failure('trae_credential_profile_unknown');
  return { prefix: candidates[0], digest: hash.digest('hex') };
}

/**
 * Scan a harness DLL once for the AAD immediate instruction pattern using the
 * same bounded 1 MiB chunked sliding window as `inspect`. The instruction
 * skeleton is matched with the digit slots as wildcards; exactly one candidate
 * must exist and its 10 digit bytes must all be ASCII decimal digits.
 * @param {string} file
 * @returns {Buffer} 10-byte ASCII AAD
 */
function inspectAadInstruction(file) {
  const lead = AAD_LEAD_BYTES;
  const separator = AAD_SEPARATOR_BYTES;
  const tail = AAD_TAIL_BYTES;
  const leadingDigits = AAD_INSTRUCTION_PATTERN.leadingDigitBytes;
  const trailingDigits = AAD_INSTRUCTION_PATTERN.trailingDigitBytes;
  const patternBytes = AAD_INSTRUCTION_PATTERN.totalBytes;
  const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
  const candidates = [];
  let windowTail = Buffer.alloc(0);
  let total = 0;
  let handle;
  try {
    handle = fs.openSync(file, 'r');
  } catch {
    throw failure('trae_installation_unavailable');
  }
  try {
    let count;
    while ((count = fs.readSync(handle, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count);
      const window = windowTail.length ? Buffer.concat([windowTail, current]) : current;
      const windowStart = total - windowTail.length;
      let search = 0;
      let at = -1;
      while ((at = window.indexOf(separator, search)) >= 0) {
        search = at + 1;
        const start = at - lead.length - leadingDigits;
        const end = at + separator.length + tail.length + trailingDigits;
        // The candidate must be complete in this window, match the fixed bytes,
        // and end in the new chunk (already-scanned candidates end earlier).
        if (start < 0 || end > window.length) continue;
        if (!window.subarray(start, start + lead.length).equals(lead)) continue;
        if (!window.subarray(at + separator.length, at + separator.length + tail.length).equals(tail)) continue;
        if (windowStart + end <= total) continue;
        const first = window.subarray(start + lead.length, start + lead.length + leadingDigits);
        const last = window.subarray(at + separator.length + tail.length, end);
        candidates.push(Buffer.concat([first, last]));
        if (candidates.length > 1) throw failure('trae_credential_profile_unknown');
      }
      total += count;
      const keep = Math.max(0, patternBytes - 1);
      windowTail = Buffer.from(window.subarray(Math.max(0, window.length - keep)));
    }
  } finally {
    fs.closeSync(handle);
  }
  if (candidates.length !== 1) throw failure('trae_credential_profile_unknown');
  const aad = candidates[0];
  if (aad.length !== AAD_INSTRUCTION_PATTERN.totalDigitBytes) {
    throw failure('trae_credential_profile_unknown');
  }
  for (const byte of aad) {
    if (byte < 0x30 || byte > 0x39) throw failure('trae_credential_profile_unknown');
  }
  return aad;
}

/**
 * Resolve a build's credential layout. An explicit `layout` wins; when omitted,
 * infer dual-dll from a non-empty aiAgent digest for backward compatibility.
 * @param {{layout?: string, harness?: string, aiAgent?: string, aadSha256?: string}|null|undefined} build
 * @returns {'dual-dll'|'harness-only'|null}
 */
function resolveBuildLayout(build) {
  if (!build || typeof build !== 'object') return null;
  if (build.layout === CREDENTIAL_LAYOUT.dualDll
    || build.layout === CREDENTIAL_LAYOUT.harnessOnly) {
    return build.layout;
  }
  if (build.layout !== undefined) return null;
  return nonEmptyString(build.aiAgent)
    ? CREDENTIAL_LAYOUT.dualDll
    : CREDENTIAL_LAYOUT.harnessOnly;
}

/**
 * Derive the AES key from the 84-char harness prefix: the first 8 key bytes
 * XOR the first 8 salt bytes; wipe the intermediate salt buffer.
 * @param {string} prefix
 * @returns {Buffer}
 */
function deriveKey(prefix) {
  const key = Buffer.from(prefix.slice(0, 64), 'hex');
  const salt = Buffer.from(prefix.slice(64, 84), 'hex');
  for (let index = 0; index < CRYPTO.keyXorBytes; index++) key[index] ^= salt[index];
  salt.fill(0);
  return key;
}

/**
 * Resolve the app directory for profile derivation.
 * @param {{appDir?: string, local?: string, env?: Record<string, string|undefined>}} options
 * @returns {string}
 */
function profileAppDir(options) {
  if (nonEmptyString(options.appDir)) return options.appDir;
  if (nonEmptyString(options.local)) return path.join(options.local, 'Programs', 'Trae', CLIENT_LAYOUT.appRoot);
  return resolveAppDir(options.env).appDir;
}

/**
 * Stable numeric identity for an injected `builds` table. The module cache key
 * includes it so two different allowlist/override tables never share a hit.
 * @param {unknown} builds
 * @returns {number}
 */
function buildsIdentity(builds) {
  if (!builds || typeof builds !== 'object') return 0;
  let id = BUILD_IDS.get(builds);
  if (id === undefined) {
    id = nextBuildId++;
    BUILD_IDS.set(builds, id);
  }
  return id;
}

/**
 * In-memory cache key: layout + tracked-file identity + strict flag + cache
 * file + builds table identity + allowlist digest fields (when allowlisted).
 */
function profileCacheKey({ layout, identity, strict, cacheFile, builds, allowed }) {
  return JSON.stringify([
    layout,
    identity,
    strict ? 1 : 0,
    cacheFile ?? '',
    buildsIdentity(builds),
    allowed?.harness ?? '',
    allowed?.aiAgent ?? '',
    allowed?.aadSha256 ?? '',
  ]);
}

/** Store one profile in the module cache and remember its key. */
function rememberProfile(profile, key) {
  cachedEntry = { key, profile };
  PROFILE_KEYS.set(profile, key);
  return profile;
}

/** Resolve the `verified-builds.json` path (explicit option wins, null disables). */
function profileCacheFile(options, env) {
  if (options.cacheFile !== undefined) {
    return nonEmptyString(options.cacheFile) ? options.cacheFile : null;
  }
  try {
    return resolvePaths(env).verifiedBuilds;
  } catch {
    return null;
  }
}

/** Strict build guard: explicit boolean option wins, otherwise env === '1'. */
function strictGuardOf(options, env) {
  if (options.strictBuildGuard !== undefined) return options.strictBuildGuard === true;
  return env[ENV.strictBuildGuard] === '1';
}

/** `${version}|file:size:mtime...` identity over only the layout's files. */
function fileIdentity(version, files) {
  try {
    return `${version}|${files.map((file) => {
      const stat = fs.statSync(file);
      return `${file}:${stat.size}:${stat.mtimeMs}`;
    }).join('|')}`;
  } catch {
    throw failure('trae_installation_unavailable');
  }
}

/** Shared frozen profile builder for both credential channels. */
function buildProfile({
  version, layout, harnessSha256, aiAgentSha256, aadSha256, key, aad, identity, trust, verified,
}) {
  return Object.freeze({
    id: `trae-intl-${version}:${harnessSha256}`,
    identity,
    version,
    key,
    aad,
    layout,
    platform: 'win32',
    arch: process.arch,
    harnessSha256,
    aiAgentSha256,
    aadSha256,
    trust,
    verified,
  });
}

/**
 * Exact allowlist channel: preserved behavior. Layout fields, whole-file
 * digests, AAD digest and cross-file invariants must all match; any failure
 * throws `trae_credential_build_unsupported` and never falls back.
 */
function readAllowlistedProfile({ appDir, version, allowed, builds, strict, cacheFile }) {
  const layout = resolveBuildLayout(allowed);
  if (!allowed || typeof allowed !== 'object' || !nonEmptyString(allowed.harness)) {
    throw failure('trae_credential_build_unsupported');
  }
  if (layout === CREDENTIAL_LAYOUT.dualDll) {
    if (!nonEmptyString(allowed.aiAgent)) throw failure('trae_credential_build_unsupported');
  } else if (layout === CREDENTIAL_LAYOUT.harnessOnly) {
    if (!nonEmptyString(allowed.aadSha256)) throw failure('trae_credential_build_unsupported');
  } else {
    throw failure('trae_credential_build_unsupported');
  }

  const root = path.join(appDir, CLIENT_LAYOUT.aiAgentDir);
  const harnessFile = path.join(root, CLIENT_LAYOUT.harnessDll);
  const aiAgentFile = path.join(root, CLIENT_LAYOUT.aiAgentDll);
  const trackedFiles = layout === CREDENTIAL_LAYOUT.dualDll
    ? [harnessFile, aiAgentFile]
    : [harnessFile];
  const identity = fileIdentity(version, trackedFiles);
  const key = profileCacheKey({ layout, identity, strict, cacheFile, builds, allowed });
  if (cachedEntry && cachedEntry.key === key
    && cachedEntry.profile.harnessSha256 === allowed.harness) {
    return cachedEntry.profile;
  }

  if (layout === CREDENTIAL_LAYOUT.dualDll) {
    const harness = inspect(harnessFile, DLL_MARKERS.harness, DLL_MARKERS.harnessPrefixBytes);
    const aiAgent = inspect(aiAgentFile, DLL_MARKERS.aiAgent, DLL_MARKERS.aiAgentPrefixBytes);
    if (harness.digest !== allowed.harness || aiAgent.digest !== allowed.aiAgent) {
      throw failure('trae_credential_build_unsupported');
    }

    const h = harness.prefix.toString('ascii');
    const a = aiAgent.prefix.toString('ascii');
    if (!HARNESS_SHAPE.test(h)) throw failure('trae_credential_profile_unknown');
    if (!AI_AGENT_SHAPE.test(a)) throw failure('trae_credential_profile_unknown');
    if (a.slice(0, 64) !== h.slice(0, 64) || a.slice(74, 94) !== h.slice(64, 84)) {
      throw failure('trae_credential_profile_unknown');
    }

    const keyBytes = deriveKey(h);
    const aad = Buffer.from(a.slice(64, 74), 'ascii');
    const aadSha256 = createHash('sha256').update(aad).digest('hex');
    return rememberProfile(buildProfile({
      version,
      layout,
      harnessSha256: harness.digest,
      aiAgentSha256: aiAgent.digest,
      aadSha256,
      key: keyBytes,
      aad,
      identity,
      trust: CREDENTIAL_TRUST.verified,
      verified: true,
    }), key);
  }

  const harness = inspect(harnessFile, DLL_MARKERS.harness, DLL_MARKERS.harnessPrefixBytes);
  if (harness.digest !== allowed.harness) {
    throw failure('trae_credential_build_unsupported');
  }
  const h = harness.prefix.toString('ascii');
  if (!HARNESS_SHAPE.test(h)) throw failure('trae_credential_profile_unknown');

  const aad = inspectAadInstruction(harnessFile);
  const aadSha256 = createHash('sha256').update(aad).digest('hex');
  if (aadSha256 !== allowed.aadSha256) {
    throw failure('trae_credential_build_unsupported');
  }

  const keyBytes = deriveKey(h);
  return rememberProfile(buildProfile({
    version,
    layout,
    harnessSha256: harness.digest,
    aiAgentSha256: null,
    aadSha256,
    key: keyBytes,
    aad,
    identity,
    trust: CREDENTIAL_TRUST.verified,
    verified: true,
  }), key);
}

/**
 * Scan harness marker (hard requirement) and try the inline AAD instruction.
 * A missing/duplicated/non-digit AAD instruction only invalidates candidate H;
 * the marker/prefix shape itself is a hard failure.
 */
function inspectHarnessCandidate(harnessFile) {
  const harness = inspect(harnessFile, DLL_MARKERS.harness, DLL_MARKERS.harnessPrefixBytes);
  const h = harness.prefix.toString('ascii');
  if (!HARNESS_SHAPE.test(h)) throw failure('trae_credential_profile_unknown');
  let inlineAad = null;
  try {
    inlineAad = inspectAadInstruction(harnessFile);
  } catch (error) {
    if (error?.code === 'trae_installation_unavailable') throw error;
    inlineAad = null;
  }
  return { harness, h, inlineAad };
}

/**
 * Try candidate D (dual-dll). Only a regular ai_agent.dll participates; any
 * marker/shape/cross-invariant/read failure marks the candidate invalid without
 * blocking candidate H.
 */
function inspectDualCandidate(aiAgentFile, h) {
  try {
    if (!fs.statSync(aiAgentFile).isFile()) return null;
  } catch {
    return null;
  }
  try {
    const aiAgent = inspect(aiAgentFile, DLL_MARKERS.aiAgent, DLL_MARKERS.aiAgentPrefixBytes);
    const a = aiAgent.prefix.toString('ascii');
    if (!AI_AGENT_SHAPE.test(a)) return null;
    if (a.slice(0, 64) !== h.slice(0, 64) || a.slice(74, 94) !== h.slice(64, 84)) return null;
    return { aiAgent, aad: Buffer.from(a.slice(64, 74), 'ascii') };
  } catch {
    return null;
  }
}

/**
 * Evergreen structural channel for unlisted `3.6.x` builds (strict guard off).
 * Candidate priority: harness-only wins when the harness carries a unique
 * inline AAD (even when a matching ai_agent.dll is also present), so stale
 * code cannot turn a harness-only build into a dual-dll provisional build.
 * Conflicting AADs or zero valid candidates fail closed. Both layouts run an
 * encode/decode round-trip self-check before the profile is returned.
 */
function readEvergreenProfile({ appDir, version, builds, strict, cacheFile }) {
  const root = path.join(appDir, CLIENT_LAYOUT.aiAgentDir);
  const harnessFile = path.join(root, CLIENT_LAYOUT.harnessDll);
  const aiAgentFile = path.join(root, CLIENT_LAYOUT.aiAgentDll);
  let harnessStat;
  try {
    harnessStat = fs.statSync(harnessFile);
  } catch {
    throw failure('trae_installation_unavailable');
  }
  if (!harnessStat.isFile()) throw failure('trae_installation_unavailable');

  const harnessInfo = inspectHarnessCandidate(harnessFile);
  const dualInfo = inspectDualCandidate(aiAgentFile, harnessInfo.h);
  const harnessAad = harnessInfo.inlineAad;
  const dualAad = dualInfo?.aad ?? null;

  let layout;
  let aad;
  let aiAgentSha256 = null;
  if (harnessAad && dualAad) {
    if (!harnessAad.equals(dualAad)) throw failure('trae_credential_profile_unknown');
    layout = CREDENTIAL_LAYOUT.harnessOnly;
    aad = harnessAad;
  } else if (harnessAad) {
    layout = CREDENTIAL_LAYOUT.harnessOnly;
    aad = harnessAad;
  } else if (dualAad) {
    layout = CREDENTIAL_LAYOUT.dualDll;
    aad = dualAad;
    aiAgentSha256 = dualInfo.aiAgent.digest;
  } else {
    throw failure('trae_credential_profile_unknown');
  }

  const aadSha256 = createHash('sha256').update(aad).digest('hex');
  const trackedFiles = layout === CREDENTIAL_LAYOUT.dualDll
    ? [harnessFile, aiAgentFile]
    : [harnessFile];
  const identity = fileIdentity(version, trackedFiles);
  const keyString = profileCacheKey({ layout, identity, strict, cacheFile, builds, allowed: null });
  if (cachedEntry && cachedEntry.key === keyString
    && cachedEntry.profile.harnessSha256 === harnessInfo.harness.digest
    && cachedEntry.profile.aiAgentSha256 === aiAgentSha256
    && cachedEntry.profile.aadSha256 === aadSha256) {
    return cachedEntry.profile;
  }

  // Derive key material only after the file identity and cache-hit checks so a
  // cache hit or an installation error path never leaves a pending key to wipe.
  // Cache entries were already self-checked when first derived.
  const key = deriveKey(harnessInfo.h);
  try {
    const candidate = { key, aad };
    for (const value of [LOCAL_TOKEN, '']) {
      if (decodeCredential(encodeCredential(value, candidate), candidate) !== value) {
        throw new Error('self-check');
      }
    }
  } catch {
    key.fill(0);
    throw failure('trae_credential_self_check_failed');
  }

  const descriptor = {
    version,
    layout,
    arch: process.arch,
    harnessSha256: harnessInfo.harness.digest,
    aiAgentSha256,
    aadSha256,
  };
  const cached = diskCacheMatches(cacheFile, descriptor);
  const profile = buildProfile({
    version,
    layout,
    harnessSha256: harnessInfo.harness.digest,
    aiAgentSha256,
    aadSha256,
    key,
    aad,
    identity,
    trust: cached ? CREDENTIAL_TRUST.cached : CREDENTIAL_TRUST.evergreen,
    verified: cached,
  });
  return rememberProfile(profile, keyString);
}

/**
 * Derive the AES-256-GCM profile from installed Trae DLLs.
 * Channel order:
 * 1. `version` present in `builds` (`VERIFIED_BUILDS` by default): exact-hash
 *    allowlist channel; any hash/AAD mismatch fails closed without fallback.
 * 2. Otherwise (unlisted builds): strict guard or a version outside the
 *    evergreen `3.6.x` shape throws `trae_credential_version_unsupported`
 *    before the disk cache is consulted; then the evergreen structural channel
 *    runs and may match `verified-builds.json` (`trust:'cached'`).
 * @param {ProfileOptions} [options]
 * @returns {CredentialProfile}
 * @throws {Error} `trae_credential_version_unsupported` | `trae_credential_build_unsupported` |
 *   `trae_credential_profile_unknown` | `trae_credential_self_check_failed` |
 *   `trae_installation_unavailable`.
 */
export function readNativeCredentialProfile(options = {}) {
  const env = options.env ?? process.env;
  const appDir = profileAppDir(options);
  const version = readProduct(appDir).appVersion;
  const builds = options.builds ?? VERIFIED_BUILDS;
  const strict = strictGuardOf(options, env);
  const cacheFile = profileCacheFile(options, env);
  if (Object.hasOwn(builds, version)) {
    return readAllowlistedProfile({ appDir, version, allowed: builds[version], builds, strict, cacheFile });
  }
  if (strict || !EVERGREEN_VERSION.test(version)) {
    throw failure('trae_credential_version_unsupported');
  }
  return readEvergreenProfile({ appDir, version, builds, strict, cacheFile });
}

/** Parse `verified-builds.json`; anything corrupt or unknown-version is ignored. */
function readVerifiedBuildsFile(file) {
  if (!nonEmptyString(file)) return null;
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.version !== BUILD_CACHE_VERSION) return null;
  if (!value.builds || typeof value.builds !== 'object' || Array.isArray(value.builds)) return null;
  return value;
}

/** Public cache key: `win32:<arch>:<version>:<layout>`. */
function buildCacheKey(arch, version, layout) {
  return `win32:${arch}:${version}:${layout}`;
}

/**
 * Full-field match. Every documented fingerprint field (including the
 * `aiAgent: null` vs hash distinction) must be exactly equal.
 */
function cacheEntryMatches(entry, profile) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  return entry.version === profile.version
    && entry.platform === 'win32'
    && entry.arch === profile.arch
    && entry.layout === profile.layout
    && entry.harness === profile.harnessSha256
    && entry.aiAgent === profile.aiAgentSha256
    && entry.aadSha256 === profile.aadSha256
    && typeof entry.verifiedAt === 'string'
    && entry.verifiedAt.length > 0;
}

/** True only when the disk cache has an exact public-fingerprint match. */
function diskCacheMatches(cacheFile, profile) {
  if (!nonEmptyString(cacheFile)) return false;
  try {
    const parsed = readVerifiedBuildsFile(cacheFile);
    if (!parsed) return false;
    return cacheEntryMatches(
      parsed.builds[buildCacheKey(profile.arch, profile.version, profile.layout)],
      profile,
    );
  } catch {
    return false;
  }
}

/**
 * Remember a proved build by its public fingerprints only. The cache entry is
 * fixed to `{version, platform, arch, layout, harness, aiAgent, aadSha256,
 * verifiedAt}` and never stores key, salt, AAD plaintext or tokens. Existing
 * unrelated entries are preserved; a corrupt file is replaced. Atomic write:
 * 0700 directory, `wx` temp at 0600, rename. Returns the written entry, or
 * `null` for invalid input.
 * @param {string} cacheFile
 * @param {CredentialProfile} profile
 * @returns {{version:string,platform:'win32',arch:string,layout:string,harness:string,aiAgent:string|null,aadSha256:string,verifiedAt:string}|null}
 * @throws {Error} `sync_file_unwritable` when the file cannot be written.
 */
export function recordVerifiedBuild(cacheFile, profile) {
  if (!nonEmptyString(cacheFile) || !profile || typeof profile !== 'object') return null;
  const version = profile.version;
  const layout = profile.layout;
  const arch = profile.arch;
  const harness = profile.harnessSha256;
  const aadSha256 = profile.aadSha256;
  const aiAgent = layout === CREDENTIAL_LAYOUT.dualDll ? profile.aiAgentSha256 : null;
  if (!nonEmptyString(version)
    || (layout !== CREDENTIAL_LAYOUT.dualDll && layout !== CREDENTIAL_LAYOUT.harnessOnly)
    || !nonEmptyString(arch)
    || !HEX64.test(harness ?? '')
    || !HEX64.test(aadSha256 ?? '')
    || (layout === CREDENTIAL_LAYOUT.dualDll && !HEX64.test(aiAgent ?? ''))) {
    return null;
  }
  const existing = readVerifiedBuildsFile(cacheFile);
  const builds = existing ? { ...existing.builds } : {};
  const entry = {
    version,
    platform: 'win32',
    arch,
    layout,
    harness,
    aiAgent: layout === CREDENTIAL_LAYOUT.dualDll ? aiAgent : null,
    aadSha256,
    verifiedAt: new Date().toISOString(),
  };
  builds[buildCacheKey(arch, version, layout)] = entry;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
  } catch {
    throw failure('sync_file_unwritable');
  }
  const temporary = `${cacheFile}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(
      temporary,
      JSON.stringify({ version: BUILD_CACHE_VERSION, builds }, null, 2),
      { mode: 0o600, flag: 'wx' },
    );
    fs.renameSync(temporary, cacheFile);
  } catch {
    throw failure('sync_file_unwritable');
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* Best effort: the temp name is unique and only holds public fingerprints. */
    }
  }
  return entry;
}

/**
 * Prove a profile against the account catalog before any cloud write.
 * - `profile.verified === true` (verified/cached/already upgraded) passes
 *   directly with `matched: 0`.
 * - Otherwise every non-empty string `ak` in `entries` is tried with
 *   `decodeCredential`. With `requirePlaintext` given, the decrypted value must
 *   equal it exactly; otherwise any successful GCM authentication counts.
 * - On match: returns a new frozen profile with
 *   `trust:'cryptographically_verified'`, `verified:true`, updates the module
 *   cache so the same process reuses it, writes the public cache (failures are
 *   swallowed) and returns `{ok:true, trust, matched, profile}`.
 * - All `ak` fail: `trae_credential_key_unverified` (no state change/write).
 * - No usable `ak`: only `allowEmpty === true` and layout `dual-dll` returns
 *   `{ok:true, trust:'empty_catalog_provisional', provisional:true, matched:0, profile}`;
 *   otherwise `trae_credential_empty_catalog_unverified`. Harness-only is never
 *   provisional.
 * @param {CredentialProfile} profile
 * @param {unknown} entries Catalog entries.
 * @param {{allowEmpty?: boolean, cacheFile?: string|null, requirePlaintext?: string}} [options]
 * @returns {{ok:true, trust:string, matched:number, profile:CredentialProfile, provisional?:boolean}}
 * @throws {Error} `trae_credential_key_unverified` | `trae_credential_empty_catalog_unverified` |
 *   `trae_credential_unavailable`.
 */
export function verifyCredentialProfileAgainstCatalog(profile, entries, options = {}) {
  const { allowEmpty = false, cacheFile, requirePlaintext } = options;
  if (!usableProfile(profile)) throw failure('trae_credential_unavailable');
  if (profile.verified === true) {
    return { ok: true, trust: profile.trust, matched: 0, profile };
  }
  const akEntries = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && typeof entry.ak === 'string' && entry.ak.length > 0);
  if (akEntries.length > 0) {
    let matched = 0;
    for (const entry of akEntries) {
      try {
        const plaintext = decodeCredential(entry.ak, profile);
        if (typeof requirePlaintext === 'string' && plaintext !== requirePlaintext) continue;
        matched += 1;
      } catch {
        /* Foreign/encoded-with-another-key entries are skipped. */
      }
    }
    if (matched === 0) throw failure('trae_credential_key_unverified');
    const upgraded = Object.freeze({
      ...profile,
      trust: CREDENTIAL_TRUST.cryptographicallyVerified,
      verified: true,
    });
    const key = PROFILE_KEYS.get(profile);
    if (key !== undefined) rememberProfile(upgraded, key);
    if (nonEmptyString(cacheFile)) {
      try {
        recordVerifiedBuild(cacheFile, upgraded);
      } catch {
        /* The proof is complete; a cache write failure must not undo it. */
      }
    }
    return {
      ok: true,
      trust: CREDENTIAL_TRUST.cryptographicallyVerified,
      matched,
      profile: upgraded,
    };
  }
  if (allowEmpty === true && profile.layout === CREDENTIAL_LAYOUT.dualDll) {
    return {
      ok: true,
      trust: CREDENTIAL_TRUST.emptyCatalogProvisional,
      provisional: true,
      matched: 0,
      profile,
    };
  }
  throw failure('trae_credential_empty_catalog_unverified');
}

/** @param {unknown} profile @returns {boolean} */
function usableProfile(profile) {
  return Boolean(profile)
    && Buffer.isBuffer(profile.key)
    && profile.key.length === CRYPTO.keyBytes
    && Buffer.isBuffer(profile.aad);
}

/**
 * Encode a value as `base64(nonce[12] || ciphertext || tag[16])` with AAD.
 * @param {string} value
 * @param {CredentialProfile} profile
 * @param {Buffer} [nonce] 12 random bytes; a fresh random nonce when omitted.
 * @returns {string} Standard base64 (with padding).
 * @throws {Error} `trae_credential_input_invalid`.
 */
export function encodeCredential(value, profile, nonce) {
  if (typeof value !== 'string' || !usableProfile(profile)) {
    throw failure('trae_credential_input_invalid');
  }
  const iv = nonce === undefined ? randomBytes(CRYPTO.nonceBytes) : nonce;
  if (!Buffer.isBuffer(iv) || iv.length !== CRYPTO.nonceBytes) {
    throw failure('trae_credential_input_invalid');
  }
  const cipher = createCipheriv(CRYPTO.algorithm, profile.key, iv);
  cipher.setAAD(profile.aad);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64');
}

/**
 * Decode a native envelope.
 * @param {string} value
 * @param {CredentialProfile} profile
 * @returns {string}
 * @throws {Error} `trae_credential_invalid` on non-canonical base64, short input,
 *   or any GCM authentication failure. The message never includes input bytes.
 */
export function decodeCredential(value, profile) {
  if (typeof value !== 'string' || !value || !usableProfile(profile)) {
    throw failure('trae_credential_invalid');
  }
  // Canonical standard base64 only; Buffer.from would otherwise ignore junk.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw failure('trae_credential_invalid');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < CRYPTO.nonceBytes + CRYPTO.tagBytes) throw failure('trae_credential_invalid');
  if (bytes.toString('base64') !== value) throw failure('trae_credential_invalid');
  const nonce = bytes.subarray(0, CRYPTO.nonceBytes);
  const tag = bytes.subarray(-CRYPTO.tagBytes);
  const ciphertext = bytes.subarray(CRYPTO.nonceBytes, -CRYPTO.tagBytes);
  try {
    const decipher = createDecipheriv(CRYPTO.algorithm, profile.key, nonce);
    decipher.setAAD(profile.aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw failure('trae_credential_invalid');
  }
}

/**
 * Resolve the credential mode from the environment.
 * @returns {'native'|'plaintext'} Defaults to `native`.
 * @throws {Error} `trae_credential_mode_invalid` for an unknown value.
 */
export function credentialMode() {
  const value = process.env[ENV.credentialMode];
  if (value === undefined || value === '' || value === 'native') return 'native';
  if (value === 'plaintext') return 'plaintext';
  throw failure('trae_credential_mode_invalid');
}

/** Persist the local credential cache atomically (0700 dir, 0600 wx temp + rename). */
function writeCredentialCache(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch {
    throw failure('sync_file_unwritable');
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    throw failure('sync_file_unwritable');
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* Best effort: the temp name is unique and never holds a plaintext marker. */
    }
  }
}

/**
 * Return the AK value to register in Trae for the loopback marker.
 * `native` (default): cached envelope in local-credential.json, self-checked on
 * write and reuse. A cached envelope is reused whenever the current profile can
 * decrypt it back to `LOCAL_TOKEN`, regardless of which build's profile id
 * encoded it: compatible builds (3.6.20 -> 3.6.38) then keep the exact same AK
 * instead of rotating it and forcing model updates. `plaintext`: the raw marker,
 * only behind an explicit opt-in.
 * @param {string} file `local-credential.json` path.
 * @param {{ profile?: CredentialProfile, mode?: 'native'|'plaintext' }} [options]
 * @returns {string} Encoded AK (native) or the marker (plaintext).
 * @throws {Error} `trae_credential_cache_unreadable` | `trae_credential_self_check_failed` |
 *   `trae_credential_unavailable` | `trae_credential_mode_invalid` | `sync_file_unwritable`.
 */
export function localCredential(file, options = {}) {
  const mode = options.mode ?? credentialMode();
  if (mode === 'plaintext') return LOCAL_TOKEN;
  if (mode !== 'native') throw failure('trae_credential_mode_invalid');

  let profile = options.profile;
  if (!profile) {
    try {
      profile = readNativeCredentialProfile();
    } catch {
      throw failure('trae_credential_unavailable');
    }
  }
  if (!usableProfile(profile)) throw failure('trae_credential_unavailable');

  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw failure('trae_credential_cache_unreadable');
  }
  if (stored && stored.version === CRYPTO.cacheVersion && stored.mode === 'native') {
    try {
      if (decodeCredential(stored.ak, profile) === LOCAL_TOKEN) return stored.ak;
    } catch {
      /* A stale or foreign envelope is regenerated below. */
    }
  }

  const ak = encodeCredential(LOCAL_TOKEN, profile);
  let verified = false;
  try {
    verified = decodeCredential(ak, profile) === LOCAL_TOKEN;
  } catch {
    verified = false;
  }
  if (!verified) throw failure('trae_credential_self_check_failed');
  writeCredentialCache(file, { version: CRYPTO.cacheVersion, mode: 'native', profile: profile.id, ak });
  return ak;
}