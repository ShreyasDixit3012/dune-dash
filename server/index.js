import express from 'express';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Server } from 'socket.io';
import { RuleError } from '../shared/engine.js';
import * as R from './rooms.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT ?? 3000);

const app = express();
app.use(express.static(path.join(root, 'public')));
app.use('/shared', express.static(path.join(root, 'shared')));
app.get('/healthz', (_req, res) => res.json({ ok: true, rooms: R.rooms.size }));

const http = createServer(app);
const io = new Server(http);

/** Send every socket in the room its own view of the state. */
async function broadcast(room) {
  const sockets = await io.in(room.code).fetchSockets();
  for (const s of sockets) s.emit('state', R.snapshot(room, s.data.memberId));
}

function handler(socket, fn) {
  return async (payload = {}, reply = () => {}) => {
    try {
      const room = await fn(payload);
      reply({ ok: true });
      if (room) await broadcast(room);
    } catch (err) {
      if (err instanceof RuleError || err instanceof R.RoomError) reply({ ok: false, error: err.message });
      else {
        console.error(err);
        reply({ ok: false, error: 'Something went wrong on the server.' });
      }
    }
  };
}

io.on('connection', (socket) => {
  const token = String(socket.handshake.auth?.token ?? '').slice(0, 64);
  if (token.length < 16) return socket.disconnect(true);

  const current = () => (socket.data.code ? R.rooms.get(socket.data.code) : null);

  function enter(room, member) {
    if (socket.data.code && socket.data.code !== room.code) socket.leave(socket.data.code);
    socket.data.code = room.code;
    socket.data.memberId = member?.id ?? null;
    socket.join(room.code);
  }

  socket.on('create', handler(socket, ({ name }) => {
    const { room, member } = R.createRoom(token, name);
    enter(room, member);
    return room;
  }));

  socket.on('join', handler(socket, ({ code, name }) => {
    const room = R.getRoom(code);
    const { member } = R.joinRoom(room, token, name);
    enter(room, member);
    R.fixHost(room);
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

  socket.on('disconnect', async () => {
    const room = current();
    if (!room || !socket.data.memberId) return;
    // Another tab of the same player may still be connected.
    const others = (await io.in(room.code).fetchSockets()).some((s) => s.data.memberId === socket.data.memberId);
    if (others) return;
    const m = room.members.find((x) => x.id === socket.data.memberId);
    if (!m) return;
    m.connected = false;
    if (!room.game) {
      // Give a refreshing browser a few seconds to come back before freeing the seat.
      setTimeout(() => {
        if (m.connected || room.game || !R.rooms.has(room.code)) return;
        R.leaveLobby(room, m.id);
        if (R.rooms.has(room.code)) broadcast(room);
      }, 15000).unref();
    } else {
      // Only hand host duties to someone else if the host stays away.
      setTimeout(() => {
        if (m.connected || !R.rooms.has(room.code)) return;
        const before = room.hostId;
        R.fixHost(room);
        if (room.hostId !== before) broadcast(room);
      }, 15000).unref();
    }
    room.touched = Date.now();
    if (R.rooms.has(room.code)) await broadcast(room);
  });
});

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
