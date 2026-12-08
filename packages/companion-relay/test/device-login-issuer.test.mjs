import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createDeviceLoginIssuer } from '../src/device-login-issuer.mjs';
import { parseIssuerPublicKey, signDeviceReceipt, verifyConnectionGrant, verifyEnrollment } from '../src/device-login-grant.mjs';
import { api, device as relayDevice, fixture as relayFixture, profile } from './account-support.mjs';

const ACCOUNT = '582';
const PASSWORD = 'test-password-fixture';
const TOKEN = 'a'.repeat(40);
const HOST = '15000000-0000-4000-8000-000000000001';
const VIEWER = '15000000-0000-4000-8000-000000000002';
const HOST_FINGERPRINT = 'f'.repeat(64);
const VIEWER_FINGERPRINT = 'a'.repeat(64);
const LOGIN = 'lolicode-device-login-v1';
const AUTHORIZE = 'lolicode-device-authorize-v1';

function device() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return {
    publicKey: der.toString('base64url'),
    fingerprint: createHash('sha256').update(der).digest('hex'),
    prove: fields => sign('sha256', Buffer.from(fields.join('\n'), 'ascii'), privateKey).toString('base64url'),
  };
}

async function fixture(t) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pinnedKey = parseIssuerPublicKey(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'));
  assert.ok(pinnedKey);
  const state = { now: 1_800_000_000_000, logins: 0, profiles: 0, activeAccount: true, redirectLogin: false,
    identification: 'test-device-user', password: PASSWORD };
  const issuer = createDeviceLoginIssuer({ signingKey: privateKey, now: () => state.now, fetchImpl: async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if (url === 'https://lolicode.com/api/token') {
      assert.equal(options.method, 'POST');
      const body = JSON.parse(options.body);
      assert.deepEqual(Object.keys(body), ['identification', 'password', 'remember']);
      assert.equal(body.remember, true);
      assert.equal(options.headers.authorization, undefined);
      assert.equal(options.headers.cookie, undefined);
      state.logins += 1;
      if (state.redirectLogin) return Response.redirect('https://example.invalid/api/token');
      return body.identification === state.identification && body.password === state.password
        ? Response.json({ userId: Number(ACCOUNT), token: TOKEN }) : Response.json({}, { status: 401 });
    }
    assert.equal(url, `https://lolicode.com/api/users/${ACCOUNT}`);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.authorization, `Token ${TOKEN}`);
    state.profiles += 1;
    const attributes = state.activeAccount ? { email: 'fixture@example.invalid', isEmailConfirmed: true, isAdmin: false } : {};
    return Response.json({ data: { id: ACCOUNT, type: 'users', attributes } });
  } });
  issuer.listen(0, '127.0.0.1');
  await once(issuer, 'listening');
  t.after(() => new Promise(resolve => issuer.close(resolve)));
  const address = `http://127.0.0.1:${issuer.address().port}/api/remote-device/`;
  const post = async (route, data, headers = {}) => {
    const response = await fetch(address + route, { method: 'POST', body: JSON.stringify(data),
      headers: { 'content-type': 'application/json', ...headers } });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json() };
  };
  const challenge = async purpose => {
    const { status, body } = await post('challenge', { purpose });
    assert.equal(status, 200);
    return body.nonce;
  };
  return { pinnedKey, privateKey, state, post, challenge, bearer: { authorization: `Bearer lc1.${ACCOUNT}.${TOKEN}` } };
}

function loginBody(identity, nonce, password = PASSWORD) {
  return { publicKey: identity.publicKey, nonce, identification: 'test-device-user', password,
    proof: identity.prove([LOGIN, nonce, identity.publicKey]) };
}

function authorizeBody(identity, nonce, enrollment, {
  hostDeviceId = HOST, hostFingerprint = HOST_FINGERPRINT, viewerDeviceId = VIEWER, viewerFingerprint = VIEWER_FINGERPRINT,
} = {}) {
  return {
    enrollment, nonce, hostDeviceId, hostFingerprint, viewerDeviceId, viewerFingerprint,
    proof: identity.prove([AUTHORIZE, nonce, ACCOUNT, hostDeviceId, hostFingerprint, viewerDeviceId, viewerFingerprint]),
  };
}

