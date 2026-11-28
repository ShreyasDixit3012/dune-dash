// Room / lobby management. Holds players, maps reconnect tokens to seats and
// owns the authoritative game state for each room.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import * as E from '../shared/engine.js';
import { checkPassword, isObject, secureRandom, LIMITS } from './security.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I / O to avoid confusion
const IDLE_ROOM_MS = 1000 * 60 * 60 * 2; // drop empty rooms after 2 hours

export class RoomError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code; // e.g. 'password' so the client can ask for one
  }
}
const fail = (m, code) => {
  throw new RoomError(m, code);
};

export const rooms = new Map();

function newCode() {
  for (;;) {
    const bytes = randomBytes(4);
    const code = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
    if (!rooms.has(code)) return code;
  }
}

function cleanName(name) {
  const n = String(typeof name === 'string' ? name : '')
    .slice(0, 100)
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, '') // control, invisible and bidi characters
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20);
  if (!n) fail('Please enter a name.');
  return n;
}

/** `password` is an already-hashed { salt, hash } or null. */
export function createRoom(token, name, password = null) {
  if (rooms.size >= LIMITS.maxRooms) fail('The server is busy right now. Please try again in a few minutes.');
  cleanName(name); // fail before an empty room is stored
  const room = {
    code: newCode(),
    hostId: null,
    members: [], // { id, token, name, connected }
    banned: new Set(), // tokens the host removed
    password, // { salt, hash } or null
    locked: false, // host stopped new people joining
    game: null,
    touched: Date.now(),
  };
  rooms.set(room.code, room);
  const member = addMember(room, token, name);
  room.hostId = member.id;
  return { room, member };
}

function addMember(room, token, name) {
  if (room.members.length >= E.MAX_PLAYERS) fail('This room is full.');
  const clean = cleanName(name);
  if (room.members.some((m) => m.name.toLowerCase() === clean.toLowerCase()))
    fail('Someone in this room already has that name.');
  const member = { id: randomUUID().slice(0, 8), token, name: clean, connected: true };
  room.members.push(member);
  return member;
}

export function getRoom(code) {
  const c = typeof code === 'string' ? code.trim().toUpperCase() : '';
  const room = /^[A-Z]{4}$/.test(c) ? rooms.get(c) : null;
  if (!room) fail('No room with that code.');
  room.touched = Date.now();
  return room;
}

/** Is this token already seated here (a reconnect)? Reconnects skip the password. */
export const isMember = (room, token) => room.members.some((m) => m.token === token);

/**
 * Join (or rejoin) a room. Returns { member, spectator }. A password is needed by
 * newcomers (players and spectators), not by people reconnecting to their seat.
 */
export async function joinRoom(room, token, name, password) {
  if (room.banned.has(token)) fail('The host removed you from this room.');
  const existing = room.members.find((m) => m.token === token);
  if (existing) {
    existing.connected = true;
    return { member: existing, spectator: false };
  }
  if (room.locked) fail('The host has locked this room.', 'locked');
  if (room.password) {
    if (!password) fail('This room needs a password.', 'password');
    if (!(await checkPassword(String(password), room.password))) fail('Wrong password.', 'password');
    if (!rooms.has(room.code)) fail('No room with that code.');
    const again = room.members.find((m) => m.token === token); // joined from another tab meanwhile
    if (again) return { member: again, spectator: false };
  }
  if (room.game) return { member: null, spectator: true }; // late arrivals watch
  return { member: addMember(room, token, name), spectator: false };
}

export function leaveLobby(room, memberId) {
  if (room.game) return;
  room.members = room.members.filter((m) => m.id !== memberId);
  if (room.hostId === memberId) room.hostId = room.members[0]?.id ?? null;
  if (!room.members.length) rooms.delete(room.code);
}

