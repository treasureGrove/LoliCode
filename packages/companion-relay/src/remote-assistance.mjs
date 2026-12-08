import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { deny, exact, UUID } from './account-validation.mjs';
import { parseIssuerPublicKey, verifyConnectionGrant } from './device-login-grant.mjs';

const presenceMs = 30_000;
const pendingMs = 120_000;
const approvedMs = 90_000;
const rejectedMs = 30_000;
const maxRequests = 512;
const maxRememberedGrants = maxRequests * 4;
const maxStartsPerMinute = 6;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function remoteAssistanceConfig(secret, server, allowInsecureLocal, issuerPublicKey) {
  if (!secret && !server && !issuerPublicKey) return null;
  if (!/^[!-~]{32,256}$/.test(secret ?? '') || !server || server.length > 512) {
    throw new Error('Remote assistance requires a strong ticket secret and signaling URL');
  }
  let url;
  try { url = new URL(server); } catch { throw new Error('Invalid remote assistance signaling URL'); }
  const secure = url.protocol === 'wss:' || (allowInsecureLocal && url.protocol === 'ws:' && loopback.has(url.hostname));
  if (!secure || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid remote assistance signaling URL');
  }
  if (url.pathname === '/') url.pathname = '/signal';
  const loginIssuer = issuerPublicKey ? parseIssuerPublicKey(issuerPublicKey) : null;
  if (issuerPublicKey && !loginIssuer) throw new Error('Invalid device login issuer public key');
  return { secret, server: url.href, loginIssuer };
}

function roleGrant(config, room, role, expiresAt) {
  const expires = String(Math.floor(expiresAt / 1000));
  const content = `lolicode-remote-assistance-account-ticket-v1\n${room}\n${role}\n${expires}`;
  const mac = createHmac('sha256', config.secret).update(content).digest('base64url');
  return { room, role, ticket: `lcr1.${expires}.${mac}`, server: config.server };
}

export class RemoteAssistanceDirectory {
  constructor(config, accounts, now) {
    this.config = config;
    this.accounts = accounts;
    this.now = now;
    this.presence = new Map();
    this.requests = new Map();
    this.usedLoginGrants = new Map();
    this.starts = new Map();
  }

  prune() {
    const time = this.now();
    for (const [deviceId, item] of this.presence) {
      if (this.accounts.store.devices.get(deviceId)?.revoked !== false) this.presence.delete(deviceId);
      else if (item.lastSeenAt + presenceMs <= time) item.online = false;
    }
    for (const [id, request] of this.requests) {
      if (request.expiresAt <= time || !this.presence.get(request.hostId)?.online || !this.presence.get(request.viewerId)?.online) {
        this.requests.delete(id);
      }
    }
    for (const [id, until] of this.usedLoginGrants) {
      if (until <= time) this.usedLoginGrants.delete(id);
    }
    for (const [deviceId, item] of this.starts) {
      if (item.start + 60_000 <= time) this.starts.delete(deviceId);
    }
  }

  deviceDto(device) {
    const presence = this.presence.get(device.deviceId);
    return { ...device, online: presence?.online ?? false, lastSeenAt: presence?.lastSeenAt ?? 0 };
  }

  requestDto(request, ticket) {
    const { requestId, accountId, challenge, status, expiresAt, hostId, viewerId } = request;
    const host = this.accounts.deviceDto(this.accounts.store.devices.get(hostId));
    const viewer = this.accounts.deviceDto(this.accounts.store.devices.get(viewerId));
    const response = { requestId, accountId, challenge, host: this.deviceDto(host), viewer: this.deviceDto(viewer), status, expiresAt };
    if (request.loginGrant && ticket.deviceId === hostId) response.loginGrant = request.loginGrant;
    if (status === 'approved') {
      response.connection = roleGrant(this.config, request.room, ticket.deviceId === hostId ? 'host' : 'viewer', expiresAt);
    }
    return response;
  }

  request(ticket, id) {
    const request = this.requests.get(id);
    if (!request || ticket.accountId !== request.accountId || ![request.hostId, request.viewerId].includes(ticket.deviceId)) {
      deny('not_found', 404);
    }
    return request;
  }

  poll(ticket, body) {
    const managed = exact(body, ['includeViewerDevices']);
    if (!exact(body, []) && (!managed || typeof body.includeViewerDevices !== 'boolean')) deny('bad_request', 400);
    const includeViewers = ticket.kind === 'desktop' && body.includeViewerDevices === true;
    this.prune();
    this.presence.set(ticket.deviceId, { accountId: ticket.accountId, online: true, lastSeenAt: this.now() });
    const devices = this.accounts.devices(ticket).devices.filter(device => device.kind === 'desktop' || includeViewers)
      .map(device => this.deviceDto(device));
    const requests = [...this.requests.values()].filter(request => request.accountId === ticket.accountId
      && [request.hostId, request.viewerId].includes(ticket.deviceId)).map(request => this.requestDto(request, ticket));
    const self = this.accounts.deviceDto(this.accounts.store.devices.get(ticket.deviceId));
    return { device: this.deviceDto(self), devices, requests };
  }

