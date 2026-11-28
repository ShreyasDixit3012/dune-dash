// End-to-end test: start the real server and play a full game with 3 socket clients.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const serverPath = fileURLToPath(new URL('../server/index.js', import.meta.url));
let proc;
let url;

before(async () => {
  proc = spawn(process.execPath, [serverPath], { env: { ...process.env, PORT: '0' } });
  url = await new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => {
      const m = String(d).match(/http:\/\/localhost:(\d+)/);
      if (m) resolve(`http://localhost:${m[1]}`);
    });
    proc.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
});
after(() => proc?.kill());

function client(token) {
  const sock = io(url, { auth: { token }, transports: ['websocket'], forceNew: true });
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
    assert.deepEqual(await a.call('create', { name: 'Ana' }), { ok: true });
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
