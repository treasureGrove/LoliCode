import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountError, base64, deny, exact, publicKeyFingerprint } from './account-validation.mjs';
import { CONNECTION_CONTEXT, CONNECTION_SECONDS, ENROLLMENT_CONTEXT, ENROLLMENT_SECONDS,
  canonicalAccountId, signDeviceReceipt, validDeviceId, validFingerprint, verifyEnrollment } from './device-login-grant.mjs';
import { forumCredential, verifyForum } from './forum.mjs';

const PREFIX = '/api/remote-device/';
const TOKEN_URL = 'https://lolicode.com/api/token';
const LOGIN_CONTEXT = 'lolicode-device-login-v1';
const AUTHORIZE_CONTEXT = 'lolicode-device-authorize-v1';
const CHALLENGE_TTL_MS = 120_000;
const MAX_CHALLENGES = 512;
const MAX_REQUEST_BODY = 32 * 1024;
const MAX_FORUM_RESPONSE = 8 * 1024;
const MAX_IN_FLIGHT = 64;
const MAX_FORUM_IN_FLIGHT = 8;
const LIMIT_PER_MINUTE = Object.freeze({ challenge: 240, login: 60, authorize: 240 });
const decoder = new TextDecoder('utf-8', { fatal: true });

function sendJson(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Connection': 'close',
  });
  response.end(JSON.stringify(value));
}

function readBody(request, signal) {
  if (Number(request.headers['content-length']) > MAX_REQUEST_BODY) deny('body_too_large', 413);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    function finish(error, value) {
      request.off('data', receive);
      request.off('end', parse);
      request.off('error', fail);
      signal.removeEventListener('abort', timeout);
      if (error) reject(error);
      else resolve(value);
    }
    function receive(chunk) {
      length += chunk.length;
      if (length > MAX_REQUEST_BODY) finish(new AccountError('body_too_large', 413));
      else chunks.push(chunk);
    }
    function parse() {
      try {
        finish(null, JSON.parse(decoder.decode(Buffer.concat(chunks))));
      } catch {
        finish(new AccountError('bad_request', 400));
      }
    }
    function fail() { finish(new AccountError('bad_request', 400)); }
    function timeout() { finish(new AccountError('request_timeout', 408)); }
    request.on('error', fail);
    request.on('end', parse);
    request.on('data', receive);
    signal.addEventListener('abort', timeout, { once: true });
    if (signal.aborted) timeout();
  });
}

async function readForumToken(response) {
  if ([400, 401, 403, 422].includes(response.status)) {
    await response.body?.cancel();
    deny('unauthorized', 401);
  }
  if (response.status === 429) {
    await response.body?.cancel();
    deny('rate_limited', 429);
  }
  if (!response.ok || response.redirected || Number(response.headers.get('content-length')) > MAX_FORUM_RESPONSE) {
    await response.body?.cancel();
    deny('forum_unavailable', 503);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > MAX_FORUM_RESPONSE) deny('forum_unavailable', 503);
    chunks.push(chunk);
  }
  const { userId, token } = JSON.parse(decoder.decode(Buffer.concat(chunks)));
  const accountId = typeof userId === 'number' && Number.isSafeInteger(userId) ? String(userId) : userId;
  if (!canonicalAccountId(accountId) || typeof token !== 'string' || token.length !== 40
    || !/^[A-Za-z0-9]+$/.test(token)) deny('forum_unavailable', 503);
  return { accountId, token };
}

async function loginToForum(identification, password, { fetchImpl, signal }) {
  try {
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ identification, password, remember: true }),
      redirect: 'error', credentials: 'omit',
      signal: AbortSignal.any([AbortSignal.timeout(15_000), signal]),
    });
    const credential = await readForumToken(response);
    await verifyForum(credential, { fetchImpl, signal });
    return credential;
  } catch (error) {
    if (error instanceof AccountError) throw error;
    deny('forum_unavailable', 503);
  }
}

