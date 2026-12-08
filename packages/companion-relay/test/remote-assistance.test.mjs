import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import test from 'node:test';
import { api, device, fixture, register } from './account-support.mjs';

const secret = randomBytes(32).toString('hex');
const server = 'wss://assistance.example.invalid/signal';
const settings = { remoteAssistanceSecret: secret, remoteAssistanceSignalUrl: server };
const poll = (relay, session, body = {}) => api(relay, '/remote/presence', { method: 'POST', token: session.deviceToken, body });
const request = (relay, viewer, host) => api(relay, '/remote/requests', {
  method: 'POST', token: viewer.deviceToken, body: { hostDeviceId: host.device.deviceId },
});
const decision = (relay, session, id, accept) => api(relay, `/remote/requests/${id}/decision`, {
  method: 'POST', token: session.deviceToken, body: { accept },
});

test('signed device-login authorization is limited to its registered peers and one directory request', async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = Math.floor(Date.now() / 1000);
  const { relay } = await fixture(t, { ...settings, now: () => now * 1000,
    remoteLoginIssuerPublicKey: publicKey.export({ format: 'jwk' }).x });
  const host = await register(relay);
  const viewer = await register(relay, device('phone'));
  const other = await register(relay, device('phone'));
  for (const session of [host, viewer, other]) await poll(relay, session);

  const requestId = randomUUID();
  const challenge = randomBytes(32).toString('base64url');
  const create = (session, loginGrant) => api(relay, '/remote/requests', {
    method: 'POST', token: session.deviceToken, body: { hostDeviceId: host.device.deviceId, loginGrant },
  });
  function grant(expiry = now + 60, viewerFingerprint = viewer.device.fingerprint) {
    const payload = ['lolicode-device-connection-v1', viewer.accountId, host.device.deviceId, host.device.fingerprint,
      viewer.device.deviceId, viewerFingerprint, requestId, challenge, expiry].join('\n');
    const message = `lcd1.${Buffer.from(payload).toString('base64url')}`;
    return `${message}.${sign(null, Buffer.from(message), privateKey).toString('base64url')}`;
  }

  const signed = grant();
  assert.equal((await create(other, signed)).status, 403);
  assert.equal((await create(viewer, grant(now))).status, 403);
  assert.equal((await create(viewer, grant(now + 60, other.device.fingerprint))).status, 403);
  const unsigned = signed.slice(0, signed.lastIndexOf('.'));
  assert.equal((await create(viewer, `${unsigned}.${randomBytes(64).toString('base64url')}`)).status, 403);
  const raced = await Promise.all([create(viewer, signed), create(viewer, signed)]);
  assert.deepEqual(raced.map(result => result.status).sort(), [200, 409]);
  const accepted = raced.find(result => result.status === 200).body;
  assert.equal(accepted.requestId, requestId);
  assert.equal(accepted.challenge, challenge);
  assert.equal(accepted.loginGrant, undefined);
  assert.equal((await poll(relay, host)).body.requests[0].loginGrant, signed);
  assert.equal((await decision(relay, host, requestId, true)).body.loginGrant, signed);
  assert.equal((await api(relay, `/remote/requests/${requestId}`, { method: 'DELETE', token: viewer.deviceToken })).status, 200);
  assert.equal((await create(viewer, signed)).status, 409);
});

test('the host directory lists same-account desktops and requires presence to connect', async (t) => {
  const { relay } = await fixture(t, settings);
  const host = await register(relay);
  const viewer = await register(relay);
  const outsider = await register(relay, device(), '2');
  const phone = await register(relay, device('phone'));
  const initiallyVisible = (await poll(relay, viewer)).body.devices;
  assert.deepEqual(new Set(initiallyVisible.map(({ deviceId }) => deviceId)), new Set([host.device.deviceId, viewer.device.deviceId]));
  assert.equal(initiallyVisible.find(({ deviceId }) => deviceId === host.device.deviceId).online, false);
  assert.equal(initiallyVisible.find(({ deviceId }) => deviceId === host.device.deviceId).lastSeenAt, 0);
  assert.equal((await request(relay, viewer, host)).status, 404);
  const phonePresence = await poll(relay, phone);
  assert.equal(phonePresence.status, 200);
  assert.equal(phonePresence.body.device.deviceId, phone.device.deviceId);
  assert.equal(phonePresence.body.device.kind, 'phone');
  assert.equal(phonePresence.body.device.online, true);
  assert.deepEqual(phonePresence.body.devices, initiallyVisible);
  assert.equal((await request(relay, viewer, phone)).status, 404);
  assert.equal((await poll(relay, host)).status, 200);
  assert.equal((await poll(relay, outsider)).body.devices.length, 1);
  assert.equal((await request(relay, outsider, host)).status, 404);
  assert.equal((await api(relay, '/remote/presence', { method: 'POST', token: viewer.deviceToken, body: {},
    headers: { origin: 'http://tauri.localhost' } })).status, 403);
  assert.ok((await poll(relay, viewer)).body.devices.every(({ online }) => online));
});

