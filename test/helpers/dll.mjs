// Synthetic DLL buffers for credential-profile tests. These are plain byte
// arrays built in a temp directory; they contain no real key material and are
// never copied outside the test process. The dual-dll layout follows the
// documented marker search: 84 (harness) / 94 (ai_agent) ASCII bytes
// immediately before a public marker string. The harness-only layout embeds a
// synthetic 10-digit AAD in the generic immediate instruction shape from
// AAD_INSTRUCTION_PATTERN (no real hash, AAD or key bytes).

import { createHash } from 'node:crypto';
import { AAD_INSTRUCTION_PATTERN } from '../../src/constants.mjs';

export const HARNESS_MARKER = 'key too shortrandom too short';
export const AI_AGENT_MARKER = 'apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs';

export const KEY_HEX = 'a'.repeat(64);
export const SALT_HEX = 'b'.repeat(20);
export const AI_SALT_HEX = 'c'.repeat(20);
export const AAD = '0123456789';

/**
 * @param {{ keyHex?: string, saltHex?: string, aad?: string, aiSaltHex?: string }} [options]
 * @returns {{ harnessPrefix: string, aiAgentPrefix: string }}
 */
export function keyMaterial(options = {}) {
  const keyHex = options.keyHex ?? KEY_HEX;
  const saltHex = options.saltHex ?? SALT_HEX;
  const aad = options.aad ?? AAD;
  const aiSaltHex = options.aiSaltHex ?? saltHex;
  return {
    harnessPrefix: `${keyHex}${saltHex}`,
    aiAgentPrefix: `${keyHex}${aad}${aiSaltHex}`,
  };
}

/**
 * @param {string} prefix ASCII prefix of exactly `prefixBytes` characters
 * @param {string} marker Public marker string
 * @param {{ before?: string, after?: string, repeat?: number }} [options]
 * @returns {Buffer}
 */
export function dllBytes(prefix, marker, options = {}) {
  const repeat = options.repeat ?? 1;
  const parts = [
    Buffer.from(options.before ?? '', 'utf8'),
    Buffer.from(prefix, 'ascii'),
  ];
  for (let index = 0; index < repeat; index++) {
    parts.push(Buffer.from(marker, 'ascii'));
    if (index < repeat - 1) parts.push(Buffer.from('gap-between-markers', 'ascii'));
  }
  parts.push(Buffer.from(options.after ?? '', 'utf8'));
  return Buffer.concat(parts);
}

/** @param {Buffer} bytes @returns {string} */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Encode a synthetic 10-character AAD in the harness-only immediate pair:
 * 48 B8 <8 ASCII bytes> 48 89 44 24 20 66 C7 44 24 28 <2 ASCII bytes>.
 * Callers may pass non-digit characters to exercise the format rejection.
 * @param {string} [aad]
 * @returns {Buffer}
 */
export function aadInstructionBytes(aad = AAD) {
  if (typeof aad !== 'string' || aad.length !== AAD_INSTRUCTION_PATTERN.totalDigitBytes) {
    throw new Error(`synthetic AAD must be ${AAD_INSTRUCTION_PATTERN.totalDigitBytes} characters`);
  }
  return Buffer.concat([
    Buffer.from(AAD_INSTRUCTION_PATTERN.leadHex, 'hex'),
    Buffer.from(aad.slice(0, AAD_INSTRUCTION_PATTERN.leadingDigitBytes), 'ascii'),
    Buffer.from(AAD_INSTRUCTION_PATTERN.separatorHex, 'hex'),
    Buffer.from(AAD_INSTRUCTION_PATTERN.tailHex, 'hex'),
    Buffer.from(aad.slice(AAD_INSTRUCTION_PATTERN.leadingDigitBytes), 'ascii'),
  ]);
}

/**
 * Build a synthetic harness-only DLL body (84-char prefix + marker + one or
 * more AAD immediate instructions).
 * @param {string} prefix ASCII prefix of exactly `prefixBytes` characters
 * @param {string} marker Public marker string
 * @param {{
 *   before?: string|Buffer,
 *   between?: string|Buffer,
 *   after?: string|Buffer,
 *   aad?: string,
 *   aadInstruction?: Buffer,
 *   aadRepeat?: number,
 *   markerRepeat?: number,
 * }} [options]
 * @returns {Buffer}
 */
export function harnessOnlyBytes(prefix, marker, options = {}) {
  const instruction = options.aadInstruction ?? aadInstructionBytes(options.aad ?? AAD);
  const markerRepeat = options.markerRepeat ?? 1;
  const aadRepeat = options.aadRepeat ?? 1;
  const parts = [
    Buffer.from(options.before ?? ''),
    Buffer.from(prefix, 'ascii'),
  ];
  for (let index = 0; index < markerRepeat; index++) {
    parts.push(Buffer.from(marker, 'ascii'));
    if (index < markerRepeat - 1) parts.push(Buffer.from('gap-between-markers', 'ascii'));
  }
  parts.push(Buffer.from(options.between ?? ''));
  for (let index = 0; index < aadRepeat; index++) {
    parts.push(instruction);
    if (index < aadRepeat - 1) parts.push(Buffer.from('gap-between-aad', 'ascii'));
  }
  parts.push(Buffer.from(options.after ?? ''));
  return Buffer.concat(parts);
}
