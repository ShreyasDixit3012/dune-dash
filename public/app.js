import { RACING, CRAZY, TRACK, validTileSpaces, OVERALL_PAYOUTS } from '/shared/engine.js';

// ---------------------------------------------------------------------------
// Identity & connection
// ---------------------------------------------------------------------------
const store = {
  get: (k) => localStorage.getItem(`dd-${k}`),
  set: (k, v) => (v == null ? localStorage.removeItem(`dd-${k}`) : localStorage.setItem(`dd-${k}`, v)),
};
if (!store.get('token')) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  store.set('token', Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''));
}

const socket = io({ auth: { token: store.get('token') } });
let state = null; // latest snapshot from the server
const ui = {
  mode: null, // null | 'tile' | 'overall'
  tileSide: 'cheer',
  overallKind: 'winner',
  seenLeg: null,
  seenResults: false,
  lastRollSeq: null,
};

let urlRoom = new URLSearchParams(location.search).get('room');
// An invite link can carry the room password in the #fragment, which browsers never
// send to the server. Read it once, then take it out of the address bar.
let linkPassword = new URLSearchParams(location.hash.slice(1)).get('pw');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);

/** Passwords this browser knows, per room, so invite links can include them. */
const roomPw = {
  get: (code) => (code ? store.get(`pw-${code.toUpperCase()}`) : null),
  set: (code, pw) => store.set(`pw-${code.toUpperCase()}`, pw || null),
};

socket.on('connect', () => {
  const code = store.get('room');
  if (code) emit('join', { code, name: store.get('name') || 'Player', password: roomPw.get(code) || undefined }, { quiet: true });
  else if (!state) render();
});
socket.on('connect_error', (err) => {
  const msg = {
    'rate-limited': 'Too many connections from your network. Retrying shortly…',
    busy: 'The server is very busy. Retrying shortly…',
    'bad-token': 'Your browser data looks broken. Clearing it — please reload.',
  }[err.message];
  if (err.message === 'bad-token') store.set('token', null);
  if (msg) toast(msg);
});
socket.on('disconnect', () => toast('Connection lost — reconnecting…'));
socket.on('kicked', () => {
  if (state) roomPw.set(state.code, null);
  store.set('room', null);
  state = null;
  modal = null;
  history.replaceState(null, '', '/');
  urlRoom = null;
  render();
  toast('The host removed you from the room.');
});
socket.on('state', (s) => {
  const prev = state;
  state = s;
  store.set('room', s.code);
  history.replaceState(null, '', `?room=${s.code}`);
  if (!s.game) {
    ui.mode = null;
    ui.seenLeg = null;
    ui.seenResults = false;
  } else if (!prev?.game) {
    ui.seenLeg = s.game.lastLeg?.leg ?? null; // don't replay old popups after a refresh
    ui.seenResults = s.game.phase === 'finished';
  }
  render();
});

function emit(event, payload = {}, { quiet = false } = {}) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res) => {
      if (!res?.ok) {
        if (event === 'join' && res?.code === 'password' && !quiet) {
          // Ask for the password, then try again.
          ui.pwRoom = String(payload.code).toUpperCase();
          ui.pwError = payload.password ? res.error : '';
          modal = 'password';
          renderModals();
          $('#join-pw')?.focus();
        } else if (quiet) {
          store.set('room', null);
          render();
        } else toast(res?.error || 'Something went wrong.');
      }
      resolve(res);
    });
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cap = (s) => s[0].toUpperCase() + s.slice(1);

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

const camelSvg = (flip) => `
  <svg class="camel-svg${flip ? ' flip' : ''}" viewBox="0 0 48 30" aria-hidden="true">
    <path d="M6 20c0-4 3-7 7-7 1-5 5-8 9-5 3-3 7-2 9 2 2 1 4 3 5 5l3-7c1-2 3-3 5-2l1 2-2 1-3 9c-1 2-3 3-5 3v6h-3v-6H15v6h-3v-6c-4 0-6-1-6-1z"/>
  </svg>`;

function camelToken(c, moved) {
  const crazy = CRAZY.includes(c);
  return `<div class="camel c-${c}${crazy ? ' crazy' : ''}${moved ? ' moved' : ''}" title="${cap(c)}${crazy ? ' crazy camel (runs backwards)' : ' camel'}">
    ${camelSvg(crazy)}<span class="camel-label">${crazy ? '↺' : c[0].toUpperCase()}</span>
  </div>`;
}

const legChip = (b) => `<span class="chip c-${b.color}" title="${cap(b.color)} leg tile worth ${b.value}">${b.value}</span>`;

