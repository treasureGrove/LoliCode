import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export const androidViewerOrigin = 'https://remote-assistance.android.lolicode.com';
const turnTiersProtocol = 'lolicode-turn-tiers-v1';
const resumeProtocol = 'lolicode-viewer-resume-v1';
const resumeWindowMs = 12_000;

const wireLimit = 32 * 1024;
const signalDataLimit = 28_000;
const queuedLimit = 64 * 1024;
const socketLimit = 128;
const roomLimit = 64;
const usedRoomLimit = 4096;
const signalLimit = 180;
const signalByteLimit = 1024 * 1024;
const minute = 60_000;
const defaultTimings = { joinMs: 5_000, pendingMs: 5 * minute, activeMs: 60 * minute };

function timer(callback, milliseconds) {
  return setTimeout(callback, milliseconds).unref();
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function closeSocket(ws, code, reason) {
  if (ws?.readyState === WebSocket.OPEN) ws.close(code, reason);
}

function reject(ws, code) {
  send(ws, { type: 'error', code });
  closeSocket(ws, 1008, code);
}

function matchesAccessToken(expected, received) {
  if (!expected) return true;
  if (typeof received !== 'string' || received.length > 256) return false;
  const hash = createHash('sha256').update(received).digest();
  return timingSafeEqual(expected, hash);
}

function accountTicketExpiry(secret, { ticket, role, room }) {
  if (!secret) return null;
  const match = /^lcr1\.([1-9][0-9]{9,12})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
  if (!match || !isBase64Url(match[2], 32, 32)) return null;
  const expires = Number(match[1]) * 1000;
  const now = Date.now();
  if (expires <= now || expires > now + 120_000) return null;
  const content = `lolicode-remote-assistance-account-ticket-v1\n${room}\n${role}\n${match[1]}`;
  const expected = createHmac('sha256', secret).update(content).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'base64url')) ? expires : null;
}

