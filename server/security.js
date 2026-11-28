// Abuse protection: rate limits, connection caps, password hashing, input checks
// and HTTP security headers. Every limit can be tuned with an environment variable.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const LIMITS = {
  maxConnections: num('MAX_CONNECTIONS', 2000), // whole server
  maxConnectionsPerIp: num('MAX_CONNECTIONS_PER_IP', 30), // a party on one Wi-Fi shares an IP
  maxRooms: num('MAX_ROOMS', 500),
  maxPayloadBytes: 8 * 1024,
};

export const ERR_SLOW = 'Slow down a little, please.';

/**
 * Token-bucket rate limiter: `burst` requests at once, refilled at one request every
 * `refillMs`. take(key) returns true while the key is under its limit.
 */
export class RateLimiter {
  constructor({ burst, refillMs, maxKeys = 50_000 }) {
    Object.assign(this, { burst, refillMs, maxKeys });
    this.buckets = new Map();
  }

  take(key, cost = 1, now = Date.now()) {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.prune(now);
      b = { tokens: this.burst, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + (now - b.at) / this.refillMs);
    b.at = now;
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  /** Would take() succeed right now? Doesn't use anything up. */
  allowed(key, now = Date.now()) {
    const b = this.buckets.get(key);
    return !b || Math.min(this.burst, b.tokens + (now - b.at) / this.refillMs) >= 1;
  }

  /** Forget keys that have refilled completely (they behave like new keys anyway). */
  prune(now = Date.now()) {
    for (const [k, b] of this.buckets) {
      if (b.tokens + (now - b.at) / this.refillMs >= this.burst) this.buckets.delete(k);
    }
    // Still full of active abusers: drop the oldest entries rather than grow forever.
    while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value);
  }
}

/** Shared limiters (per IP unless noted). */
export const limits = {
  connect: new RateLimiter({ burst: 40, refillMs: 2_000 }), // new sockets
  create: new RateLimiter({ burst: num('ROOM_CREATE_BURST', 6), refillMs: 60_000 }), // new rooms
  joinFail: new RateLimiter({ burst: 12, refillMs: 20_000 }), // wrong codes or passwords
  roomPwFail: new RateLimiter({ burst: 25, refillMs: 10_000 }), // wrong passwords, per room
  http: new RateLimiter({ burst: 300, refillMs: 200 }),
};
setInterval(() => Object.values(limits).forEach((l) => l.prune()), 5 * 60_000).unref();

/** A fresh per-socket limiter for game events (roll, bet, kick…). */
const EVENTS_PER_SECOND = num('EVENTS_PER_SECOND', 4);
export const eventLimiter = () =>
  new RateLimiter({ burst: Math.max(15, EVENTS_PER_SECOND * 2), refillMs: 1000 / EVENTS_PER_SECOND, maxKeys: 1 });

// ---------------------------------------------------------------------------
// Client IP
// ---------------------------------------------------------------------------
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY ?? '');

/**
 * The client's IP. Behind a trusted proxy (Render, set TRUST_PROXY=1) the proxy's
 * headers are used. Otherwise they are ignored, because anyone can send them.
 */
export function clientIp(headers, remoteAddress) {
  if (TRUST_PROXY) {
    const h = headers['true-client-ip'] || headers['cf-connecting-ip'] || String(headers['x-forwarded-for'] ?? '').split(',')[0];
    const ip = String(h ?? '').trim();
    if (ip) return ip.slice(0, 64);
  }
  return String(remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------
export const MAX_PASSWORD = 64;
const scryptAsync = (pw, salt) =>
  new Promise((ok, bad) => scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? bad(e) : ok(k))));

export async function hashPassword(pw) {
  const salt = randomBytes(16);
  return { salt, hash: await scryptAsync(pw, salt) };
}

export async function checkPassword(pw, stored) {
  const hash = await scryptAsync(String(pw ?? ''), stored.salt);
  return timingSafeEqual(hash, stored.hash);
}

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------
export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const validToken = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(t);

/** Uniform random number in [0, 1) from the OS's secure generator: dice can't be predicted. */
export const secureRandom = () => randomBytes(6).readUIntBE(0, 6) / 2 ** 48;

// ---------------------------------------------------------------------------
// HTTP headers
// ---------------------------------------------------------------------------
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // the board positions cells with inline style attributes
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (req.secure || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https'))
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}

/**
 * Browsers always send Origin on WebSocket and cross-site requests. Refuse other
 * websites' pages: only our own pages (same host) may open a game connection.
 * Scripts that send no Origin are still limited by the rate limits.
 */
export function originAllowed(headers) {
  const origin = headers.origin;
  if (!origin) return true;
  const extra = String(process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  try {
    const u = new URL(origin);
    return u.host === headers.host || (TRUST_PROXY && u.host === headers['x-forwarded-host']) || extra.includes(u.origin);
  } catch {
    return false;
  }
}
