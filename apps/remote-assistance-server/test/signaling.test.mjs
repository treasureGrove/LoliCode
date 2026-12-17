import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { readConfig } from '../src/config.mjs';
import { androidViewerOrigin, createSignalingServer } from '../src/server.mjs';

const origin = 'http://tauri.localhost';
const turnSettings = {
  REMOTE_ASSISTANCE_ACCESS_TOKEN: randomBytes(32).toString('hex'),
  REMOTE_ASSISTANCE_TURN_SECRET: randomBytes(32).toString('hex'),
  REMOTE_ASSISTANCE_STUN_URLS: 'stun:relay.example.com:3478',
  REMOTE_ASSISTANCE_TURN_URLS: 'turn:relay.example.com:3478?transport=udp,turns:relay.example.com:5349?transport=tcp',
};

async function fixture(t, env = {}, timings) {
  const service = createSignalingServer(readConfig(env), timings);
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.close());
  return `127.0.0.1:${service.server.address().port}`;
}

async function connect(address, options = {}, protocol = []) {
  const ws = new WebSocket(`ws://${address}/signal`, protocol, { origin, ...options });
  await once(ws, 'open');
  return ws;
}

test('ordered TURN is given only to a mutually capable authenticated pair, with separate role and tier credentials', async (t) => {
  const primary = { urls: 'turn:primary.example.com:13478?transport=udp', secret: randomBytes(32).toString('hex') };
  const fallback = { urls: 'turn:fallback.example.com:13478?transport=tcp', secret: randomBytes(32).toString('hex') };
  const settings = { ...turnSettings,
    REMOTE_ASSISTANCE_TURN_PRIMARY_URLS: primary.urls, REMOTE_ASSISTANCE_TURN_PRIMARY_SECRET: primary.secret,
    REMOTE_ASSISTANCE_TURN_FALLBACK_URLS: fallback.urls, REMOTE_ASSISTANCE_TURN_FALLBACK_SECRET: fallback.secret };
  const address = await fixture(t, settings);
  const protocol = 'lolicode-turn-tiers-v1';

  async function pair(viewerProtocol) {
    const room = randomBytes(32).toString('hex');
    const host = await connect(address, {}, protocol);
    assert.equal(host.protocol, protocol);
    const hostJoined = receive(host);
    join(host, room, 'host', settings.REMOTE_ASSISTANCE_ACCESS_TOKEN);
    const legacy = await hostJoined;
    assert.equal(legacy.turnTiers, undefined);
    assert.deepEqual(legacy.iceServers[1].urls, turnSettings.REMOTE_ASSISTANCE_TURN_URLS.split(','));
    const viewer = await connect(address, { origin: androidViewerOrigin }, viewerProtocol);
    const viewerReady = new Promise(resolve => viewer.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.type === 'peer-ready') resolve(frame);
    }));
    const hostReady = receive(host);
    const viewerJoined = receive(viewer);
    join(viewer, room, 'viewer');
    assert.equal((await viewerJoined).turnTiers, undefined);
    return { room, host: await hostReady, viewer: await viewerReady };
  }

  const capable = await pair(protocol);
  for (const role of ['host', 'viewer']) {
    for (const [index, { urls, secret }] of [primary, fallback].entries()) {
      const entry = capable[role].turnTiers[index];
      assert.deepEqual(entry.urls, [urls]);
      assert.ok(entry.username.endsWith(`:${capable.room}:${role}`));
      assert.equal(entry.credential, createHmac('sha1', secret).update(entry.username).digest('base64'));
      assert.ok(!JSON.stringify(capable[role]).includes(secret));
    }
  }
  assert.notEqual(capable.host.turnTiers[0].credential, capable.host.turnTiers[1].credential);
  assert.notEqual(capable.host.turnTiers[0].credential, capable.viewer.turnTiers[0].credential);
  const mixed = await pair([]);
  assert.equal(mixed.host.turnTiers, undefined);
  assert.equal(mixed.viewer.turnTiers, undefined);
  assert.throws(() => readConfig({ ...settings, REMOTE_ASSISTANCE_TURN_FALLBACK_SECRET: primary.secret }), /Ordered TURN/);
  assert.throws(() => readConfig({ ...settings, REMOTE_ASSISTANCE_TURN_FALLBACK_URLS: '' }), /Ordered TURN/);
});

function receive(ws) {
  return once(ws, 'message').then(([data]) => JSON.parse(data.toString()));
}

function join(ws, room, role, accessToken) {
  ws.send(JSON.stringify({ type: 'join', room, role, accessToken }));
}