function turnServer(urls, secret, roomId, role, lifetimeMs) {
  const expires = Math.ceil((Date.now() + lifetimeMs) / 1000);
  const username = `${expires}:${roomId}:${role}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { urls, username, credential };
}

function iceServers(config, roomId, role, lifetimeMs) {
  const servers = [];
  if (config.stunUrls.length) servers.push({ urls: config.stunUrls });
  if (config.turnUrls.length) {
    servers.push(turnServer(config.turnUrls, config.turnSecret, roomId, role, lifetimeMs));
  }
  return servers;
}

function lease(room) {
  return { expiresAt: room.expiresAt, ttlMs: Math.max(0, Math.ceil(room.expiryDeadline - performance.now())) };
}

function isJoin(message) {
  if (!message || message.type !== 'join' || typeof message.room !== 'string'
    || !/^[\da-f]{64}$/.test(message.room) || !['host', 'viewer'].includes(message.role)) return false;
  const keys = Object.keys(message);
  if (keys.length === 3) return true;
  if (keys.length !== 4) return false;
  if (typeof message.ticket === 'string') return message.ticket.length <= 64;
  return message.role === 'host' && typeof message.accessToken === 'string' && message.accessToken.length <= 256;
}

function isBase64Url(value, minimumLength, exactLength) {
  if (typeof value !== 'string' || !/^[\w-]+$/.test(value)) return false;
  if (exactLength && value.length !== Math.ceil(exactLength * 4 / 3)) return false;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length >= minimumLength && decoded.toString('base64url') === value;
}

function isSignal(message) {
  return message?.type === 'signal' && Object.keys(message).length === 3
    && typeof message.data === 'string' && message.data.length <= signalDataLimit
    && isBase64Url(message.nonce, 12, 12) && isBase64Url(message.data, 16);
}

export function createSignalingServer(config, timings = defaultTimings) {
  const rooms = new Map();
  const usedRooms = new Map();
  const allowedOrigins = new Set(config.origins);
  const accessHash = config.accessToken ? createHash('sha256').update(config.accessToken).digest() : null;
  const allowLegacyRooms = !config.accountTicketSecret || Boolean(accessHash);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: wireLimit, perMessageDeflate: false });
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, maxHeaderSize: 8 * 1024 }, (req, res) => {
    const healthy = req.method === 'GET' && req.url === '/healthz';
    res.writeHead(healthy ? 200 : 404, {
      'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    });
    res.end(healthy ? '{"ok":true}' : '{"error":"not_found"}');
  });
  server.maxConnections = socketLimit * 2;

  function endRoom(room, code, reason) {
    if (rooms.get(room.id) !== room) return;
    rooms.delete(room.id);
    clearTimeout(room.expiry);
    clearTimeout(room.resume?.timer);
    closeSocket(room.host, code, reason);
    closeSocket(room.viewer, code, reason);
  }

  function setExpiry(room, lifetime) {
    clearTimeout(room.expiry);
    room.expiresAt = Date.now() + lifetime;
    room.expiryDeadline = performance.now() + lifetime;
    room.expiry = timer(() => endRoom(room, 4002, 'expired'), lifetime);
  }

  function join(ws, message, viewerOnly) {
    if (!isJoin(message) || (viewerOnly && message.role !== 'viewer')) return reject(ws, 'invalid_join');
    const { room: id, role } = message;
    const accountRoom = typeof message.ticket === 'string';
    const grantExpiresAt = accountRoom ? accountTicketExpiry(config.accountTicketSecret, message) : null;
    if (accountRoom && !grantExpiresAt) return reject(ws, 'invalid_ticket');
    if (!accountRoom && role === 'host' && (!allowLegacyRooms || !matchesAccessToken(accessHash, message.accessToken))) {
      return reject(ws, 'host_auth_required');
    }
    let room = rooms.get(id);
    if (room) {
      if (room.accountRoom !== accountRoom || (accountRoom && room.grantExpiresAt !== grantExpiresAt)) {
        return reject(ws, 'invalid_ticket');
      }
      const peer = role === 'host' ? room.viewer : room.host;
      if (room[role] || peer?.readyState !== WebSocket.OPEN || performance.now() >= room.expiryDeadline) {
        return reject(ws, role === 'host' ? 'room_in_use' : 'room_unavailable');
      }
    } else {
      if (role === 'viewer' && !accountRoom) return reject(ws, 'room_unavailable');
      if (usedRooms.has(id)) return reject(ws, 'room_in_use');
      if (rooms.size >= roomLimit || usedRooms.size >= usedRoomLimit) return reject(ws, 'rate_limited');
      const now = performance.now();
      const pending = accountRoom ? Math.max(0, Math.min(timings.pendingMs, grantExpiresAt - Date.now())) : timings.pendingMs;
      room = { id, host: null, viewer: null, accountRoom, grantExpiresAt, budgetStart: now, messages: 0, bytes: 0 };
      rooms.set(id, room);
      usedRooms.set(id, now + (accountRoom ? Math.max(pending, grantExpiresAt - Date.now()) : timings.pendingMs + timings.activeMs));
      setExpiry(room, pending);
    }
    room[role] = ws;
    const paired = Boolean(room.host && room.viewer);
    const credentialsLifetime = timings.activeMs + minute + (paired ? 0 : lease(room).ttlMs);
    if (paired) setExpiry(room, timings.activeMs);
    send(ws, {
      type: 'joined',
      iceServers: iceServers(config, id, role, credentialsLifetime),
      ...lease(room),
    });
    if (paired) {
      const ready = { type: 'peer-ready', ...lease(room) };
      if (resumable.has(room.viewer)) {
        room.resume = { token: randomBytes(32), sent: 0, received: 0, history: [], bytes: 0 };
      }
      const useTiers = config.turnTiers?.length === 2
        && room.host.protocol === turnTiersProtocol && room.viewer.protocol === turnTiersProtocol;
      for (const peerRole of ['host', 'viewer']) {
        const turnTiers = useTiers ? config.turnTiers.map(({ urls, secret }) => (
          turnServer(urls, secret, id, peerRole, timings.activeMs + minute)
        )) : null;
        const resumeToken = peerRole === 'viewer' ? room.resume?.token.toString('base64url') : undefined;
        send(room[peerRole], { ...ready, resumeToken, ...(turnTiers ? { turnTiers } : {}) });
      }
    }
    return room;
  }

  // Only an existing Android viewer can rebind its signaling socket. Keep
  // original expiry, room budgets and the encrypted signal sequence intact.
  function resumeViewer(ws, message) {
    const room = rooms.get(message.room);
    const state = room?.resume;
    const received = message.received;
    if (!resumable.has(ws) || !state || Object.keys(message).length !== 4 ||
        !isBase64Url(message.token, 32, 32) ||
        !timingSafeEqual(Buffer.from(message.token, 'base64url'), state.token) ||
        room.host.readyState !== WebSocket.OPEN || performance.now() >= room.expiryDeadline ||
        !Number.isSafeInteger(received) || received < state.sent - state.history.length || received > state.sent) {
      return reject(ws, 'room_unavailable');
    }
    const previous = room.viewer;
    room.viewer = ws;
    clearTimeout(state.timer);
    state.timer = null;
    state.token = randomBytes(32);
    closeSocket(previous, 4003, 'replaced');
    send(ws, { type: 'resumed', token: state.token.toString('base64url'), received: state.received });
    for (const { frame } of state.history.slice(received - state.sent + state.history.length)) send(ws, frame);
    return room;
  }

  function forward(ws, room, message, bytes) {
    if (ws !== room.viewer && ws !== room.host) return;
    const now = performance.now();
    if (now - room.budgetStart >= minute) {
      room.budgetStart = now;
      room.messages = 0;
      room.bytes = 0;
    }
    room.messages += 1;
    room.bytes += bytes;
    if (room.messages > signalLimit || room.bytes > signalByteLimit) return reject(ws, 'rate_limited');
    if (!isSignal(message)) return reject(ws, 'invalid_signal');
    const peer = ws === room.host ? room.viewer : room.host;
    const state = room.resume;
    if (state && ws === room.host) {
      // Bound replay by bytes and count. The server only sees sealed messages.
      state.sent++;
      state.history.push({ frame: message, bytes });
      state.bytes += bytes;
      while (state.bytes > queuedLimit || state.history.length > 128) {
        state.bytes -= state.history.shift().bytes;
      }
      if (state.timer && peer.readyState !== WebSocket.OPEN) return;
    }
    if (peer?.readyState !== WebSocket.OPEN || rooms.get(room.id) !== room) return reject(ws, 'not_paired');
    if (peer.bufferedAmount + bytes > queuedLimit) return reject(ws, 'slow_peer');
    send(peer, message);
    if (state && ws === room.viewer) state.received++;
  }

  const seenPong = new WeakSet();
  const resumable = new WeakSet();
  sockets.on('connection', (ws, request) => {
    const viewerOnly = request.headers.origin === androidViewerOrigin;
    if (viewerOnly && request.headers['sec-websocket-protocol']?.split(',').some(p => p.trim() === resumeProtocol)) {
      resumable.add(ws);
    }
    let room;
    const joinTimer = timer(() => reject(ws, 'join_timeout'), timings.joinMs);
    seenPong.add(ws);
    ws.on('error', () => {});
    ws.on('pong', () => seenPong.add(ws));
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (binary) return reject(ws, room ? 'invalid_signal' : 'invalid_join');
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return reject(ws, room ? 'invalid_signal' : 'invalid_join');
      }
      if (!room) {
        clearTimeout(joinTimer);
        room = message?.type === 'resume' ? resumeViewer(ws, message) : join(ws, message, viewerOnly);
      } else {
        forward(ws, room, message, data.length);
      }
    });
    ws.once('close', (code) => {
      clearTimeout(joinTimer);
      if (!room || rooms.get(room.id) !== room || (room.viewer !== ws && room.host !== ws)) return;
      if (code === 1006 && room.viewer === ws && room.resume) {
        room.resume.timer = timer(() => endRoom(room, 4001, 'peer_left'), timings.resumeMs ?? resumeWindowMs);
      } else endRoom(room, 4001, 'peer_left');
    });
  });

  let upgradeWindow = performance.now();
  let upgradeCount = 0;
  server.on('upgrade', (req, socket, head) => {
    const now = performance.now();
    if (now - upgradeWindow >= 10_000) {
      upgradeWindow = now;
      upgradeCount = 0;
    }
    upgradeCount += 1;
    if (req.url !== '/signal') return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    if (req.headers.origin !== androidViewerOrigin && !allowedOrigins.has(req.headers.origin)) {
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
    if (upgradeCount > 64 || sockets.clients.size >= socketLimit) {
      return socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    }
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws, req));
  });

  const heartbeat = setInterval(() => {
    const now = performance.now();
    for (const [id, expiry] of usedRooms) {
      if (expiry <= now) usedRooms.delete(id);
    }
    for (const ws of sockets.clients) {
      if (ws.readyState !== WebSocket.OPEN || !seenPong.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, 15_000).unref();

  return {
    server,
    close() {
      clearInterval(heartbeat);
      for (const room of rooms.values()) {
        clearTimeout(room.expiry);
        clearTimeout(room.resume?.timer);
      }
      rooms.clear();
      usedRooms.clear();
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      return new Promise((resolve, rejectClose) => {
        server.close((error) => error ? rejectClose(error) : resolve());
      });
    },
  };
}
