import express from 'express';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Server } from 'socket.io';
import { RuleError } from '../shared/engine.js';
import * as R from './rooms.js';
import * as S from './security.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT ?? 3000);

const app = express();
app.disable('x-powered-by');
app.use(S.securityHeaders);
app.use((req, res, next) => {
  if (req.path === '/healthz' || S.limits.http.take(S.clientIp(req.headers, req.socket.remoteAddress))) return next();
  res.status(429).type('text').send('Too many requests. Please wait a moment.');
});
app.use(express.static(path.join(root, 'public')));
app.use('/shared', express.static(path.join(root, 'shared')));
app.get('/healthz', (_req, res) => res.json({ ok: true }));

const http = createServer(app);
http.headersTimeout = 20_000;
http.requestTimeout = 30_000;

const perIp = new Map(); // ip -> open game connections
const MAX_SPECTATORS = 20; // per room, on top of the players

const io = new Server(http, {
  maxHttpBufferSize: S.LIMITS.maxPayloadBytes, // no giant messages
  pingTimeout: 20_000,
  allowRequest: (req, done) => {
    if (!S.originAllowed(req.headers)) return done('Origin not allowed', false);
    done(null, true);
  },
});

// Checked once per connection, before any event is handled.
io.use((socket, next) => {
  const ip = S.clientIp(socket.handshake.headers, socket.conn.remoteAddress);
  socket.data.ip = ip;
  if (!S.validToken(socket.handshake.auth?.token)) return next(new Error('bad-token'));
  if (io.engine.clientsCount > S.LIMITS.maxConnections) return next(new Error('busy'));
  if ((perIp.get(ip) ?? 0) >= S.LIMITS.maxConnectionsPerIp || !S.limits.connect.take(ip))
    return next(new Error('rate-limited'));
  perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
  socket.once('disconnect', () => {
    const n = (perIp.get(ip) ?? 1) - 1;
    if (n > 0) perIp.set(ip, n);
    else perIp.delete(ip);
  });
  next();
});

/** Send every socket in the room its own view of the state. */
async function broadcast(room) {
  const sockets = await io.in(room.code).fetchSockets();
  for (const s of sockets) s.emit('state', R.snapshot(room, s.data.memberId));
}

/**
 * Wrap a socket event: validates the payload shape, applies the socket's rate limit,
 * answers through the acknowledgement and then broadcasts the room's new state.
 */
function handler(socket, fn) {
  return async (...args) => {
    const reply = typeof args.at(-1) === 'function' ? args.pop() : () => {};
    const payload = args[0] ?? {};
    try {
      if (!S.isObject(payload)) throw new R.RoomError('Bad request.');
      if (!socket.data.events.take('event')) {
        // A flood of events is a bot, not a person: cut it off.
        if (++socket.data.strikes > 40) socket.disconnect(true);
        throw new R.RoomError(S.ERR_SLOW, 'slow');
      }
      const room = await fn(payload);
      reply(room ? { ok: true, code: room.code } : { ok: true });
      if (room) await broadcast(room);
    } catch (err) {
      if (err instanceof RuleError || err instanceof R.RoomError) reply({ ok: false, error: err.message, code: err.code });
      else {
        console.error(err);
        reply({ ok: false, error: 'Something went wrong on the server.' });
      }
    }
  };
}

/** A socket stops sitting in a room (it disconnected or moved to another room). */
async function departed(room, memberId) {
  if (!room || !memberId || !R.rooms.has(room.code)) return;
  // Another tab of the same player may still be connected.
  const others = (await io.in(room.code).fetchSockets()).some((s) => s.data.memberId === memberId);
  if (others) return;
  const m = room.members.find((x) => x.id === memberId);
  if (!m) return;
  m.connected = false;
  if (!room.game) {
    // Give a refreshing browser a few seconds to come back before freeing the seat.
    setTimeout(() => {
      if (m.connected || room.game || !R.rooms.has(room.code)) return;
      R.leaveLobby(room, m.id);
      if (R.rooms.has(room.code)) broadcast(room).catch(console.error);
    }, 15000).unref();
  } else {
    // Only hand host duties to someone else if the host stays away.
    setTimeout(() => {
      if (m.connected || !R.rooms.has(room.code)) return;
      const before = room.hostId;
      R.fixHost(room);
      if (room.hostId !== before) broadcast(room).catch(console.error);
    }, 15000).unref();
  }
  room.touched = Date.now();
  if (R.rooms.has(room.code)) await broadcast(room);
}