const mobileProtocols = ['lolicode-turn-tiers-v1', 'lolicode-viewer-resume-v1'];
async function pairedMobile(t, resumeMs = 12000) {
  const address = await fixture(t, {}, { joinMs: 1000, pendingMs: 5000, activeMs: 10000, resumeMs });
  const room = randomBytes(32).toString('hex');
  const host = await connect(address);
  join(host, room, 'host');
  await receive(host);
  const viewer = await connect(address, { origin: androidViewerOrigin }, mobileProtocols);
  const ready = new Promise(resolve => viewer.on('message', raw => {
    const msg = JSON.parse(raw);
    if (msg.type === 'peer-ready') resolve(msg);
  }));
  const paired = receive(host);
  join(viewer, room, 'viewer');
  assert.equal((await paired).resumeToken, undefined);
  const token = (await ready).resumeToken;
  assert.match(token, /^[\w-]{43}$/);
  return { address, room, host, viewer, token };
}

test('Android handoff keeps the room and replays only missing encrypted signals', async (t) => {
  const { address, host, viewer, room, token } = await pairedMobile(t);
  const frame = () => ({ type: 'signal', nonce: randomBytes(12).toString('base64url'), data: randomBytes(32).toString('base64url') });
  host.send(JSON.stringify(frame()));
  await receive(viewer);
  viewer.send(JSON.stringify(frame()));
  await receive(host);
  viewer.terminate();
  await once(viewer, 'close');
  const missed = frame();
  host.send(JSON.stringify(missed));
  const mobile = await connect(address, { origin: androidViewerOrigin }, mobileProtocols);
  const replies = [];
  const replayed = new Promise(resolve => mobile.on('message', raw => {
    replies.push(JSON.parse(raw));
    if (replies.length === 2) resolve();
  }));
  const request = JSON.stringify({ type: 'resume', room, token, received: 1 });
  mobile.send(request);
  await replayed;
  assert.equal(replies[0].type, 'resumed');
  assert.equal(replies[0].received, 1);
  assert.notEqual(replies[0].token, token);
  assert.deepEqual(replies[1], missed);
  const stale = await connect(address, { origin: androidViewerOrigin }, mobileProtocols);
  stale.send(request);
  assert.equal((await receive(stale)).code, 'room_unavailable');
  const next = frame();
  mobile.send(JSON.stringify(next));
  assert.deepEqual(await receive(host), next);
  mobile.close(1000);
  assert.equal((await once(host, 'close'))[0], 4001);
});

test('only the opted-in Android viewer can replace a stale socket and no replay can exceed history', async (t) => {
  const { address, room, token, host, viewer } = await pairedMobile(t);
  for (const [where, received] of [[origin, 0], [androidViewerOrigin, 1]]) {
    const stranger = await connect(address, { origin: where }, mobileProtocols);
    stranger.send(JSON.stringify({ type: 'resume', room, token, received }));
    assert.equal((await receive(stranger)).code, 'room_unavailable');
  }
  const replacement = await connect(address, { origin: androidViewerOrigin }, mobileProtocols);
  const closed = once(viewer, 'close');
  replacement.send(JSON.stringify({ type: 'resume', room, token, received: 0 }));
  assert.equal((await receive(replacement)).type, 'resumed');
  assert.equal((await closed)[0], 4003);
  assert.equal(host.readyState, WebSocket.OPEN);
});

test('abnormal viewer loss has a bounded resume window', async (t) => {
  const { host, viewer } = await pairedMobile(t, 60);
  viewer.terminate();
  assert.equal((await once(host, 'close'))[0], 4001);
});

function grantedJoin(ws, room, role, ticket) {
  ws.send(JSON.stringify({ type: 'join', room, role, ticket }));
}

function grant(secret, room, role, expires = Math.floor(Date.now() / 1000) + 60) {
  const content = `lolicode-remote-assistance-account-ticket-v1\n${room}\n${role}\n${expires}`;
  const mac = createHmac('sha256', secret).update(content).digest('base64url');
  return `lcr1.${expires}.${mac}`;
}