test('a phone requests a desktop as viewer and receives only its own signed grant', async (t) => {
  const { relay } = await fixture(t, settings);
  const host = await register(relay);
  const phone = await register(relay, device('phone'));
  const otherPhone = await register(relay, device('phone'));
  const outsider = await register(relay, device('phone'), '2');
  for (const session of [host, phone, otherPhone, outsider]) await poll(relay, session);
  assert.equal((await request(relay, phone, otherPhone)).status, 404);
  assert.equal((await request(relay, outsider, host)).status, 404);

  const initiated = await request(relay, phone, host);
  assert.equal(initiated.status, 200);
  const { requestId, connection } = initiated.body;
  assert.equal(connection, undefined);
  const incoming = (await poll(relay, host)).body;
  assert.deepEqual(incoming.devices.map(({ kind }) => kind), ['desktop']);
  assert.equal(incoming.requests[0].viewer.deviceId, phone.device.deviceId);
  assert.equal(incoming.requests[0].viewer.kind, 'phone');
  assert.equal(incoming.requests[0].viewer.publicKey, phone.device.publicKey);
  assert.deepEqual((await poll(relay, otherPhone)).body.requests, []);
  assert.equal((await decision(relay, phone, requestId, true)).status, 403);
  const approved = await decision(relay, host, requestId, true);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.connection.role, 'host');
  const phoneGrant = (await poll(relay, phone)).body.requests[0].connection;
  assert.equal(phoneGrant.role, 'viewer');
  assert.equal(phoneGrant.room, approved.body.connection.room);
  assert.notEqual(phoneGrant.ticket, approved.body.connection.ticket);
  assert.equal((await api(relay, `/remote/requests/${requestId}`, { method: 'DELETE', token: phone.deviceToken })).status, 200);
});

test('desktop device management includes registered phones without offering them as targets', async (t) => {
  let now = Date.now();
  const { relay } = await fixture(t, { ...settings, now: () => now });
  const desktop = await register(relay);
  const tablet = await register(relay, device('phone'));
  const otherAccount = await register(relay, device('phone'), '2');
  const managed = { includeViewerDevices: true };

  const initial = await poll(relay, desktop, managed);
  assert.deepEqual(new Set(initial.body.devices.map(device => device.deviceId)),
    new Set([desktop.device.deviceId, tablet.device.deviceId]));
  assert.equal(initial.body.devices.find(device => device.deviceId === tablet.device.deviceId).online, false);
  const tabletDirectory = await poll(relay, tablet, managed);
  assert.deepEqual(tabletDirectory.body.devices.map(device => device.deviceId), [desktop.device.deviceId]);
  const ready = await poll(relay, desktop, managed);
  assert.equal(ready.body.devices.find(device => device.deviceId === tablet.device.deviceId).online, true);
  assert.ok(!ready.body.devices.some(device => device.deviceId === otherAccount.device.deviceId));
  assert.equal((await request(relay, desktop, tablet)).status, 404);

  now += 30_001;
  const offline = await poll(relay, desktop, managed);
  assert.equal(offline.body.devices.find(device => device.deviceId === tablet.device.deviceId).online, false);
  assert.equal((await poll(relay, desktop, { includeViewerDevices: 'true' })).status, 400);
});