/** 5×5 perimeter → grid row/col for spaces 1–16 (clockwise from top-left). */
function cellPos(space) {
  if (space <= 5) return [1, space];
  if (space <= 9) return [space - 4, 5];
  if (space <= 13) return [5, 14 - space];
  return [18 - space, 1];
}

const me = () => state?.game?.players.find((p) => p.id === state.you);
const nameOf = (id) => state.game.players.find((p) => p.id === id)?.name ?? '?';
const isMyTurn = () => state?.game?.phase === 'playing' && state.game.players[state.game.turn]?.id === state.you;

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------
function render() {
  const app = $('#app');
  if (!state) app.innerHTML = homeScreen();
  else if (!state.game) app.innerHTML = lobbyScreen();
  else app.innerHTML = gameScreen();
  renderModals();
}

function homeScreen() {
  const name = esc(store.get('name') || '');
  return `
  <section class="home">
    <div class="hero">
      <div class="hero-camels">${['blue', 'green', 'yellow', 'red', 'purple'].map((c) => camelToken(c)).join('')}</div>
      <h1>Dune Dash</h1>
      <p class="tagline">Bet on a wild camel race with 2–8 friends. No sign-up, just share a code.</p>
    </div>
    <form class="card home-form" data-form="home">
      <label for="name">Your name</label>
      <input id="name" name="name" maxlength="20" autocomplete="nickname" placeholder="e.g. Sam" value="${name}" required />
      ${urlRoom ? `
        <button class="btn primary big" data-act="join-url">Join room ${esc(urlRoom.toUpperCase())}</button>
        <button type="button" class="btn ghost" data-act="create">Create a new room instead</button>
      ` : `
        <details class="pw-opt">
          <summary>🔒 Add a room password <span class="muted">(optional)</span></summary>
          <input id="newpw" type="password" maxlength="64" autocomplete="new-password" placeholder="Friends need this to join" aria-label="Room password" />
          <p class="small muted">Your invite link will include it, so friends you send the link to won't have to type it.</p>
        </details>
        <button type="button" class="btn primary big" data-act="create">Create a room</button>
        <div class="divider"><span>or join friends</span></div>
        <div class="join-row">
          <input id="code" name="code" maxlength="4" placeholder="CODE" autocapitalize="characters" aria-label="Room code" />
          <button class="btn" data-act="join">Join</button>
        </div>
      `}
    </form>
    <details class="card rules">
      <summary>How to play (1 minute)</summary>
      ${rulesHtml()}
    </details>
  </section>`;
}

function rulesHtml() {
  return `
  <p>Five racing camels run clockwise round a 16-space track. You don't own a camel — you <b>bet</b> on them. Most coins at the end wins. Everyone starts with 3 coins.</p>
  <p>On your turn, do <b>one</b> of these:</p>
  <ol>
    <li><b>Roll a die</b> — a random die leaves the pyramid and moves its camel 1–3 spaces. You get a pyramid ticket worth +1 coin at the end of the leg.</li>
    <li><b>Take a leg bet</b> — grab the top tile of a colour (5, 3, 2, 2). When the leg ends: that camel 1st = tile value, 2nd = +1, anything else = −1.</li>
    <li><b>Place your spectator tile</b> on an empty space (not space 1, not next to someone else's tile): <b>+1</b> pushes camels that land there one space further (on top), <b>−1</b> pushes them back one (underneath). You earn 1 coin every time a camel lands on it. Your tile <b>stays on the board between legs</b>; use this action again to move or flip it.</li>
    <li><b>Bet on the overall winner or loser</b> in secret. Earlier correct bets pay more (8, 5, 3, 2, 1…). Wrong bets cost 1.</li>
  </ol>
  <p><b>Stacking:</b> a camel carries everything on its back, and lands on top of camels already there. The camel on top of a stack is ahead.</p>
  ${crazyHtml()}
  <p>A <b>leg</b> ends when 5 of the 6 dice have been rolled. The race ends the moment a racing camel crosses the finish line after space 16.</p>`;
}