function verifyDeviceProof(publicKey, proof, transcript) {
  if (!publicKeyFingerprint(publicKey) || !base64(proof, 8, 72)) deny('unauthorized', 401);
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' });
    if (verify('sha256', Buffer.from(transcript.join('\n'), 'ascii'), key, Buffer.from(proof, 'base64url'))) return;
  } catch {
    // Invalid DER or signatures use the same authentication failure.
  }
  deny('unauthorized', 401);
}

const sessionHash = token => createHash('sha256').update(token, 'ascii').digest();

function loginIdentification(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return null;
  const identification = value.trim();
  return identification.length > 0 && identification.length <= 320 ? identification : null;
}

export function createDeviceLoginIssuer({ signingKey, fetchImpl = fetch, now = Date.now } = {}) {
  if (signingKey?.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('An Ed25519 private signing key is required');
  }
  const publicKey = createPublicKey(signingKey);
  const challenges = new Map();
  let rateMinute = -1;
  let counts = {};
  let active = 0;
  let forumActive = 0;

  function limit(route, timestamp) {
    const minute = Math.floor(timestamp / 60_000);
    if (minute > rateMinute) {
      rateMinute = minute;
      counts = {};
    }
    counts[route] = (counts[route] ?? 0) + 1;
    if (counts[route] > LIMIT_PER_MINUTE[route]) deny('rate_limited', 429);
  }

  function challenge(body, timestamp) {
    if (!exact(body, ['purpose']) || !['login', 'authorize'].includes(body.purpose)) deny('bad_request', 400);
    for (const [nonce, value] of challenges) if (value.expiresAt <= timestamp) challenges.delete(nonce);
    if (challenges.size >= MAX_CHALLENGES) deny('capacity', 503);
    const nonce = randomBytes(32).toString('base64url');
    challenges.set(nonce, { purpose: body.purpose, expiresAt: timestamp + CHALLENGE_TTL_MS });
    return { nonce };
  }

  function consume(nonce, purpose, timestamp) {
    const entry = base64(nonce, 32) && challenges.get(nonce);
    if (!entry || entry.purpose !== purpose || entry.expiresAt <= timestamp) deny('unauthorized', 401);
    challenges.delete(nonce);
  }

  async function withForum(operation) {
    if (forumActive >= MAX_FORUM_IN_FLIGHT) deny('capacity', 503);
    forumActive += 1;
    try { return await operation(); } finally { forumActive -= 1; }
  }

  async function login(body, signal) {
    if (!exact(body, ['identification', 'password', 'publicKey', 'nonce', 'proof'])) deny('bad_request', 400);
    const { password, publicKey, nonce, proof } = body;
    const identification = loginIdentification(body.identification);
    if (!identification || typeof password !== 'string' || !password.length
      || Buffer.byteLength(password, 'utf8') > 4096) deny('bad_request', 400);
    consume(nonce, 'login', now());
    verifyDeviceProof(publicKey, proof, [LOGIN_CONTEXT, nonce, publicKey]);
    const { accountId, token } = await withForum(() => loginToForum(identification, password, { fetchImpl, signal }));
    const enrollment = signDeviceReceipt([ENROLLMENT_CONTEXT, accountId, sessionHash(token).toString('base64url'),
      publicKey, Math.floor(now() / 1000) + ENROLLMENT_SECONDS], signingKey);
    return { userId: accountId, token, enrollment };
  }

  async function authorize(body, credential, signal) {
    if (!exact(body, ['enrollment', 'hostDeviceId', 'hostFingerprint', 'viewerDeviceId',
      'viewerFingerprint', 'nonce', 'proof'])) deny('bad_request', 400);
    const { enrollment, hostDeviceId, hostFingerprint, viewerDeviceId, viewerFingerprint, nonce, proof } = body;
    if (!validDeviceId(hostDeviceId) || !validDeviceId(viewerDeviceId) || hostDeviceId === viewerDeviceId
      || !validFingerprint(hostFingerprint) || !validFingerprint(viewerFingerprint) || hostFingerprint === viewerFingerprint) {
      deny('bad_request', 400);
    }
    const timestamp = now();
    consume(nonce, 'authorize', timestamp);
    const receipt = verifyEnrollment(enrollment, publicKey, Math.floor(timestamp / 1000));
    const { accountId, token } = credential;
    if (!receipt || receipt.accountId !== accountId
      || !timingSafeEqual(Buffer.from(receipt.sessionHash, 'base64url'), sessionHash(token))) deny('unauthorized', 401);
    // The enrolled signing key can be separate from the viewer's RTC key. The relay
    // checks these signed RTC bindings against its authenticated device registration.
    const binding = [accountId, hostDeviceId, hostFingerprint, viewerDeviceId, viewerFingerprint];
    verifyDeviceProof(receipt.publicKey, proof, [AUTHORIZE_CONTEXT, nonce, ...binding]);
    await withForum(() => verifyForum(credential, { fetchImpl, signal }));
    const nowSeconds = Math.floor(now() / 1000);
    if (receipt.expiresAt <= nowSeconds) deny('unauthorized', 401);
    const grant = signDeviceReceipt([CONNECTION_CONTEXT, ...binding, randomUUID(), randomBytes(32).toString('base64url'),
      Math.min(receipt.expiresAt, nowSeconds + CONNECTION_SECONDS)], signingKey);
    return { grant };
  }

  const server = createServer({ headersTimeout: 8_000, requestTimeout: 25_000, connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192 }, async (request, response) => {
    const route = request.url?.startsWith(PREFIX) ? request.url.slice(PREFIX.length) : null;
    if (request.method !== 'POST' || !Object.hasOwn(LIMIT_PER_MINUTE, route)) {
      sendJson(response, 404, { code: 'not_found' });
      return;
    }
    if (active >= MAX_IN_FLIGHT) {
      sendJson(response, 503, { code: 'capacity' });
      return;
    }
    active += 1;
    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    response.once('close', onClose);
    try {
      limit(route, now());
      if (request.headers.cookie !== undefined || request.headers.origin !== undefined) deny('bad_request', 400);
      if (route !== 'authorize' && request.headers.authorization !== undefined) deny('bad_request', 400);
      if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
        || request.headers['content-encoding'] !== undefined) deny('bad_request', 400);
      const credential = route === 'authorize' ? forumCredential(request.headers.authorization) : undefined;
      const signal = AbortSignal.any([AbortSignal.timeout(22_000), disconnected.signal]);
      const body = await readBody(request, signal);
      let result;
      if (route === 'challenge') result = challenge(body, now());
      else if (route === 'login') result = await login(body, signal);
      else result = await authorize(body, credential, signal);
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof AccountError) sendJson(response, error.status, { code: error.code });
      else sendJson(response, 503, { code: 'internal_error' });
    } finally {
      response.off('close', onClose);
      active -= 1;
    }
  });
  server.maxConnections = 128;
  server.maxHeadersCount = 32;
  return server;
}

async function start() {
  const keyFile = process.env.COMPANION_DEVICE_LOGIN_SIGNING_KEY_FILE;
  const rawPort = process.env.COMPANION_DEVICE_LOGIN_ISSUER_PORT ?? '8789';
  const port = Number(rawPort);
  if (!keyFile || !Number.isInteger(port) || port < 1 || port > 65_535 || String(port) !== rawPort) {
    throw new Error('Invalid issuer configuration');
  }
  const signingKey = createPrivateKey(await readFile(keyFile));
  const server = createDeviceLoginIssuer({ signingKey });
  server.on('error', () => { process.stderr.write('Device login issuer could not listen.\n'); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => process.stdout.write(`Device login issuer listening on 127.0.0.1:${port}.\n`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { await start(); } catch {
    process.stderr.write('Device login issuer requires a valid Ed25519 signing key file and port.\n');
    process.exitCode = 1;
  }
}