test('issues bounded TURN credentials only after a valid host creates the room', async (t) => {
  const address = await fixture(t, turnSettings);
  const room = randomBytes(32).toString('hex');
  const stranger = await connect(address);
  const strangerError = receive(stranger);
  join(stranger, room, 'viewer');
  assert.deepEqual(await strangerError, { type: 'error', code: 'room_unavailable' });

  const unauthorized = await connect(address);
  const unauthorizedError = receive(unauthorized);
  join(unauthorized, room, 'host', 'incorrect');
  assert.deepEqual(await unauthorizedError, { type: 'error', code: 'host_auth_required' });

  const host = await connect(address);
  const hostJoined = receive(host);
  join(host, room, 'host', turnSettings.REMOTE_ASSISTANCE_ACCESS_TOKEN);
  const joined = await hostJoined;
  assert.equal(joined.type, 'joined');
  assert.ok(joined.ttlMs > 0 && joined.ttlMs <= 5 * 60_000);
  assert.deepEqual(joined.iceServers[0], { urls: [turnSettings.REMOTE_ASSISTANCE_STUN_URLS] });
  const { urls, username, credential } = joined.iceServers[1];
  assert.equal(urls.length, 2);
  const [expiry, scope, role] = username.split(':');
  assert.equal(scope, room);
  assert.equal(role, 'host');
  assert.ok(Number(expiry) * 1000 >= joined.expiresAt);
  assert.ok(Number(expiry) * 1000 < Date.now() + 67 * 60_000);
  assert.equal(credential, createHmac('sha1', turnSettings.REMOTE_ASSISTANCE_TURN_SECRET)
    .update(username).digest('base64'));
  assert.ok(!JSON.stringify(joined).includes(turnSettings.REMOTE_ASSISTANCE_TURN_SECRET));
});