function crazyHtml() {
  return `
  <div class="crazy-box">
    <p><b>The black &amp; white crazy camels</b> ${camelToken('black')} ${camelToken('white')}</p>
    <ul>
      <li>They run <b>backwards</b> (anticlockwise) and never win or lose — they're just chaos.</li>
      <li>The <b>grey die</b> moves them. It shows a number (1–3) in black or white: that colour moves back that many spaces.</li>
      <li>Like any camel, a crazy camel <b>carries everything on its back</b>. If it moves while racing camels sit on top of it, it drags them backwards with it. If a racing camel lands on a crazy camel, it just stacks on top.</li>
      <li><b>Two exceptions</b> decide which crazy camel moves:
        <ol>
          <li>If only <b>one</b> crazy camel has racing camels on its back, <b>that one moves</b> — whatever colour was rolled.</li>
          <li>Otherwise, if one crazy camel sits <b>directly on top of</b> the other, <b>the top one moves</b>.</li>
        </ol>
      </li>
      <li>Spectator tiles work in their direction of travel: <b>+1</b> sends them one more space backwards, <b>−1</b> one space forwards (underneath).</li>
    </ul>
  </div>`;
}

function lobbyScreen() {
  const s = state;
  const isHost = s.hostId === s.you;
  const link = `${location.origin}/?room=${s.code}`;
  const pwKnown = s.hasPassword && roomPw.get(s.code);
  const enough = s.members.length >= 2;
  return `
  <section class="lobby">
    <div class="card lobby-card">
      <p class="muted">Room code</p>
      <div class="room-code" aria-label="Room code ${s.code.split('').join(' ')}">${s.code}</div>
      ${securityTags(s)}
      <div class="lobby-share">
        <input readonly value="${esc(link)}" aria-label="Invite link" data-select />
        <button class="btn" data-act="copy">${pwKnown ? 'Copy invite link + password' : 'Copy invite link'}</button>
      </div>
      ${isHost ? securityHtml(s) : ''}
      <h2>Players <span class="muted">${s.members.length}/8</span></h2>
      <ul class="lobby-list">
        ${s.members.map((m, i) => `
          <li class="${m.connected ? '' : 'offline'}">
            <span class="avatar a${i % 8}">${esc(m.name[0].toUpperCase())}</span>
            <span>${esc(m.name)}${m.id === s.you ? ' <span class="muted">(you)</span>' : ''}</span>
            ${m.id === s.hostId ? '<span class="tag">host</span>' : ''}
            ${m.connected ? '' : '<span class="tag warn">reconnecting…</span>'}
            ${state.hostId === state.you && m.id !== state.you ? `<button class="kick" data-act="kick" data-id="${m.id}" data-name="${esc(m.name)}" title="Remove ${esc(m.name)} from the room" aria-label="Remove ${esc(m.name)}">✕</button>` : ''}
          </li>`).join('')}
      </ul>
      ${isHost
        ? `<button class="btn primary big" data-act="start" ${enough ? '' : 'disabled'}>${enough ? 'Start the race' : 'Waiting for at least 2 players…'}</button>
           <p class="muted small">Best with 3–8 players. Seats are shuffled when the race starts.</p>`
        : `<p class="waiting">Waiting for the host to start…</p>`}
      <button class="btn ghost" data-act="leave">Leave room</button>
    </div>
    <details class="card rules"><summary>How to play</summary>${rulesHtml()}</details>
  </section>`;
}

function securityTags(s) {
  return `<p class="sec-tags">${s.hasPassword ? '<span class="tag">🔒 password</span>' : ''}${s.locked ? '<span class="tag warn">⛔ locked</span>' : ''}</p>`;
}

function securityHtml(s) {
  return `
  <div class="security">
    <div class="sec-row">
      <span>${s.hasPassword ? '🔒 New people need the password.' : '🔓 Anyone with the code can join.'}</span>
      <span class="sec-btns">
        <button class="btn small" data-act="setpw">${s.hasPassword ? 'Change' : 'Add password'}</button>
        ${s.hasPassword ? '<button class="btn small ghost" data-act="clearpw">Remove</button>' : ''}
      </span>
    </div>
    <div class="sec-row">
      <span>${s.locked ? '⛔ Locked: nobody new can join or watch.' : 'Got everyone? Lock the room to keep others out.'}</span>
      <span class="sec-btns"><button class="btn small" data-act="lock">${s.locked ? 'Unlock' : 'Lock room'}</button></span>
    </div>
  </div>`;
}