  remove(ticket) {
    const presence = this.presence.get(ticket.deviceId);
    if (presence?.accountId === ticket.accountId) presence.online = false;
    for (const [id, request] of this.requests) {
      if (request.accountId === ticket.accountId && [request.hostId, request.viewerId].includes(ticket.deviceId)) {
        this.requests.delete(id);
      }
    }
    return { ok: true };
  }

  create(ticket, body) {
    const withGrant = exact(body, ['hostDeviceId', 'loginGrant']);
    if ((!exact(body, ['hostDeviceId']) && !withGrant) || typeof body.hostDeviceId !== 'string' || !UUID.test(body.hostDeviceId)
      || body.hostDeviceId === ticket.deviceId) deny('bad_request', 400);
    this.prune();
    const hostId = body.hostDeviceId;
    const viewerId = ticket.deviceId;
    const host = this.presence.get(hostId);
    const viewer = this.presence.get(viewerId);
    const hostDevice = this.accounts.store.devices.get(hostId);
    const viewerDevice = this.accounts.store.devices.get(viewerId);
    if (hostDevice?.kind !== 'desktop'
      || !host?.online || host.accountId !== ticket.accountId || !viewer?.online || viewer.accountId !== ticket.accountId) {
      deny('not_found', 404);
    }
    let grant;
    if (withGrant) {
      grant = this.config.loginIssuer && verifyConnectionGrant(body.loginGrant, this.config.loginIssuer, Math.floor(this.now() / 1000));
      if (!grant || grant.accountId !== ticket.accountId || grant.hostDeviceId !== hostId || grant.viewerDeviceId !== viewerId
        || grant.hostFingerprint !== hostDevice.fingerprint || grant.viewerFingerprint !== viewerDevice?.fingerprint) {
        deny('forbidden', 403);
      }
      if (this.usedLoginGrants.has(grant.requestId) || this.requests.has(grant.requestId)) deny('conflict', 409);
      if (this.usedLoginGrants.size >= maxRememberedGrants) deny('capacity', 503);
    }
    const existing = [...this.requests.values()].filter(request => request.status !== 'rejected');
    if (existing.some(request => [hostId, viewerId].some(id => request.hostId === id || request.viewerId === id))) {
      deny('conflict', 409);
    }
    if (this.requests.size >= maxRequests) deny('capacity', 503);
    const rate = this.starts.get(viewerId) ?? { start: this.now(), count: 0 };
    if (rate.count >= maxStartsPerMinute) deny('rate_limited', 429);
    rate.count++;
    this.starts.set(viewerId, rate);
    for (const [id, request] of this.requests) {
      if (request.viewerId === viewerId && request.status === 'rejected') this.requests.delete(id);
    }
    const request = { requestId: grant?.requestId ?? randomUUID(), accountId: ticket.accountId, hostId, viewerId,
      challenge: grant?.challenge ?? randomBytes(32).toString('base64url'), status: 'pending', expiresAt: this.now() + pendingMs };
    if (grant) {
      request.expiresAt = Math.min(request.expiresAt, grant.expiresAt * 1000);
      request.loginGrant = body.loginGrant;
      this.usedLoginGrants.set(grant.requestId, grant.expiresAt * 1000);
    }
    this.requests.set(request.requestId, request);
    return this.requestDto(request, ticket);
  }

  decide(ticket, id, body) {
    if (!exact(body, ['accept']) || typeof body.accept !== 'boolean') deny('bad_request', 400);
    this.prune();
    const request = this.request(ticket, id);
    if (ticket.kind !== 'desktop' || request.hostId !== ticket.deviceId) deny('forbidden', 403);
    if (request.status !== 'pending') deny('conflict', 409);
    if (body.accept) {
      request.status = 'approved';
      request.room = randomBytes(32).toString('hex');
      request.expiresAt = Math.floor((this.now() + approvedMs) / 1000) * 1000;
    } else {
      request.status = 'rejected';
      request.expiresAt = this.now() + rejectedMs;
    }
    return this.requestDto(request, ticket);
  }

  cancel(ticket, id) {
    this.prune();
    this.request(ticket, id);
    this.requests.delete(id);
    return { ok: true };
  }

  handle(ticket, method, path, body) {
    if (ticket.kind !== 'desktop' && ticket.kind !== 'phone') deny('forbidden', 403);
    if (path === '/v2/remote/presence') {
      if (method === 'POST') return this.poll(ticket, body);
      if (method === 'DELETE') return this.remove(ticket);
    }
    if (method === 'POST' && path === '/v2/remote/requests') return this.create(ticket, body);
    const match = /^\/v2\/remote\/requests\/([^/]+)(\/decision)?$/.exec(path);
    if (match && UUID.test(match[1])) {
      if (method === 'POST' && match[2]) return this.decide(ticket, match[1], body);
      if (method === 'DELETE' && !match[2]) return this.cancel(ticket, match[1]);
    }
    deny('not_found', 404);
  }
}
