import { createPublicKey, sign, verify } from 'node:crypto';
import { accountId, base64, HASH, UUID } from './account-validation.mjs';

const PREFIX = 'lcd1.';
const ENVELOPE_MAX = 1024;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export const ENROLLMENT_CONTEXT = 'lolicode-device-enrollment-v1';
export const CONNECTION_CONTEXT = 'lolicode-device-connection-v1';
export const ENROLLMENT_SECONDS = 30 * 24 * 60 * 60;
export const CONNECTION_SECONDS = 90;

export const canonicalAccountId = value => accountId(value) && String(BigInt(value)) === value;
export const validDeviceId = value => typeof value === 'string' && value.length === 36 && UUID.test(value);
export const validFingerprint = value => typeof value === 'string' && value.length === 64 && HASH.test(value);

export function parseIssuerPublicKey(rawB64url) {
  if (!base64(rawB64url, 32)) return null;
  try {
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawB64url, 'base64url')]),
      format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

export function signDeviceReceipt(fields, privateKey) {
  const signed = PREFIX + Buffer.from(fields.join('\n'), 'ascii').toString('base64url');
  return signed + '.' + sign(null, Buffer.from(signed, 'ascii'), privateKey).toString('base64url');
}

function verifyReceipt(value, publicKey) {
  if (typeof value !== 'string' || value.length > ENVELOPE_MAX || !value.startsWith(PREFIX)
    || publicKey?.type !== 'public' || publicKey?.asymmetricKeyType !== 'ed25519') return null;
  const [prefix, payload, signature, extra] = value.split('.');
  if (prefix !== 'lcd1' || extra !== undefined || !base64(payload, 1, 700) || !base64(signature, 64)) return null;
  if (!verify(null, Buffer.from(PREFIX + payload, 'ascii'), publicKey, Buffer.from(signature, 'base64url'))) return null;
  const bytes = Buffer.from(payload, 'base64url');
  const decoded = bytes.toString('latin1');
  return /^[\x20-\x7e\n]+$/.test(decoded) ? decoded.split('\n') : null;
}

function verifyExpiry(expiryText, nowSeconds, maxSeconds) {
  const expiresAt = Number(expiryText);
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0 || !Number.isSafeInteger(expiresAt)
    || String(expiresAt) !== expiryText || expiresAt <= nowSeconds || expiresAt > nowSeconds + maxSeconds) return null;
  return expiresAt;
}

export function verifyEnrollment(enrollment, publicKey, nowSeconds) {
  const fields = verifyReceipt(enrollment, publicKey);
  if (fields?.length !== 5) return null;
  const [context, accountId, sessionHash, devicePublicKey, expiryText] = fields;
  if (context !== ENROLLMENT_CONTEXT || !canonicalAccountId(accountId) || !base64(sessionHash, 32)
    || !base64(devicePublicKey, 80, 160)) return null;
  const expiresAt = verifyExpiry(expiryText, nowSeconds, ENROLLMENT_SECONDS);
  return expiresAt === null ? null : { accountId, sessionHash, publicKey: devicePublicKey, expiresAt };
}

export function verifyConnectionGrant(grant, publicKey, nowSeconds) {
  const fields = verifyReceipt(grant, publicKey);
  if (fields?.length !== 9) return null;
  const [context, accountId, hostDeviceId, hostFingerprint, viewerDeviceId, viewerFingerprint,
    requestId, challenge, expiryText] = fields;
  if (context !== CONNECTION_CONTEXT || !canonicalAccountId(accountId)
    || !validDeviceId(hostDeviceId) || !validDeviceId(viewerDeviceId) || hostDeviceId === viewerDeviceId
    || !validFingerprint(hostFingerprint) || !validFingerprint(viewerFingerprint) || hostFingerprint === viewerFingerprint
    || !validDeviceId(requestId) || !base64(challenge, 32)) return null;
  const expiresAt = verifyExpiry(expiryText, nowSeconds, CONNECTION_SECONDS);
  return expiresAt === null ? null : { accountId, hostDeviceId, hostFingerprint,
    viewerDeviceId, viewerFingerprint, requestId, challenge, expiresAt };
}