function gameScreen() {
  const g = state.game;
  const cur = g.players[g.turn];
  const myTurn = isMyTurn();
  const spectator = !me();
  const curMember = state.members.find((m) => m.id === cur?.id);
  const canSkip = g.phase === 'playing' && state.hostId === state.you && curMember && !curMember.connected;
  let banner;
  if (g.phase === 'finished') banner = `<div class="banner done">🏁 Race over! <button class="btn small" data-act="results">See results</button></div>`;
  else if (myTurn) banner = `<div class="banner mine">Your turn — pick one action</div>`;
  else banner = `<div class="banner">Waiting for <b>${esc(cur.name)}</b>${curMember && !curMember.connected ? ' (disconnected)' : ''}…
      ${canSkip ? '<button class="btn small" data-act="skip">Skip their turn</button>' : ''}</div>`;
  return `
  <header class="topbar">
    <div class="brand">🐪 Dune Dash</div>
    <div class="top-info">
      <span>Leg <b>${g.leg}</b></span>
      <span class="room-pill" title="Room code">Room <b>${state.code}</b>${state.hasPassword ? ' 🔒' : ''}</span>
      ${state.hostId === state.you
        ? `<button class="btn small ghost" data-act="lock" title="${state.locked ? 'Room locked: nobody new can watch. Click to unlock.' : 'Lock the room so nobody new can watch'}">${state.locked ? '⛔ Locked' : '🔓 Lock'}</button>`
        : state.locked ? '<span class="tag warn">⛔ locked</span>' : ''}
      ${spectator ? '<span class="tag">spectating</span>' : `<span class="coins-pill">🪙 <b>${me().coins}</b></span>`}
      <button class="btn small ghost" data-act="help" aria-label="How to play">?</button>
    </div>
  </header>
  ${banner}
  <div class="layout">
    <aside class="col-left">${playersHtml(g, 'wide-only')}${logHtml(g, 'log-left')}</aside>
    <section class="board-wrap">${boardHtml(g)}</section>
    <aside class="side">
      ${spectator ? '' : actionsHtml(g, myTurn)}
      ${playersHtml(g, 'narrow-only')}
      ${logHtml(g, 'log-side')}
    </aside>
  </div>`;
}

function boardHtml(g) {
  const ev = g.lastEvent?.type === 'roll' ? g.lastEvent : null;
  const moved = new Set(ev?.unit ?? []);
  const tileTargets = ui.mode === 'tile' && isMyTurn() ? new Set(validTileSpaces(g, state.you)) : new Set();
  const cells = [];
  for (let s = 1; s <= TRACK; s++) {
    const [r, c] = cellPos(s);
    const stack = g.board.stacks[s] || [];
    const tile = g.board.tiles[s];
    const target = tileTargets.has(s);
    cells.push(`
      <div class="space${target ? ' target' : ''}${s === 1 ? ' start' : ''}${s === TRACK ? ' last' : ''}${ev && ev.to === s ? ' landed' : ''}"
           style="grid-row:${r};grid-column:${c}" ${target ? `data-act="place" data-space="${s}" role="button" tabindex="0" aria-label="Place tile on space ${s}"` : ''}>
        <span class="space-num">${s}</span>
        ${s === TRACK ? '<span class="flag" title="Finish line after this space">🏁</span>' : ''}
        ${tile ? `<div class="spec ${tile.side}" title="${esc(nameOf(tile.owner))}'s ${tile.side === 'cheer' ? 'cheering +1' : 'booing −1'} tile">
            <b>${tile.side === 'cheer' ? '+1' : '−1'}</b><span>${esc(nameOf(tile.owner))}</span></div>` : ''}
        <div class="stack">${stack.map((c) => camelToken(c, moved.has(c))).join('')}</div>
        ${target ? `<span class="target-hint">${ui.tileSide === 'cheer' ? '+1' : '−1'}</span>` : ''}
      </div>`);
  }
  const finishers = Object.entries(g.board.stacks).filter(([s]) => Number(s) > TRACK);
  return `
  <div class="board" role="img" aria-label="Race track">
    ${cells.join('')}
    <div class="center">
      ${pyramidHtml(g, ev)}
      ${finishers.length ? `<div class="finishers"><b>Crossed the line:</b> ${finishers.map(([, st]) => st.map((c) => camelToken(c)).join('')).join('')}</div>` : ''}
      ${raceOrderHtml(g)}
    </div>
  </div>`;
}