export function startGame(room, memberId) {
  if (room.hostId !== memberId) fail('Only the host can start the game.');
  if (room.game && room.game.phase === 'playing') fail('The game has already started.');
  if (room.members.length < E.MIN_PLAYERS) fail(`You need at least ${E.MIN_PLAYERS} players.`);
  // Random seating order (Fisher-Yates with the secure generator).
  const seats = [...room.members];
  for (let i = seats.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [seats[i], seats[j]] = [seats[j], seats[i]];
  }
  room.game = E.newGame(seats.map((m) => ({ id: m.id, name: m.name })), secureRandom);
}

export function backToLobby(room, memberId) {
  if (room.hostId !== memberId) fail('Only the host can do that.');
  if (room.game?.phase === 'playing') fail('Finish the game first.');
  room.game = null;
  room.members = room.members.filter((m) => m.connected);
  if (!room.members.some((m) => m.id === room.hostId)) room.hostId = room.members[0]?.id ?? null;
}

/** Only well-formed actions reach the engine. */
function cleanAction(a) {
  if (!isObject(a)) fail('Unknown action.');
  switch (a.type) {
    case 'roll':
      return { type: 'roll' };
    case 'legBet':
      if (!E.RACING.includes(a.color)) fail('Unknown camel.');
      return { type: 'legBet', color: a.color };
    case 'tile':
      if (!Number.isInteger(a.space) || a.space < 1 || a.space > E.TRACK) fail("You can't place your tile there.");
      return { type: 'tile', space: a.space, side: a.side === 'boo' ? 'boo' : a.side === 'cheer' ? 'cheer' : null };
    case 'overall':
      if (!E.RACING.includes(a.color)) fail('Unknown camel.');
      return { type: 'overall', kind: a.kind === 'loser' ? 'loser' : a.kind === 'winner' ? 'winner' : null, color: a.color };
    default:
      fail('Unknown action.');
  }
}

export function playerAction(room, memberId, action) {
  if (!room.game) fail('The game has not started.');
  E.act(room.game, memberId, cleanAction(action), secureRandom);
}

/** Host sets or clears the room password (`hashed` is { salt, hash } or null). */
export function setPassword(room, memberId, hashed) {
  if (room.hostId !== memberId) fail('Only the host can change the password.');
  room.password = hashed;
}

export function setLocked(room, memberId, locked) {
  if (room.hostId !== memberId) fail('Only the host can lock the room.');
  room.locked = Boolean(locked);
}

/** Host removes a player from the lobby or the running game. Returns the removed member. */
export function kickMember(room, hostId, targetId) {
  if (room.hostId !== hostId) fail('Only the host can remove players.');
  if (targetId === hostId) fail("You can't remove yourself.");
  const target = room.members.find((m) => m.id === targetId);
  if (!target) fail('That player is not in this room.');
  if (room.game) E.removePlayer(room.game, targetId);
  room.members = room.members.filter((m) => m.id !== targetId);
  room.banned.add(target.token);
  return target;
}

export function skipCurrent(room, memberId) {
  const g = room.game;
  if (!g || g.phase !== 'playing') fail('No game in progress.');
  if (room.hostId !== memberId) fail('Only the host can skip a turn.');
  const cur = room.members.find((m) => m.id === E.currentPlayer(g).id);
  if (cur?.connected) fail(`${cur.name} is still connected.`);
  E.skipTurn(g);
}

/** Make sure a connected member is host. */
export function fixHost(room) {
  const host = room.members.find((m) => m.id === room.hostId);
  if (!host?.connected) {
    const next = room.members.find((m) => m.connected);
    if (next) room.hostId = next.id;
  }
}

/** What one viewer sees. */
export function snapshot(room, viewerId) {
  return {
    code: room.code,
    hostId: room.hostId,
    you: viewerId,
    locked: room.locked,
    hasPassword: Boolean(room.password),
    members: room.members.map((m) => ({ id: m.id, name: m.name, connected: m.connected })),
    game: room.game ? E.viewFor(room.game, viewerId) : null,
  };
}

export function sweep(now = Date.now()) {
  for (const [code, room] of rooms) {
    if (!room.members.some((m) => m.connected) && now - room.touched > IDLE_ROOM_MS) rooms.delete(code);
  }
}