io.on('connection', (socket) => {
  const token = socket.handshake.auth.token;
  const ip = socket.data.ip;
  socket.data.events = S.eventLimiter();
  socket.data.strikes = 0;

  const current = () => (socket.data.code ? R.rooms.get(socket.data.code) : null);

  async function enter(room, member) {
    const old = current();
    const oldMember = socket.data.memberId;
    if (old && old.code !== room.code) socket.leave(old.code);
    socket.data.code = room.code;
    socket.data.memberId = member?.id ?? null;
    socket.join(room.code);
    if (old && old.code !== room.code) await departed(old, oldMember);
  }

  socket.on('create', handler(socket, async ({ name, password }) => {
    if (!S.limits.create.allowed(ip)) throw new R.RoomError("You've made a lot of rooms. Please wait a minute.", 'slow');
    const hashed = await passwordOrNull(password);
    const { room, member } = R.createRoom(token, name, hashed);
    S.limits.create.take(ip); // only rooms that were really made count
    await enter(room, member);
    return room;
  }));

  socket.on('join', handler(socket, async ({ code, name, password }) => {
    let room;
    try {
      room = R.getRoom(code);
    } catch (err) {
      if (!S.limits.joinFail.take(ip)) throw new R.RoomError('Too many wrong codes. Please wait a minute.', 'slow');
      throw err;
    }
    if (!R.isMember(room, token)) {
      if (typeof password === 'string' && password.length > S.MAX_PASSWORD) throw new R.RoomError('Wrong password.', 'password');
      // Guessing passwords is throttled per person and per room.
      if (room.password && password && (!S.limits.joinFail.allowed(ip) || !S.limits.roomPwFail.allowed(room.code)))
        throw new R.RoomError('Too many wrong attempts. Please wait a minute.', 'slow');
      if (room.game) {
        const watchers = (await io.in(room.code).fetchSockets()).filter((s) => !s.data.memberId).length;
        if (watchers >= MAX_SPECTATORS) throw new R.RoomError('This game has too many spectators already.');
      }
    }
    let result;
    try {
      result = await R.joinRoom(room, token, name, password);
    } catch (err) {
      if (err instanceof R.RoomError && err.code === 'password' && password) {
        S.limits.joinFail.take(ip);
        S.limits.roomPwFail.take(room.code);
      }
      throw err;
    }
    await enter(room, result.member);
    R.fixHost(room);
    return room;
  }));

  socket.on('settings', handler(socket, async ({ password, locked }) => {
    const room = current();
    if (!room || !socket.data.memberId) throw new R.RoomError('You are not in a room.');
    if (password !== undefined) {
      if (room.hostId !== socket.data.memberId) throw new R.RoomError('Only the host can change the password.');
      R.setPassword(room, socket.data.memberId, await passwordOrNull(password));
    }
    if (locked !== undefined) R.setLocked(room, socket.data.memberId, locked);
    return room;
  }));

  socket.on('leave', handler(socket, () => {
    const room = current();
    if (!room) return null;
    if (socket.data.memberId) R.leaveLobby(room, socket.data.memberId);
    socket.leave(room.code);
    socket.data.code = null;
    socket.data.memberId = null;
    return R.rooms.has(room.code) ? room : null;
  }));

  const withRoom = (fn) =>
    handler(socket, (payload) => {
      const room = current();
      if (!room) throw new R.RoomError('You are not in a room.');
      if (!socket.data.memberId) throw new R.RoomError('Spectators cannot do that.');
      return Promise.resolve(fn(room, payload)).then(() => room);
    });

  socket.on('start', withRoom((room) => R.startGame(room, socket.data.memberId)));
  socket.on('action', withRoom((room, action) => R.playerAction(room, socket.data.memberId, action)));
  socket.on('kick', withRoom(async (room, { memberId }) => {
    const target = R.kickMember(room, socket.data.memberId, memberId);
    for (const s of await io.in(room.code).fetchSockets()) {
      if (s.data.memberId !== target.id) continue;
      s.emit('kicked');
      s.leave(room.code);
      s.data.code = null;
      s.data.memberId = null;
    }
  }));
  socket.on('skip', withRoom((room) => R.skipCurrent(room, socket.data.memberId)));
  socket.on('lobby', withRoom((room) => R.backToLobby(room, socket.data.memberId)));

  socket.on('disconnect', () => {
    departed(current(), socket.data.memberId).catch(console.error);
  });
});

/** Empty or missing → no password. Otherwise hash it (never store it as text). */
async function passwordOrNull(pw) {
  if (pw == null || pw === '') return null;
  if (typeof pw !== 'string' || pw.length > S.MAX_PASSWORD) throw new R.RoomError(`Passwords can be up to ${S.MAX_PASSWORD} characters.`);
  return S.hashPassword(pw);
}

// A bug in one handler should never take the whole server (and every game) down.
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

setInterval(() => R.sweep(), 10 * 60 * 1000).unref();

http.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try another one, e.g. PORT=3001 npm start`);
    process.exit(1);
  }
  throw err;
});

http.listen(PORT, () => {
  console.log(`Dune Dash running at http://localhost:${http.address().port}`);
});