test('pairs two roles, forwards opaque frames, and invalidates a used invite', async (t) => {
  const address = await fixture(t);
  const health = await fetch(`http://${address}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`http://${address}/rooms`)).status, 404);

  const room = randomBytes(32).toString('hex');
  const host = await connect(address);
  const hostJoined = receive(host);
  join(host, room, 'host');
  assert.deepEqual((await hostJoined).iceServers, []);

  const viewer = await connect(address, { origin: androidViewerOrigin });
  const received = [];
  viewer.on('message', (data) => received.push(JSON.parse(data.toString())));
  const ready = receive(host);
  join(viewer, room, 'viewer');
  const hostReady = await ready;
  assert.equal(hostReady.type, 'peer-ready');
  assert.ok(hostReady.ttlMs > 0 && hostReady.ttlMs <= 60 * 60_000);

  const incoming = receive(host);
  const frame = { type: 'signal', nonce: randomBytes(12).toString('base64url'), data: randomBytes(20_000).toString('base64url') };
  viewer.send(JSON.stringify(frame));
  assert.deepEqual(await incoming, frame);
  const [viewerJoined, viewerReady] = received;
  assert.equal(viewerJoined.type, 'joined');
  assert.deepEqual(viewerJoined.iceServers, []);
  assert.equal(viewerJoined.expiresAt, hostReady.expiresAt);
  assert.ok(viewerJoined.ttlMs >= hostReady.ttlMs && viewerJoined.ttlMs <= 60 * 60_000);
  assert.deepEqual(viewerReady, hostReady);

  const extra = await connect(address);
  const extraError = receive(extra);
  join(extra, room, 'viewer');
  assert.deepEqual(await extraError, { type: 'error', code: 'room_unavailable' });

  const closed = once(host, 'close');
  viewer.close();
  const [code, reason] = await closed;
  assert.equal(code, 4001);
  assert.equal(reason.toString(), 'peer_left');

  const reusedHost = await connect(address);
  const reusedHostError = receive(reusedHost);
  join(reusedHost, room, 'host');
  assert.deepEqual(await reusedHostError, { type: 'error', code: 'room_in_use' });
});

test('rejects unapproved origins without using forwarded headers', async (t) => {
  const address = await fixture(t);
  await assert.rejects(connect(address, {
    origin: 'https://unapproved.example',
    headers: { 'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'https' },
  }), /403/);
  await assert.rejects(connect(address, { origin: undefined }), /403/);
});

test('expires both endpoints after the paired lease', async (t) => {
  const address = await fixture(t, {}, { joinMs: 1000, pendingMs: 1000, activeMs: 150 });
  const room = randomBytes(32).toString('hex');
  const host = await connect(address);
  const waiting = receive(host);
  join(host, room, 'host');
  assert.equal((await waiting).type, 'joined');
  const viewer = await connect(address);
  const hostClosed = once(host, 'close');
  const viewerClosed = once(viewer, 'close');
  const ready = receive(host);
  join(viewer, room, 'viewer');
  assert.equal((await ready).type, 'peer-ready');
  const ended = await Promise.all([hostClosed, viewerClosed]);
  assert.deepEqual(ended.map(([code, reason]) => [code, reason.toString()]), [
    [4002, 'expired'], [4002, 'expired'],
  ]);
});

test('rejects malformed and oversized frames and expires idle invites', async (t) => {
  const address = await fixture(t, {}, { joinMs: 1000, pendingMs: 250, activeMs: 1000 });
  const host = await connect(address);
  const hostJoined = receive(host);
  join(host, randomBytes(32).toString('hex'), 'host');
  assert.equal((await hostJoined).type, 'joined');
  const [expired] = await once(host, 'close');
  assert.equal(expired, 4002);

  const invalid = await connect(address);
  const invalidError = receive(invalid);
  join(invalid, 'short-id', 'host');
  assert.deepEqual(await invalidError, { type: 'error', code: 'invalid_join' });

  const oversize = await connect(address);
  const oversizeClosed = once(oversize, 'close');
  oversize.send('x'.repeat(32 * 1024 + 1));
  assert.equal((await oversizeClosed)[0], 1009);
});

test('requires authentication for TURN and separates the operator token from the TURN secret', () => {
  assert.throws(() => readConfig({ ...turnSettings, REMOTE_ASSISTANCE_ACCESS_TOKEN: '' }), /TURN needs/);
  assert.throws(() => readConfig({ ...turnSettings, REMOTE_ASSISTANCE_TURN_SECRET: turnSettings.REMOTE_ASSISTANCE_ACCESS_TOKEN }), /TURN needs/);
  assert.throws(() => readConfig({ REMOTE_ASSISTANCE_TURN_URLS: 'turn:example.com?transport=other' }), /Invalid REMOTE_ASSISTANCE_TURN_URLS/);
  assert.throws(() => readConfig({ REMOTE_ASSISTANCE_HOST: '0.0.0.0' }), /non-loopback listener/);
  assert.deepEqual(readConfig({ REMOTE_ASSISTANCE_ALLOWED_ORIGINS: 'http://127.0.0.1:4173' }).origins, ['http://127.0.0.1:4173']);
});

test('account permissions bind both roles and the exact room, with either device able to arrive first', async (t) => {
  const secret = randomBytes(32).toString('hex');
  const address = await fixture(t, { ...turnSettings, REMOTE_ASSISTANCE_ACCESS_TOKEN: '',
    REMOTE_ASSISTANCE_ACCOUNT_TICKET_SECRET: secret });
  const room = randomBytes(32).toString('hex');
  const expires = Math.floor(Date.now() / 1000) + 60;
  const hostGrant = grant(secret, room, 'host', expires);
  const viewerGrant = grant(secret, room, 'viewer', expires);
  for (const [claimedRoom, role, token, code] of [
    [room, 'host', undefined, 'host_auth_required'],
    [room, 'host', viewerGrant, 'invalid_ticket'],
    [randomBytes(32).toString('hex'), 'viewer', viewerGrant, 'invalid_ticket'],
    [room, 'host', grant(secret, room, 'host', expires - 120), 'invalid_ticket'],
  ]) {
    const wc = await connect(address);
    const denied = receive(wc);
    grantedJoin(wc, claimedRoom, role, token);
    assert.deepEqual(await denied, { type: 'error', code });
  }

  const viewer = await connect(address);
  const waiting = receive(viewer);
  grantedJoin(viewer, room, 'viewer', viewerGrant);
  assert.equal((await waiting).iceServers.length, 2);

  const host = await connect(address);
  const ready = receive(viewer);
  grantedJoin(host, room, 'host', hostGrant);
  assert.equal((await ready).type, 'peer-ready');
  const hostClosed = once(host, 'close');
  viewer.close();
  await hostClosed;

  const reused = await connect(address);
  const reuseError = receive(reused);
  grantedJoin(reused, room, 'viewer', viewerGrant);
  assert.deepEqual(await reuseError, { type: 'error', code: 'room_in_use' });
});

test('Android origin accepts only the viewer role and requires a valid grant for account rooms', async (t) => {
  const secret = randomBytes(32).toString('hex');
  const address = await fixture(t, {
    REMOTE_ASSISTANCE_ACCOUNT_TICKET_SECRET: secret,
    REMOTE_ASSISTANCE_ALLOWED_ORIGINS: origin,
  });
  const room = randomBytes(32).toString('hex');
  const expires = Math.floor(Date.now() / 1000) + 60;
  const hostGrant = grant(secret, room, 'host', expires);
  const viewerGrant = grant(secret, room, 'viewer', expires);

  const wrongRole = await connect(address, { origin: androidViewerOrigin });
  const denied = receive(wrongRole);
  grantedJoin(wrongRole, room, 'host', hostGrant);
  assert.deepEqual(await denied, { type: 'error', code: 'invalid_join' });

  const host = await connect(address);
  const waiting = receive(host);
  grantedJoin(host, room, 'host', hostGrant);
  assert.equal((await waiting).type, 'joined');
  for (const ticket of [undefined, hostGrant]) {
    const android = await connect(address, { origin: androidViewerOrigin });
    const rejected = receive(android);
    grantedJoin(android, room, 'viewer', ticket);
    assert.deepEqual(await rejected, { type: 'error', code: 'invalid_ticket' });
  }

  const viewer = await connect(address, { origin: androidViewerOrigin });
  const ready = receive(host);
  grantedJoin(viewer, room, 'viewer', viewerGrant);
  assert.equal((await ready).type, 'peer-ready');
});
