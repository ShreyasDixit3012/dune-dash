// End-to-end test: start the real server and play a full game with 3 socket clients.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const serverPath = fileURLToPath(new URL('../server/index.js', import.meta.url));
let proc;
let url;

/** Start a server on a free port. Returns { proc, url }. */
async function startServer(env = {}) {
  const p = spawn(process.execPath, [serverPath], { env: { ...process.env, PORT: '0', ...env } });
  p.stderr.pipe(process.stderr);
  const u = await new Promise((resolve, reject) => {
    p.stdout.on('data', (d) => {
      const m = String(d).match(/http:\/\/localhost:(\d+)/);
      if (m) resolve(`http://localhost:${m[1]}`);
    });
    p.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  return { proc: p, url: u };
}

// The bots play far faster than people, so this server's event limit is raised.
before(async () => ({ proc, url } = await startServer({ EVENTS_PER_SECOND: '100000', ROOM_CREATE_BURST: '1000' })));
after(() => proc?.kill());

function client(token, opts = {}, base = url) {
  const sock = io(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false, ...opts });
  sock.state = null;
  sock.on('state', (s) => (sock.state = s));
  sock.call = (ev, payload) => new Promise((r) => sock.emit(ev, payload, r));
  return sock;
}
const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('three players can create, join, play a full game and see only their own secrets', async () => {
  const a = client('a'.repeat(32));
  const b = client('b'.repeat(32));
  const c = client('c'.repeat(32));
  try {
    assert.equal((await a.call('create', { name: 'Ana' })).ok, true);
    await until(() => a.state);
    const code = a.state.code;
    assert.match(code, /^[A-Z]{4}$/);
    assert.equal((await b.call('join', { code: 'zzzz', name: 'Bo' })).ok, false);
    assert.equal((await b.call('join', { code: code.toLowerCase(), name: 'ana' })).error, 'Someone in this room already has that name.');
    assert.ok((await b.call('join', { code, name: 'Bo' })).ok);
    assert.ok((await c.call('join', { code, name: 'Cy' })).ok);
    await until(() => a.state.members.length === 3);
    assert.equal((await b.call('start')).error, 'Only the host can start the game.');
    assert.ok((await a.call('start')).ok);
    await until(() => a.state.game && b.state.game && c.state.game);

    const clients = { [a.state.you]: a, [b.state.you]: b, [c.state.you]: c };
    const g0 = a.state.game;
    const first = clients[g0.players[g0.turn].id];
    const other = Object.values(clients).find((s) => s !== first);
    assert.equal((await other.call('action', { type: 'roll' })).error, "It's not your turn.");

    // First player makes a secret winner bet; others must not see the colour.
    assert.ok((await first.call('action', { type: 'overall', kind: 'winner', color: 'blue' })).ok);
    await until(() => other.state.game.winnerBets.length === 1 && first.state.game.winnerBets.length === 1);
    assert.equal(other.state.game.winnerBets[0].color, null);
    assert.equal(first.state.game.winnerBets[0].color, 'blue');

    // Play the rest of the game by rolling.
    let guard = 0;
    while (a.state.game.phase === 'playing' && guard++ < 500) {
      const g = a.state.game;
      const seq = g.seq;
      const res = await clients[g.players[g.turn].id].call('action', { type: 'roll' });
      assert.ok(res.ok, res.error);
      await until(() => a.state.game.seq > seq);
    }
    assert.equal(a.state.game.phase, 'finished');
    await until(() => other.state.game.phase === 'finished');
    assert.equal(other.state.game.winnerBets[0].color, 'blue'); // revealed at the end

    // Host returns everyone to the lobby.
    assert.ok((await a.call('lobby')).ok);
    await until(() => b.state.game === null);
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test('a player who reconnects with the same token gets their seat back', async () => {
  const a = client('d'.repeat(32));
  const b = client('e'.repeat(32));
  try {
    await a.call('create', { name: 'Ana' });
    await until(() => a.state);
    await b.call('join', { code: a.state.code, name: 'Bo' });
    await a.call('start');
    await until(() => b.state?.game);
    const seat = b.state.you;
    b.close();
    await until(() => a.state.members.find((m) => m.id === seat)?.connected === false);
    const b2 = client('e'.repeat(32));
    await b2.call('join', { code: a.state.code, name: 'ignored' });
    await until(() => b2.state?.game);
    assert.equal(b2.state.you, seat);
    await until(() => a.state.members.find((m) => m.id === seat)?.connected === true);
    // Late joiners spectate.
    const s = client('f'.repeat(32));
    await s.call('join', { code: a.state.code, name: 'Sam' });
    await until(() => s.state?.game);
    assert.equal(s.state.you, null);
    assert.equal((await s.call('action', { type: 'roll' })).error, 'Spectators cannot do that.');
    s.close();
    b2.close();
  } finally {
    a.close();
  }
});

test('the host can remove a player, who is told and cannot rejoin', async () => {
  const a = client('g'.repeat(32));
  const b = client('h'.repeat(32));
  const c = client('i'.repeat(32));
  try {
    await a.call('create', { name: 'Ana' });
    await until(() => a.state);
    const code = a.state.code;
    await b.call('join', { code, name: 'Bo' });
    await c.call('join', { code, name: 'Cy' });
    await a.call('start');
    await until(() => c.state?.game);
    const cyId = c.state.you;
    let kicked = false;
    c.on('kicked', () => (kicked = true));
    assert.equal((await b.call('kick', { memberId: cyId })).error, 'Only the host can remove players.');
    assert.ok((await a.call('kick', { memberId: cyId })).ok);
    await until(() => kicked && a.state.game.players.length === 2);
    assert.ok(!a.state.members.some((m) => m.id === cyId));
    assert.equal((await c.call('join', { code, name: 'Cy' })).error, 'The host removed you from this room.');
    assert.equal((await a.call('kick', { memberId: b.state.you })).ok, false); // would leave 1 player
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test('password-protected rooms ask newcomers for the password, not reconnecting players', async () => {
  const a = client('j'.repeat(32));
  const b = client('k'.repeat(32));
  const c = client('l'.repeat(32));
  try {
    assert.ok((await a.call('create', { name: 'Ana', password: 'oasis' })).ok);
    await until(() => a.state);
    const code = a.state.code;
    assert.equal(a.state.hasPassword, true);
    assert.equal(JSON.stringify(a.state).includes('oasis'), false); // never sent back
    assert.equal((await b.call('join', { code, name: 'Bo' })).code, 'password');
    assert.equal((await b.call('join', { code, name: 'Bo', password: 'nope' })).error, 'Wrong password.');
    assert.ok((await b.call('join', { code, name: 'Bo', password: 'oasis' })).ok);
    b.close();
    const b2 = client('k'.repeat(32));
    assert.ok((await b2.call('join', { code, name: 'Bo' })).ok, 'a reconnect needs no password');
    // The host can lock the room and change or remove the password.
    assert.equal((await b2.call('settings', { locked: true })).error, 'Only the host can lock the room.');
    assert.ok((await a.call('settings', { locked: true })).ok);
    await until(() => b2.state?.locked);
    assert.equal((await c.call('join', { code, name: 'Cy', password: 'oasis' })).code, 'locked');
    assert.ok((await a.call('settings', { locked: false, password: '' })).ok);
    await until(() => b2.state && !b2.state.locked && !b2.state.hasPassword);
    assert.ok((await c.call('join', { code, name: 'Cy' })).ok);
    b2.close();
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test('wrong passwords are throttled', async () => {
  const a = client('m'.repeat(32));
  const b = client('n'.repeat(32));
  try {
    await a.call('create', { name: 'Ana', password: 'secret' });
    await until(() => a.state);
    const errors = [];
    for (let i = 0; i < 16; i++) errors.push((await b.call('join', { code: a.state.code, name: 'Bo', password: `guess${i}` })).error);
    assert.ok(errors.at(-1).startsWith('Too many'), errors.at(-1));
    // Even the right password is refused while throttled.
    assert.ok((await b.call('join', { code: a.state.code, name: 'Bo', password: 'secret' })).error.startsWith('Too many'));
  } finally {
    a.close();
    b.close();
  }
});

test('malformed messages are rejected without crashing the server', async () => {
  const a = client('o'.repeat(32));
  try {
    assert.equal((await a.call('create', null)).ok, false);
    assert.equal((await a.call('create', ['x'])).ok, false);
    assert.equal((await a.call('create', { name: { toString: 1 } })).error, 'Please enter a name.');
    assert.equal((await a.call('create', { name: '‮​' })).error, 'Please enter a name.');
    a.emit('create', 'x', 'not-a-function'); // a bogus acknowledgement
    a.emit('action'); // no payload, no acknowledgement
    assert.ok((await a.call('create', { name: '<b>Ana\u0007</b>' })).ok);
    await until(() => a.state);
    assert.equal(a.state.members[0].name, '<b>Ana</b>'); // shown escaped by the client
    const b = client('p'.repeat(32));
    await b.call('join', { code: a.state.code, name: 'Bo' });
    await a.call('start');
    await until(() => a.state.game);
    for (const bad of [{ type: 'legBet', color: '__proto__' }, { type: 'tile', space: '3' }, { type: 'tile', space: 1e9, side: 'cheer' }, { type: 'overall', kind: 'winner', color: 'constructor' }, { type: 'nope' }])
      assert.equal((await a.call('action', bad)).ok, false, JSON.stringify(bad));
    assert.equal((await fetch(`${url}/healthz`)).ok, true, 'server still up');
    b.close();
  } finally {
    a.close();
  }
});

test('connections need a valid token and our own origin', async () => {
  const errOf = (sock) => new Promise((r) => { sock.on('connect_error', (e) => r(e.message)); sock.on('connect', () => r('connected')); });
  const short = client('abc');
  assert.equal(await errOf(short), 'bad-token');
  short.close();
  const foreign = client('q'.repeat(32), { transports: ['polling'], extraHeaders: { Origin: 'https://evil.example' } });
  assert.notEqual(await errOf(foreign), 'connected');
  foreign.close();
  const page = await fetch(url);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
});

test('a flood of events from one client is slowed down, then cut off', async () => {
  const strict = await startServer(); // the default limits people get
  const a = client('r'.repeat(32), {}, strict.url);
  try {
    await new Promise((r) => a.on('connect', r));
    const replies = await Promise.all(Array.from({ length: 30 }, () => a.call('leave')));
    assert.ok(replies.some((r) => r.error === 'Slow down a little, please.'));
    assert.ok(replies.slice(0, 10).every((r) => r.ok), 'a normal burst is fine');
    for (let i = 0; i < 60; i++) a.emit('leave');
    await until(() => !a.connected);
    // Room creation is capped per IP.
    const b = client('s'.repeat(32), {}, strict.url);
    const made = [];
    for (let i = 0; i < 8; i++) made.push(await b.call('create', { name: `B${i}` }));
    assert.ok(made.at(-1).error.includes('a lot of rooms'));
    b.close();
  } finally {
    a.close();
    strict.proc.kill();
  }
});