test('fresh forum login enrolls the proving device and a live login authorizes only its signed request', async t => {
  const service = await fixture(t);
  const { pinnedKey, state, post, challenge, bearer } = service;
  const identity = device();
  const login = await post('login', loginBody(identity, await challenge('login')));
  assert.equal(login.status, 200);
  assert.deepEqual(Object.keys(login.body), ['userId', 'token', 'enrollment']);
  assert.equal(login.body.userId, ACCOUNT);
  assert.equal(login.body.token, TOKEN);
  assert.equal(state.logins, 1);
  const { enrollment } = login.body;
  const nowSeconds = state.now / 1000;
  assert.deepEqual(verifyEnrollment(enrollment, pinnedKey, nowSeconds), {
    publicKey: identity.publicKey, accountId: ACCOUNT,
    sessionHash: createHash('sha256').update(TOKEN, 'ascii').digest('base64url'),
    expiresAt: nowSeconds + 30 * 24 * 60 * 60,
  });

  const request = authorizeBody(identity, await challenge('authorize'), enrollment);
  const attempts = await Promise.all([post('authorize', request, bearer), post('authorize', request, bearer)]);
  assert.deepEqual(attempts.map(x => x.status).sort(), [200, 401]);
  const { grant } = attempts.find(result => result.status === 200).body;
  assert.equal(state.profiles, 2);
  const data = verifyConnectionGrant(grant, pinnedKey, nowSeconds);
  assert.equal(data.accountId, ACCOUNT);
  assert.equal(data.hostDeviceId, HOST);
  assert.equal(data.hostFingerprint, HOST_FINGERPRINT);
  assert.equal(data.viewerDeviceId, VIEWER);
  assert.equal(data.viewerFingerprint, VIEWER_FINGERPRINT);
  assert.notEqual(data.viewerFingerprint, identity.fingerprint);
  assert.equal(data.expiresAt, nowSeconds + 90);
  assert.equal(Buffer.from(data.challenge, 'base64url').length, 32);
  assert.match(data.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(verifyConnectionGrant(grant, pinnedKey, nowSeconds + 90), null);
  assert.equal(verifyConnectionGrant(grant, pinnedKey, nowSeconds - 1), null);
  const other = generateKeyPairSync('ed25519').publicKey;
  assert.equal(verifyConnectionGrant(grant, other, nowSeconds), null);
});

test('login requires current password auth and a fresh one-time device challenge', async t => {
  const { state, post, challenge, bearer } = await fixture(t);
  const identity = device();
  const nonce = await challenge('login');
  const request = loginBody(identity, nonce);
  assert.equal((await post('login', request, bearer)).status, 400);
  assert.equal((await post('login', request, { cookie: 'ignored=fixture' })).status, 400);
  assert.equal((await post('login', request, { origin: 'https://lolicode.com' })).status, 400);
  assert.equal((await post('login', request, { 'content-type': 'text/plain' })).status, 400);
  assert.equal((await post('login', loginBody(identity, await challenge('authorize')))).status, 401);
  assert.equal((await post('login', { ...request, proof: device().prove([LOGIN, nonce, identity.publicKey]) })).status, 401);
  assert.equal((await post('login', request)).status, 401);
  assert.equal(state.logins, 0);

  const badPasswordNonce = await challenge('login');
  assert.equal((await post('login', loginBody(identity, badPasswordNonce, 'wrong'))).status, 401);
  assert.equal((await post('login', loginBody(identity, badPasswordNonce))).status, 401);
  assert.equal(state.logins, 1);

  const valid = loginBody(identity, await challenge('login'));
  const concurrent = await Promise.all([post('login', valid), post('login', valid)]);
  assert.deepEqual(concurrent.map(x => x.status).sort(), [200, 401]);
  assert.equal(state.logins, 2);

  const expired = await challenge('login');
  state.now += 120_000;
  assert.equal((await post('login', loginBody(identity, expired))).status, 401);
  state.redirectLogin = true;
  const unavailable = await post('login', loginBody(identity, await challenge('login')));
  assert.deepEqual(unavailable, { status: 503, body: { code: 'forum_unavailable' } });
});

test('same account bearer without the matching enrolled device proof and live forum session cannot issue a grant', async t => {
  const { pinnedKey, privateKey, state, post, challenge, bearer } = await fixture(t);
  const identity = device();
  const { body: { enrollment } } = await post('login', loginBody(identity, await challenge('login')));
  const other = device();
  const signed = async (deviceIdentity = identity, receipt = enrollment) => authorizeBody(deviceIdentity, await challenge('authorize'), receipt);
  assert.equal((await post('authorize', await signed())).status, 401);
  assert.equal((await post('authorize', await signed(), { authorization: `Bearer lc1.583.${TOKEN}` })).status, 401);
  assert.equal((await post('authorize', await signed(), { authorization: `Bearer lc1.${ACCOUNT}.${'b'.repeat(40)}` })).status, 401);
  assert.equal((await post('authorize', await signed(other), bearer)).status, 401);
  assert.equal((await post('authorize', { ...await signed(), hostFingerprint: 'b'.repeat(64) }, bearer)).status, 401);
  assert.equal((await post('authorize', { ...await signed(), hostDeviceId: VIEWER }, bearer)).status, 400);
  state.activeAccount = false;
  assert.equal((await post('authorize', await signed(), bearer)).status, 401);
  state.activeAccount = true;

  const { body: { grant } } = await post('authorize', await signed(), bearer);
  assert.ok(grant);
  assert.equal((await post('authorize', await signed(identity, grant), bearer)).status, 401);
  const [context, payload, signature] = grant.split('.');
  const fields = Buffer.from(payload, 'base64url').toString('ascii').split('\n');
  const nowSeconds = state.now / 1000;
  assert.equal(verifyConnectionGrant(`${context}.${payload}=.${signature}`, pinnedKey, nowSeconds), null);
  assert.equal(verifyConnectionGrant(grant + '.', pinnedKey, nowSeconds), null);
  assert.equal(verifyConnectionGrant(`${context}.${payload}.${signature.slice(0, -1)}`, pinnedKey, nowSeconds), null);
  assert.equal(verifyConnectionGrant(signDeviceReceipt([...fields.slice(0, -1), `0${fields.at(-1)}`], privateKey), pinnedKey, nowSeconds), null);
  assert.equal(parseIssuerPublicKey('a'.repeat(48)), null);
  state.now += 30 * 24 * 60 * 60 * 1000;
  assert.equal((await post('authorize', await signed(), bearer)).status, 401);
});

test('issuer has a bounded JSON body and challenge rate', async t => {
  const { post } = await fixture(t);
  assert.deepEqual(await post('challenge', { purpose: 'x'.repeat(32 * 1024) }), {
    status: 413, body: { code: 'body_too_large' },
  });
  for (let index = 1; index < 240; index += 1) {
    assert.equal((await post('challenge', { purpose: 'unknown' })).status, 400);
  }
  assert.deepEqual(await post('challenge', { purpose: 'login' }), { status: 429, body: { code: 'rate_limited' } });
});

test('issuer accepts the existing credential size limits and counts password size as UTF-8 bytes', async t => {
  const { challenge, post, state } = await fixture(t);
  const identity = device();
  state.identification = '用'.repeat(320);
  state.password = 'é'.repeat(2048);
  const request = loginBody(identity, await challenge('login'), state.password);
  assert.equal((await post('login', { ...request, identification: ` ${state.identification}\u0080` })).status, 400);
  assert.equal((await post('login', { ...request, identification: `${state.identification}长` })).status, 400);
  assert.equal((await post('login', { ...request, identification: state.identification, password: state.password + 'a' })).status, 400);
  assert.equal((await post('login', { ...request, identification: ` ${state.identification} ` })).status, 200);
  assert.equal(state.logins, 1);
  state.password = '\u0000'.repeat(4096);
  const escaped = loginBody(identity, await challenge('login'), state.password);
  assert.equal((await post('login', { ...escaped, identification: state.identification })).status, 200);
});

test('the real issuer grant reaches only the authenticated roster host through the relay', async t => {
  const { pinnedKey, state, post, challenge } = await fixture(t);
  const { relay } = await relayFixture(t, {
    now: () => state.now, remoteLoginIssuerPublicKey: pinnedKey.export({ format: 'jwk' }).x,
    remoteAssistanceSecret: 'e'.repeat(64), remoteAssistanceSignalUrl: 'wss://assistance.example.invalid/signal',
    forumFetch: async (url, options) => {
      assert.equal(url, `https://lolicode.com/api/users/${ACCOUNT}`);
      assert.equal(options.headers.authorization, `Token ${TOKEN}`);
      return Response.json(profile(ACCOUNT));
    },
  });
  const signingIdentity = device();
  const login = await post('login', loginBody(signingIdentity, await challenge('login')));
  assert.equal(login.status, 200);
  const token = `lc1.${login.body.userId}.${login.body.token}`;
  async function register(kind) {
    const identity = relayDevice(kind);
    const result = await api(relay, '/session', { method: 'POST', token, body: identity.body });
    assert.equal(result.status, 200);
    return result.body;
  }
  const host = await register('desktop');
  const viewer = await register('phone');
  const bystander = await register('desktop');
  assert.notEqual(viewer.device.fingerprint, signingIdentity.fingerprint);
  const poll = session => api(relay, '/remote/presence', { method: 'POST', token: session.deviceToken, body: {} });
  for (const session of [host, viewer, bystander]) assert.equal((await poll(session)).status, 200);

  const bindings = { hostDeviceId: host.device.deviceId, hostFingerprint: host.device.fingerprint,
    viewerDeviceId: viewer.device.deviceId, viewerFingerprint: viewer.device.fingerprint };
  const response = await post('authorize', authorizeBody(signingIdentity, await challenge('authorize'),
    login.body.enrollment, bindings), { authorization: `Bearer ${token}` });
  assert.equal(response.status, 200);
  const { grant } = response.body;
  const claims = verifyConnectionGrant(grant, pinnedKey, state.now / 1000);
  assert.ok(claims);
  const create = (hostDeviceId) => api(relay, '/remote/requests', {
    method: 'POST', token: viewer.deviceToken, body: { hostDeviceId, loginGrant: grant },
  });
  assert.equal((await create(bystander.device.deviceId)).status, 403);
  const created = await create(host.device.deviceId);
  assert.equal(created.status, 200);
  assert.equal(created.body.requestId, claims.requestId);
  assert.equal(created.body.challenge, claims.challenge);
  assert.equal(created.body.loginGrant, undefined);
  assert.deepEqual((await poll(bystander)).body.requests, []);
  const incoming = (await poll(host)).body.requests;
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].loginGrant, grant);
  assert.equal(incoming[0].viewer.fingerprint, claims.viewerFingerprint);
  assert.equal(incoming[0].host.fingerprint, claims.hostFingerprint);
  assert.equal((await create(host.device.deviceId)).status, 409);
});
