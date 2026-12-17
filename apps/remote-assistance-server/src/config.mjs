import { isIP } from 'node:net';

const developmentOrigins = [
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
];
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function list(value) {
  return value ? value.split(',').map((item) => item.trim()) : [];
}

function validateIceUrls(urls, kind) {
  const syntax = kind === 'STUN'
    ? /^stuns?:(\[[\da-fA-F:]+\]|[\w.-]+)(?::(\d{1,5}))?$/
    : /^turns?:(\[[\da-fA-F:]+\]|[\w.-]+)(?::(\d{1,5}))?(?:\?transport=(?:udp|tcp))?$/;
  if (urls.length > 8 || urls.some((url) => {
    const match = syntax.exec(url);
    return !match || url.length > 255
      || (match[1].startsWith('[') && isIP(match[1].slice(1, -1)) !== 6)
      || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535));
  })) {
    throw new Error(`Invalid REMOTE_ASSISTANCE_${kind}_URLS`);
  }
}

function validateOrigin(origin) {
  if (developmentOrigins.includes(origin)) return true;
  try {
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === 'https:'
      || (url.protocol === 'http:' && loopbackHosts.has(url.hostname)));
  } catch {
    return false;
  }
}

export function readConfig(env = process.env) {
  const host = env.REMOTE_ASSISTANCE_HOST ?? '127.0.0.1';
  const port = Number(env.REMOTE_ASSISTANCE_PORT ?? 18790);
  const accessToken = env.REMOTE_ASSISTANCE_ACCESS_TOKEN ?? '';
  const accountTicketSecret = env.REMOTE_ASSISTANCE_ACCOUNT_TICKET_SECRET ?? '';
  const turnSecret = env.REMOTE_ASSISTANCE_TURN_SECRET ?? '';
  const stunUrls = list(env.REMOTE_ASSISTANCE_STUN_URLS);
  const turnUrls = list(env.REMOTE_ASSISTANCE_TURN_URLS);
  const turnTiers = ['PRIMARY', 'FALLBACK'].map((tier) => ({
    urls: list(env[`REMOTE_ASSISTANCE_TURN_${tier}_URLS`]),
    secret: env[`REMOTE_ASSISTANCE_TURN_${tier}_SECRET`] ?? '',
  }));
  const origins = env.REMOTE_ASSISTANCE_ALLOWED_ORIGINS === undefined
    ? developmentOrigins : list(env.REMOTE_ASSISTANCE_ALLOWED_ORIGINS);

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid remote assistance listen address');
  }
  if (!origins.length || origins.length > 16 || !origins.every(validateOrigin)) {
    throw new Error('Invalid REMOTE_ASSISTANCE_ALLOWED_ORIGINS');
  }
  if (accessToken && !/^[!-~]{32,256}$/.test(accessToken)) {
    throw new Error('REMOTE_ASSISTANCE_ACCESS_TOKEN needs 32–256 printable non-space ASCII characters');
  }
  if (accountTicketSecret && (!/^[!-~]{32,256}$/.test(accountTicketSecret) || accountTicketSecret === accessToken)) {
    throw new Error('REMOTE_ASSISTANCE_ACCOUNT_TICKET_SECRET needs a distinct, strong ticket secret');
  }
  if (!loopbackHosts.has(host) && !accessToken && !accountTicketSecret) {
    throw new Error('A non-loopback listener needs a host access token or account ticket secret');
  }
  validateIceUrls(stunUrls, 'STUN');
  validateIceUrls(turnUrls, 'TURN');
  if (Boolean(turnSecret) !== Boolean(turnUrls.length) || (turnSecret && (
    !/^[!-~]{32,256}$/.test(turnSecret) || (!accessToken && !accountTicketSecret)
    || turnSecret === accessToken || turnSecret === accountTicketSecret
  ))) {
    throw new Error('TURN needs URLs, a distinct TURN secret, and authenticated room creation');
  }
  const tiered = turnTiers.some(({ urls, secret }) => urls.length || secret);
  if (tiered) {
    const existingSecrets = [accessToken, accountTicketSecret, turnSecret].filter(Boolean);
    const tierSecrets = turnTiers.map(({ secret }) => secret);
    const tierUrls = turnTiers.flatMap(({ urls }) => urls);
    for (const { urls } of turnTiers) validateIceUrls(urls, 'TURN');
    if ((!accessToken && !accountTicketSecret) || turnTiers.some(({ urls, secret }) => !urls.length || !/^[!-~]{32,256}$/.test(secret))
      || new Set([...existingSecrets, ...tierSecrets]).size !== existingSecrets.length + tierSecrets.length
      || new Set(tierUrls).size !== tierUrls.length || tierUrls.some((url) => turnUrls.includes(url))) {
      throw new Error('Ordered TURN needs two separate URL groups and secrets, plus authenticated room creation');
    }
  }

  return { host, port, origins, stunUrls, turnUrls, turnSecret, turnTiers: tiered ? turnTiers : [], accessToken, accountTicketSecret };
}