function pyramidHtml(g, ev) {
  const dice = [...RACING, 'grey'].map((d) => {
    const r = g.rolled.find((x) => x.die === d);
    const dieClass = d === 'grey' ? (r ? `c-${r.color}` : 'c-grey') : `c-${d}`;
    return r
      ? `<div class="die ${dieClass} rolled" title="${cap(d)} die rolled ${r.value}${d === 'grey' ? ` (${r.color})` : ''}">${r.value}</div>`
      : `<div class="die ${dieClass} waiting" title="${cap(d)} die still in the pyramid">?</div>`;
  });
  let last = '';
  if (ev) {
    const isNew = ui.lastRollSeq !== g.seq;
    ui.lastRollSeq = g.seq;
    last = `<div class="last-roll${isNew ? ' pop' : ''}">
      <div class="die big c-${ev.die === 'grey' ? ev.color : ev.die}">${ev.value}</div>
      <div><b>${esc(nameOf(ev.player))}</b> rolled ${ev.die === 'grey' ? `grey: <b>${ev.camel}</b> crazy camel` : `<b>${ev.die}</b>`}
      ${ev.die === 'grey' ? 'back' : ''} ${ev.value}${ev.unit.length > 1 ? `, carrying ${ev.unit.length - 1}` : ''}${ev.tile ? ` — hit ${esc(nameOf(ev.tile.owner))}'s ${ev.tile.side === 'cheer' ? '+1' : '−1'} tile` : ''}</div>
    </div>`;
  }
  return `
  <div class="pyramid">
    <div class="pyr-title">Leg ${g.leg} · ${g.diceLeft.length - 1} roll${g.diceLeft.length - 1 === 1 ? '' : 's'} left</div>
    <div class="dice">${dice.join('')}</div>
    ${last}
    <button class="link" data-act="crazy">How do the ${camelToken('black')}${camelToken('white')} crazy camels work?</button>
  </div>`;
}

function raceOrderHtml(g) {
  const order = rankingOf(g.board);
  return `<div class="order"><span class="muted">Standing:</span> ${order.map((c, i) => `<span class="ord c-${c}" title="${i + 1}. ${cap(c)}">${i + 1}</span>`).join('')}</div>`;
}

function rankingOf(board) {
  const list = [];
  for (const [s, st] of Object.entries(board.stacks)) st.forEach((c, i) => RACING.includes(c) && list.push({ c, s: +s, i }));
  return list.sort((a, b) => b.s - a.s || b.i - a.i).map((x) => x.c);
}

function actionsHtml(g, myTurn) {
  if (g.phase !== 'playing') return '';
  const p = me();
  const dis = myTurn ? '' : 'disabled';

  const legTiles = RACING.map((c) => {
    const top = g.legStacks[c].at(-1);
    const left = g.legStacks[c].length;
    return `<button class="leg-tile c-${c}" data-act="legBet" data-color="${c}" ${myTurn && top ? '' : 'disabled'}
        title="${top ? `Take the ${c} ${top} tile (${left} left)` : `No ${c} tiles left`}">
        <span class="leg-val">${top ?? '—'}</span>
        <span class="leg-left">${left} left</span>
      </button>`;
  }).join('');

  let tilePanel = '';
  if (ui.mode === 'tile') {
    tilePanel = `
      <div class="subpanel">
        <div class="seg" role="group" aria-label="Tile side">
          <button class="${ui.tileSide === 'cheer' ? 'on' : ''}" data-act="side" data-side="cheer">+1 Cheer</button>
          <button class="${ui.tileSide === 'boo' ? 'on' : ''}" data-act="side" data-side="boo">−1 Boo</button>
        </div>
        <p class="hint">Now tap a <b>glowing space</b> on the board.</p>
        <button class="btn small ghost" data-act="cancel">Cancel</button>
      </div>`;
  }
  let overallPanel = '';
  if (ui.mode === 'overall') {
    overallPanel = `
      <div class="subpanel">
        <div class="seg" role="group" aria-label="Bet type">
          <button class="${ui.overallKind === 'winner' ? 'on' : ''}" data-act="kind" data-kind="winner">🏆 Winner</button>
          <button class="${ui.overallKind === 'loser' ? 'on' : ''}" data-act="kind" data-kind="loser">🐢 Loser</button>
        </div>
        <p class="hint">Which camel will finish ${ui.overallKind === 'winner' ? 'first' : 'last'}? Next correct ${ui.overallKind} bet pays
          <b>${OVERALL_PAYOUTS[(ui.overallKind === 'winner' ? g.winnerBets : g.loserBets).length] ?? 1}</b> (if all earlier ones were right).</p>
        <div class="color-pick">
          ${RACING.map((c) => `<button class="pick c-${c}" data-act="overall" data-color="${c}" ${p.finishCards.includes(c) ? '' : 'disabled'} title="${cap(c)}">${camelSvg(false)}</button>`).join('')}
        </div>
        <button class="btn small ghost" data-act="cancel">Cancel</button>
      </div>`;
  }

  return `
  <div class="card actions ${myTurn ? 'active' : ''}">
    <h3>${myTurn ? 'Choose an action' : 'Actions'} <span class="muted small">${myTurn ? '' : '(on your turn)'}</span></h3>
    <button class="action roll" data-act="roll" ${dis}>
      <span class="a-icon">🎲</span>
      <span><b>Roll a die</b><small>Move a random camel · +1 coin at leg end</small></span>
    </button>
    <div class="action-block">
      <div class="action-head"><span class="a-icon">🎟️</span><span><b>Leg bet</b><small>Who leads when this leg ends? 1st pays the tile, 2nd pays 1, else −1</small></span></div>
      <div class="leg-tiles">${legTiles}</div>
    </div>
    <button class="action ${ui.mode === 'tile' ? 'selected' : ''}" data-act="tile" ${dis}>
      <span class="a-icon">📣</span>
      <span><b>${p.tile ? 'Move/flip your spectator tile' : 'Place spectator tile'}</b><small>Earn 1 coin each time a camel lands on it</small></span>
    </button>
    ${tilePanel}
    <button class="action ${ui.mode === 'overall' ? 'selected' : ''}" data-act="overallMode" ${myTurn && p.finishCards.length ? '' : 'disabled'}>
      <span class="a-icon">🏁</span>
      <span><b>Bet on race winner / loser</b><small>Secret · early correct bets pay 8, 5, 3, 2, 1</small></span>
    </button>
    ${overallPanel}
    ${myBetsHtml(g, p)}
  </div>`;
}

function myBetsHtml(g, p) {
  const mine = [
    ...g.winnerBets.filter((b) => b.player === p.id).map((b) => ({ ...b, kind: '🏆' })),
    ...g.loserBets.filter((b) => b.player === p.id).map((b) => ({ ...b, kind: '🐢' })),
  ];
  if (!mine.length) return '';
  return `<p class="small muted my-bets">Your secret bets: ${mine.map((b) => `${b.kind}<span class="chip c-${b.color}">&nbsp;</span>`).join(' ')}</p>`;
}

function playersHtml(g, where = '') {
  const totals = { winner: g.winnerBets, loser: g.loserBets };
  return `
  <div class="card players ${where}">
    <h3>Players</h3>
    <ul>
      ${g.players.map((p, i) => {
        const m = state.members.find((x) => x.id === p.id);
        const wb = totals.winner.filter((b) => b.player === p.id).length;
        const lb = totals.loser.filter((b) => b.player === p.id).length;
        return `
        <li class="${i === g.turn && g.phase === 'playing' ? 'turn' : ''} ${m?.connected === false ? 'offline' : ''}">
          <span class="avatar a${i % 8}">${esc(p.name[0].toUpperCase())}</span>
          <div class="p-main">
            <div class="p-name">${esc(p.name)}${p.id === state.you ? ' <span class="muted">(you)</span>' : ''}
              ${p.id === state.hostId ? '<span class="tag">host</span>' : ''}
              ${m?.connected === false ? '<span class="tag warn">offline</span>' : ''}</div>
            <div class="p-stuff">
              ${p.legBets.map(legChip).join('')}
              ${p.tickets ? `<span class="mini" title="Pyramid tickets">🎲×${p.tickets}</span>` : ''}
              ${p.tile ? `<span class="mini" title="Spectator tile">📣${p.tile.side === 'cheer' ? '+1' : '−1'}@${p.tile.space}</span>` : ''}
              ${wb ? `<span class="mini" title="Secret winner bets">🏆×${wb}</span>` : ''}
              ${lb ? `<span class="mini" title="Secret loser bets">🐢×${lb}</span>` : ''}
            </div>
          </div>
          <span class="p-coins" title="Coins">🪙 ${p.coins}</span>
          ${state.hostId === state.you && p.id !== state.you ? `<button class="kick" data-act="kick" data-id="${p.id}" data-name="${esc(p.name)}" title="Remove ${esc(p.name)} from the room" aria-label="Remove ${esc(p.name)}">✕</button>` : ''}
        </li>`;
      }).join('')}
    </ul>
  </div>`;
}

function logHtml(g, where) {
  return `
  <div class="card log ${where}">
    <h3>What happened</h3>
    <ol reversed>${g.log.slice(-40).reverse().map((l) => `<li class="k-${l.kind}">${esc(l.text)}</li>`).join('')}</ol>
  </div>`;
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------
let modal = null; // 'help' | 'leg' | 'results'
function renderModals() {
  const root = $('#modal-root');
  const g = state?.game;
  if (!modal && g) {
    if (g.phase === 'finished' && !ui.seenResults) {
      modal = 'results';
      ui.seenResults = true;
      ui.seenLeg = g.lastLeg?.leg ?? ui.seenLeg;
    } else if (g.lastLeg && g.lastLeg.leg !== ui.seenLeg) {
      modal = 'leg';
      ui.seenLeg = g.lastLeg.leg;
    }
  }
  if (!modal) return (root.innerHTML = '');
  let body = '';
  if (modal === 'help') body = `<h2>How to play</h2>${rulesHtml()}`;
  if (modal === 'crazy') body = `<h2>Crazy camels</h2>${crazyHtml()}`;
  if (modal === 'leg' && g?.lastLeg) body = legSummaryHtml(g.lastLeg);
  if (modal === 'results' && g?.results) body = resultsHtml(g);
  if (modal === 'password')
    body = `<h2>🔒 Room ${esc(ui.pwRoom)} needs a password</h2>
      <form data-form="password" class="pw-form">
        <input id="join-pw" type="password" maxlength="64" autocomplete="current-password" placeholder="Room password" aria-label="Room password" required />
        ${ui.pwError ? `<p class="neg small">${esc(ui.pwError)}</p>` : '<p class="muted small">Ask the host for it.</p>'}
        <button class="btn primary">Join</button>
      </form>`;
  if (modal === 'setpw')
    body = `<h2>${state?.hasPassword ? 'Change' : 'Add'} the room password</h2>
      <form data-form="setpw" class="pw-form">
        <input id="set-pw" type="password" maxlength="64" autocomplete="new-password" placeholder="New password" aria-label="New room password" required />
        <p class="muted small">People already in the room stay in. Newcomers will need it.</p>
        <button class="btn primary">Save</button>
      </form>`;
  root.innerHTML = `
    <div class="modal-backdrop" data-act="close">
      <div class="modal" role="dialog" aria-modal="true">
        ${body}
        <div class="modal-actions">
          ${modal === 'results' && state.hostId === state.you ? '<button class="btn primary" data-act="again">Play again (back to lobby)</button>' : ''}
          ${modal === 'results' && state.hostId !== state.you ? '<span class="muted small">The host can start a new game.</span>' : ''}
          <button class="btn" data-act="close">Close</button>
        </div>
      </div>
    </div>`;
}

function legSummaryHtml(L) {
  return `
    <h2>Leg ${L.leg} results</h2>
    <p class="order-big">${L.order.map((c, i) => `<span class="ord c-${c}">${i + 1}</span>`).join('')}</p>
    <table class="summary">
      <tr><th>Player</th><th>Details</th><th>Change</th><th>Coins</th></tr>
      ${L.summary.map((s) => `
        <tr><td>${esc(s.name)}</td><td class="small">${s.lines.map(esc).join('<br>') || '—'}</td>
        <td class="${s.delta > 0 ? 'pos' : s.delta < 0 ? 'neg' : ''}">${s.delta > 0 ? '+' : ''}${s.delta}</td><td>${s.coins}</td></tr>`).join('')}
    </table>
    <p class="muted small">Leg tiles and dice go back. Spectator tiles stay where they are. A fresh leg begins!</p>`;
}

function resultsHtml(g) {
  const R = g.results;
  const champs = R.champions.map(nameOf).map(esc).join(' & ');
  return `
    <h2>🏆 ${champs} win${R.champions.length > 1 ? '' : 's'}!</h2>
    <p>Race order: ${R.order.map((c, i) => `<span class="ord c-${c}" title="${cap(c)}">${i + 1}</span>`).join('')}
      — <b>${cap(R.winner)}</b> won, <b>${cap(R.loser)}</b> came last.</p>
    <table class="summary">
      <tr><th>#</th><th>Player</th><th>Coins</th></tr>
      ${R.standings.map((s, i) => `<tr class="${R.champions.includes(s.player) ? 'win' : ''}"><td>${i + 1}</td><td>${esc(s.name)}</td><td>${s.coins}</td></tr>`).join('')}
    </table>
    ${R.bets.length ? `<h3>Overall bets revealed</h3>
      <table class="summary">
        ${R.bets.map((b) => `<tr><td>${esc(b.name)}</td><td>${b.kind === 'winner' ? '🏆 winner' : '🐢 loser'}</td><td><span class="chip c-${b.color}">&nbsp;</span> ${b.color}</td>
          <td class="${b.delta > 0 ? 'pos' : 'neg'}">${b.delta > 0 ? '+' : ''}${b.delta}</td></tr>`).join('')}
      </table>` : ''}
    ${g.lastLeg ? `<details><summary>Final leg scoring</summary>${legSummaryHtml(g.lastLeg)}</details>` : ''}`;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
function nameInput() {
  const name = $('#name')?.value.trim();
  if (!name) {
    toast('Please enter your name first.');
    $('#name')?.focus();
    return null;
  }
  store.set('name', name);
  return name;
}

document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target.dataset.form;
  if (form === 'password') {
    const password = $('#join-pw').value;
    const code = ui.pwRoom;
    modal = null;
    renderModals();
    const res = await emit('join', { code, name: store.get('name') || 'Player', password });
    if (res?.ok) roomPw.set(code, password);
    return;
  }
  if (form === 'setpw') {
    const password = $('#set-pw').value;
    if (!password) return;
    const res = await emit('settings', { password });
    if (res?.ok) {
      roomPw.set(state.code, password);
      modal = null;
      renderModals();
      render();
      toast('Password saved.');
    }
    return;
  }
  const name = nameInput();
  if (!name) return;
  const code = urlRoom || $('#code')?.value.trim();
  if (!code) return toast('Enter a room code, or create a room.');
  const password = (urlRoom && linkPassword) || roomPw.get(code) || undefined;
  const res = await emit('join', { code, name, password });
  if (res?.ok && password) roomPw.set(code, password);
  if (res?.ok) linkPassword = null;
});

document.addEventListener('focusin', (e) => {
  if (e.target.matches?.('[data-select]')) e.target.select();
});

document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-act="place"]')) {
    e.preventDefault();
    e.target.click();
  }
  if (e.key === 'Escape') {
    if (modal) {
      modal = null;
      renderModals();
    } else if (ui.mode) {
      ui.mode = null;
      render();
    }
  }
});

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const act = el.dataset.act;
  if (act === 'close' && e.target !== el) return; // clicks inside the modal box
  switch (act) {
    case 'create': {
      e.preventDefault();
      const name = nameInput();
      if (!name) break;
      const password = $('#newpw')?.value || undefined;
      const res = await emit('create', { name, password });
      if (res?.ok && password) roomPw.set(res.code, password);
      break;
    }
    case 'copy': {
      const pw = state.hasPassword && roomPw.get(state.code);
      const link = `${location.origin}/?room=${state.code}${pw ? `#pw=${encodeURIComponent(pw)}` : ''}`;
      try {
        await navigator.clipboard.writeText(link);
        toast(pw ? 'Invite link copied (it includes the password).' : 'Invite link copied!');
      } catch {
        toast(link);
      }
      break;
    }
    case 'start':
      emit('start');
      break;
    case 'leave':
      await emit('leave');
      store.set('room', null);
      state = null;
      history.replaceState(null, '', '/');
      location.reload();
      break;
    case 'roll':
      ui.mode = null;
      emit('action', { type: 'roll' });
      break;
    case 'legBet':
      ui.mode = null;
      emit('action', { type: 'legBet', color: el.dataset.color });
      break;
    case 'tile':
      ui.mode = ui.mode === 'tile' ? null : 'tile';
      render();
      break;
    case 'side':
      ui.tileSide = el.dataset.side;
      render();
      break;
    case 'place': {
      const res = await emit('action', { type: 'tile', space: Number(el.dataset.space), side: ui.tileSide });
      if (res.ok) ui.mode = null;
      render();
      break;
    }
    case 'overallMode':
      ui.mode = ui.mode === 'overall' ? null : 'overall';
      render();
      break;
    case 'kind':
      ui.overallKind = el.dataset.kind;
      render();
      break;
    case 'overall': {
      const res = await emit('action', { type: 'overall', kind: ui.overallKind, color: el.dataset.color });
      if (res.ok) ui.mode = null;
      render();
      break;
    }
    case 'cancel':
      ui.mode = null;
      render();
      break;
    case 'skip':
      emit('skip');
      break;
    case 'setpw':
      modal = 'setpw';
      renderModals();
      $('#set-pw')?.focus();
      break;
    case 'clearpw':
      if (confirm('Remove the password? Anyone with the room code will be able to join.')) {
        const res = await emit('settings', { password: '' });
        if (res?.ok) roomPw.set(state.code, null);
      }
      break;
    case 'lock':
      emit('settings', { locked: !state.locked });
      break;
    case 'kick':
      if (confirm(`Remove ${el.dataset.name} from the room? They won't be able to rejoin this room.`))
        emit('kick', { memberId: el.dataset.id });
      break;
    case 'crazy':
      modal = 'crazy';
      renderModals();
      break;
    case 'help':
      modal = 'help';
      renderModals();
      break;
    case 'results':
      modal = 'results';
      renderModals();
      break;
    case 'close':
      modal = null;
      renderModals();
      break;
    case 'again':
      modal = null;
      emit('lobby');
      break;
  }
});

render();