test('only the targeted host decides and approved grant is bound to the recipient role', async (t) => {
  const { relay } = await fixture(t, settings);
  const host = await register(relay);
  const viewer = await register(relay);
  const bystander = await register(relay);
  for (const session of [host, viewer, bystander]) await poll(relay, session);
  const initiated = await request(relay, viewer, host);
  assert.equal(initiated.status, 200);
  const pending = initiated.body;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.connection, undefined);
  assert.equal(Buffer.from(pending.challenge, 'base64url').length, 32);
  assert.deepEqual((await poll(relay, bystander)).body.requests, []);
  assert.equal((await request(relay, bystander, host)).status, 409);
  assert.equal((await decision(relay, viewer, pending.requestId, true)).status, 403);
  assert.equal((await decision(relay, bystander, pending.requestId, true)).status, 404);
  const approved = (await decision(relay, host, pending.requestId, true)).body;
  const [viewerRequest] = (await poll(relay, viewer)).body.requests;
  assert.equal(approved.status, 'approved');
  assert.equal(approved.connection.role, 'host');
  assert.equal(viewerRequest.connection.role, 'viewer');
  assert.equal(approved.connection.room, viewerRequest.connection.room);
  assert.notEqual(approved.connection.ticket, viewerRequest.connection.ticket);
  assert.equal(viewerRequest.connection.server, server);
  assert.match(approved.connection.room, /^[\da-f]{64}$/);
  for (const { room, role, ticket } of [approved.connection, viewerRequest.connection]) {
    const [version, expires, mac] = ticket.split('.');
    assert.equal(version, 'lcr1');
    assert.equal(Number(expires) * 1000, approved.expiresAt);
    const data = `lolicode-remote-assistance-account-ticket-v1\n${room}\n${role}\n${expires}`;
    assert.equal(mac, createHmac('sha256', secret).update(data).digest('base64url'));
  }
  assert.equal((await decision(relay, host, pending.requestId, true)).status, 409);
  const cancelPath = `/remote/requests/${pending.requestId}`;
  assert.equal((await api(relay, cancelPath, { method: 'DELETE', token: bystander.deviceToken })).status, 404);
  assert.equal((await api(relay, cancelPath, { method: 'DELETE', token: viewer.deviceToken })).status, 200);
  assert.deepEqual((await poll(relay, host)).body.requests, []);
  assert.equal((await request(relay, viewer, host)).status, 200);
});

test('viewers cannot opt a host into unattended approval or obtain a grant before the targeted host decides', async (t) => {
  const { relay } = await fixture(t, settings);
  const host = await register(relay);
  const viewer = await register(relay, device('phone'));
  const outsider = await register(relay, device(), '2');
  for (const session of [host, viewer, outsider]) await poll(relay, session);

  const target = { hostDeviceId: host.device.deviceId };
  assert.equal((await api(relay, '/remote/requests', { method: 'POST', body: target })).status, 401);
  assert.equal((await request(relay, outsider, host)).status, 404);
  assert.equal((await api(relay, '/remote/requests', {
    method: 'POST', token: viewer.deviceToken, body: { ...target, unattended: true },
  })).status, 400);
  assert.equal((await poll(relay, viewer, { unattended: true })).status, 400);

  const initiated = await request(relay, viewer, host);
  assert.equal(initiated.status, 200);
  const { requestId } = initiated.body;
  const path = `/remote/requests/${requestId}/decision`;
  assert.equal((await api(relay, path, { method: 'POST', body: { accept: true } })).status, 401);
  assert.equal((await decision(relay, outsider, requestId, true)).status, 404);
  assert.equal((await decision(relay, viewer, requestId, true)).status, 403);
  assert.equal((await api(relay, path, {
    method: 'POST', token: host.deviceToken, body: { accept: true }, headers: { origin: 'https://example.invalid' },
  })).status, 403);
  for (const session of [host, viewer]) {
    const [pending] = (await poll(relay, session)).body.requests;
    assert.equal(pending.requestId, requestId);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.connection, undefined);
  }
  assert.deepEqual((await poll(relay, outsider)).body.requests, []);

  assert.equal((await decision(relay, host, requestId, true)).body.connection.role, 'host');
  const [approved] = (await poll(relay, viewer)).body.requests;
  assert.equal(approved.connection.role, 'viewer');
  assert.equal((await decision(relay, host, requestId, true)).status, 409);
});

test('offline, opt-out, and logout drop requests without altering companion enrollment', async (t) => {
  let now = Date.now();
  const { relay } = await fixture(t, { ...settings, now: () => now });
  const host = await register(relay);
  const viewer = await register(relay);
  for (const session of [host, viewer]) await poll(relay, session);
  const first = (await request(relay, viewer, host)).body;
  now += 30_001;
  const current = (await poll(relay, host)).body;
  assert.deepEqual(current.requests, []);
  assert.equal((await decision(relay, host, first.requestId, true)).status, 404);
  const expiredViewer = current.devices.find(({ deviceId }) => deviceId === viewer.device.deviceId);
  assert.equal(expiredViewer.online, false);
  assert.equal(expiredViewer.lastSeenAt, now - 30_001);
  await poll(relay, viewer);
  let pending = (await request(relay, viewer, host)).body;
  assert.equal((await api(relay, '/remote/presence', { method: 'DELETE', token: viewer.deviceToken })).status, 200);
  assert.equal((await decision(relay, host, pending.requestId, true)).status, 404);
  assert.equal((await api(relay, '/devices', { token: host.deviceToken })).body.devices.length, 2);
  await poll(relay, viewer);
  pending = (await request(relay, viewer, host)).body;
  assert.equal((await api(relay, '/device', { method: 'DELETE', token: viewer.deviceToken })).status, 200);
  assert.equal((await decision(relay, host, pending.requestId, true)).status, 404);
  assert.equal((await poll(relay, viewer)).status, 401);
});
