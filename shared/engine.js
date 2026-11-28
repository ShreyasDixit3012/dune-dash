// Dune Dash — rules engine.
// Pure, dependency-free ES module shared by the server (authoritative game
// state) and the browser (odds helper). Rules follow the standard
// camel-racing betting rules described in README.md.

export const RACING = ['blue', 'green', 'yellow', 'red', 'purple'];
export const CRAZY = ['black', 'white'];
export const TRACK = 16;
export const START_COINS = 3;
export const LEG_TILE_VALUES = [2, 2, 3, 5]; // bottom → top, the top one is taken first
export const OVERALL_PAYOUTS = [8, 5, 3, 2, 1]; // then 1 for every further correct card
export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;
const LOG_LIMIT = 150;

export const isRacing = (c) => RACING.includes(c);
export const isCrazy = (c) => CRAZY.includes(c);
const d3 = (rng) => 1 + Math.floor(rng() * 3);
const wrap = (space) => ((((space - 1) % TRACK) + TRACK) % TRACK) + 1;

export class RuleError extends Error {}
const fail = (msg) => {
  throw new RuleError(msg);
};

function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------------------
// Board helpers. A board is { stacks: { [space]: [camel, ...] }, tiles: { [space]: { owner, side } } }
// Stacks list camels bottom → top.
// ---------------------------------------------------------------------------

export function findCamel(board, camel) {
  for (const [space, stack] of Object.entries(board.stacks)) {
    const idx = stack.indexOf(camel);
    if (idx !== -1) return { space: Number(space), idx };
  }
  return null;
}

/** Racing camels in race order, leader first. */
export function ranking(board) {
  const list = [];
  for (const [space, stack] of Object.entries(board.stacks)) {
    stack.forEach((c, idx) => {
      if (isRacing(c)) list.push({ c, space: Number(space), idx });
    });
  }
  list.sort((a, b) => b.space - a.space || b.idx - a.idx);
  return list.map((x) => x.c);
}

/** Which crazy camel the grey die moves, applying the two special cases. */
export function chooseCrazy(board, rolledColor) {
  const info = CRAZY.map((c) => {
    const { space, idx } = findCamel(board, c);
    const above = board.stacks[space].slice(idx + 1);
    return { c, space, idx, carriesRacing: above.some(isRacing) };
  });
  const carrying = info.filter((i) => i.carriesRacing);
  // 1. If only one crazy camel is carrying racing camels, that one moves.
  if (carrying.length === 1) return carrying[0].c;
  // 2. If one crazy camel sits directly on the other, the top one moves.
  const [a, b] = info;
  if (a.space === b.space && Math.abs(a.idx - b.idx) === 1) return a.idx > b.idx ? a.c : b.c;
  return rolledColor;
}

/**
 * Move a camel and everything on its back. dir = +1 (racing) or -1 (crazy).
 * Returns details of the move. Mutates board. Does not pay tile owners.
 */
export function moveCamel(board, camel, steps, dir) {
  const pos = findCamel(board, camel);
  const from = pos.space;
  const stack = board.stacks[from];
  const unit = stack.splice(pos.idx);
  if (!stack.length) delete board.stacks[from];

  const crazy = dir < 0;
  const norm = (s) => (crazy ? wrap(s) : s);
  let to = norm(from + dir * steps);
  let tile = null;
  let under = false;
  const t = to <= TRACK ? board.tiles[to] : null;
  if (t) {
    tile = { space: to, owner: t.owner, side: t.side };
    if (t.side === 'cheer') {
      to = norm(to + dir);
    } else {
      to = norm(to - dir);
      under = true;
    }
  }
  const dest = board.stacks[to] || (board.stacks[to] = []);
  if (under) dest.unshift(...unit);
  else dest.push(...unit);
  return { camel, from, to, unit, tile, under };
}

export function finished(board) {
  return Object.entries(board.stacks).some(
    ([space, stack]) => Number(space) > TRACK && stack.some(isRacing)
  );
}

/** Roll one die out of the pyramid onto the board. Used by the game and the odds simulator. */
export function rollDie(board, diceLeft, rng) {
  const die = diceLeft.splice(Math.floor(rng() * diceLeft.length), 1)[0];
  const value = d3(rng);
  if (die === 'grey') {
    const color = rng() < 0.5 ? 'black' : 'white';
    const camel = chooseCrazy(board, color);
    return { die, value, color, ...moveCamel(board, camel, value, -1) };
  }
  return { die, value, color: die, ...moveCamel(board, die, value, +1) };
}

// ---------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------

export function newGame(players, rng = Math.random) {
  if (players.length < MIN_PLAYERS) fail(`Need at least ${MIN_PLAYERS} players.`);
  if (players.length > MAX_PLAYERS) fail(`At most ${MAX_PLAYERS} players.`);
  const g = {
    phase: 'playing',
    players: players.map((p) => ({
      id: p.id,
      name: p.name,
      coins: START_COINS,
      legBets: [],
      tickets: 0,
      finishCards: [...RACING],
      tile: null,
    })),
    board: { stacks: {}, tiles: {} },
    legStacks: Object.fromEntries(RACING.map((c) => [c, [...LEG_TILE_VALUES]])),
    diceLeft: [...RACING, 'grey'],
    rolled: [],
    leg: 1,
    turn: 0,
    winnerBets: [],
    loserBets: [],
    log: [],
    seq: 0,
    lastEvent: null,
    lastLeg: null,
    results: null,
  };
  // Setup: racing camels on spaces 1–3, crazy camels on 16–14 (die 1 → 16).
  for (const c of shuffle(RACING, rng)) {
    const s = d3(rng);
    (g.board.stacks[s] ||= []).push(c);
  }
  for (const c of shuffle(CRAZY, rng)) {
    const s = TRACK + 1 - d3(rng);
    (g.board.stacks[s] ||= []).push(c);
  }
  log(g, 'setup', 'The camels line up. Leg 1 begins!');
  return g;
}

function log(g, kind, text) {
  g.seq += 1;
  g.log.push({ seq: g.seq, kind, text });
  if (g.log.length > LOG_LIMIT) g.log.splice(0, g.log.length - LOG_LIMIT);
}

const playerById = (g, id) => g.players.find((p) => p.id === id);
const pay = (p, n) => {
  p.coins += n;
};
const charge = (p, n) => {
  const paid = Math.min(p.coins, n);
  p.coins -= paid;
  return paid;
};

function requireTurn(g, playerId) {
  if (g.phase !== 'playing') fail('The game is over.');
  const p = g.players[g.turn];
  if (!p || p.id !== playerId) fail("It's not your turn.");
  return p;
}

function nextTurn(g) {
  g.turn = (g.turn + 1) % g.players.length;
}

export function currentPlayer(g) {
  return g.players[g.turn];
}

/** Spaces where this player may put (or move) their spectator tile. */
export function validTileSpaces(g, playerId) {
  const out = [];
  for (let s = 2; s <= TRACK; s++) {
    if (g.board.stacks[s]?.length) continue;
    const blocked = [s - 1, s, s + 1].some((x) => {
      const t = g.board.tiles[x];
      return t && t.owner !== playerId;
    });
    if (!blocked) out.push(s);
  }
  return out;
}

/** Apply a player action. Throws RuleError when the move is illegal. */
export function act(g, playerId, action, rng = Math.random) {
  const p = requireTurn(g, playerId);
  g.lastEvent = null;
  switch (action?.type) {
    case 'legBet': {
      const stack = g.legStacks[action.color];
      if (!stack) fail('Unknown camel.');
      if (!stack.length) fail(`No ${action.color} leg tiles left this leg.`);
      const value = stack.pop();
      p.legBets.push({ color: action.color, value });
      log(g, 'bet', `${p.name} took the ${action.color} ${value} leg tile.`);
      g.lastEvent = { type: 'legBet', player: p.id, color: action.color, value };
      break;
    }
    case 'tile': {
      const space = Number(action.space);
      const side = action.side;
      if (side !== 'cheer' && side !== 'boo') fail('Pick cheering (+1) or booing (−1).');
      if (!validTileSpaces(g, p.id).includes(space)) fail("You can't place your tile there.");
      if (p.tile && p.tile.space === space && p.tile.side === side) fail('Your tile is already there.');
      if (p.tile) delete g.board.tiles[p.tile.space];
      p.tile = { space, side };
      g.board.tiles[space] = { owner: p.id, side };
      log(g, 'tile', `${p.name} placed a ${side === 'cheer' ? 'cheering +1' : 'booing −1'} tile on space ${space}.`);
      g.lastEvent = { type: 'tile', player: p.id, space, side };
      break;
    }
    case 'overall': {
      const { kind, color } = action;
      if (kind !== 'winner' && kind !== 'loser') fail('Bet on the race winner or loser.');
      const i = p.finishCards.indexOf(color);
      if (i === -1) fail('You already used that camel card.');
      p.finishCards.splice(i, 1);
      (kind === 'winner' ? g.winnerBets : g.loserBets).push({ player: p.id, color });
      log(g, 'overall', `${p.name} placed a secret bet on the overall ${kind}.`);
      g.lastEvent = { type: 'overall', player: p.id, kind };
      break;
    }
    case 'roll': {
      p.tickets += 1;
      const r = rollDie(g.board, g.diceLeft, rng);
      g.rolled.push({ die: r.die, value: r.value, color: r.color, camel: r.camel });
      const who = r.die === 'grey' ? `the ${r.camel} crazy camel` : `${r.camel}`;
      const carried = r.unit.length > 1 ? ` carrying ${r.unit.slice(1).join(', ')}` : '';
      log(g, 'roll', `${p.name} rolled ${r.die === 'grey' ? `grey (${r.color})` : r.die} ${r.value}: ${who} moves ${r.die === 'grey' ? 'back' : ''} ${r.value}${carried}.`.replace(/\s+/g, ' '));
      if (r.tile) {
        const owner = playerById(g, r.tile.owner);
        pay(owner, 1);
        log(g, 'tile', `${r.camel} hit ${owner.name}'s ${r.tile.side === 'cheer' ? '+1' : '−1'} tile on space ${r.tile.space} — ${owner.name} earns 1 coin.`);
      }
      g.lastEvent = { type: 'roll', player: p.id, ...r };
      if (finished(g.board)) {
        endLeg(g);
        endGame(g);
        return g;
      }
      if (g.diceLeft.length === 1) endLeg(g);
      break;
    }
    default:
      fail('Unknown action.');
  }
  nextTurn(g);
  return g;
}

/** Skip the current player's turn (used when they have disconnected). */
export function skipTurn(g) {
  if (g.phase !== 'playing') return g;
  log(g, 'skip', `${currentPlayer(g).name}'s turn was skipped.`);
  nextTurn(g);
  return g;
}

function endLeg(g) {
  const order = ranking(g.board);
  const [first, second] = order;
  const summary = g.players.map((p) => {
    const lines = [];
    let delta = 0;
    for (const b of p.legBets) {
      if (b.color === first) {
        pay(p, b.value);
        delta += b.value;
        lines.push(`${b.color} tile: +${b.value}`);
      } else if (b.color === second) {
        pay(p, 1);
        delta += 1;
        lines.push(`${b.color} tile: +1`);
      } else {
        const paid = charge(p, 1);
        delta -= paid;
        lines.push(`${b.color} tile: −1`);
      }
    }
    if (p.tickets) {
      pay(p, p.tickets);
      delta += p.tickets;
      lines.push(`${p.tickets} pyramid ticket${p.tickets > 1 ? 's' : ''}: +${p.tickets}`);
    }
    return { player: p.id, name: p.name, delta, lines, coins: p.coins };
  });
  g.lastLeg = { leg: g.leg, order, summary };
  log(g, 'leg', `Leg ${g.leg} over: ${first} leads, ${second} is second.`);

  // Reset for the next leg.
  for (const p of g.players) {
    p.legBets = [];
    p.tickets = 0;
    p.tile = null;
  }
  g.board.tiles = {};
  g.legStacks = Object.fromEntries(RACING.map((c) => [c, [...LEG_TILE_VALUES]]));
  g.diceLeft = [...RACING, 'grey'];
  g.rolled = [];
  g.leg += 1;
}

function scoreOverall(g, bets, target, kind) {
  let k = 0;
  return bets.map((b) => {
    const p = playerById(g, b.player);
    if (b.color === target) {
      const amt = OVERALL_PAYOUTS[k++] ?? 1;
      pay(p, amt);
      return { ...b, name: p.name, kind, delta: amt };
    }
    return { ...b, name: p.name, kind, delta: -charge(p, 1) };
  });
}

function endGame(g) {
  const order = ranking(g.board);
  const winner = order[0];
  const loser = order[order.length - 1];
  const bets = [
    ...scoreOverall(g, g.winnerBets, winner, 'winner'),
    ...scoreOverall(g, g.loserBets, loser, 'loser'),
  ];
  const standings = [...g.players]
    .sort((a, b) => b.coins - a.coins)
    .map((p) => ({ player: p.id, name: p.name, coins: p.coins }));
  const top = standings[0].coins;
  g.results = {
    order,
    winner,
    loser,
    bets,
    standings,
    champions: standings.filter((s) => s.coins === top).map((s) => s.player),
  };
  g.phase = 'finished';
  log(g, 'end', `${winner} crosses the finish line! ${standings.filter((s) => s.coins === top).map((s) => s.name).join(' & ')} win${g.results.champions.length > 1 ? '' : 's'} with ${top} coins.`);
}

/**
 * The state as one player may see it: other players' overall bets and
 * remaining finish cards stay hidden until the game ends.
 */
export function viewFor(g, viewerId) {
  const v = JSON.parse(JSON.stringify(g));
  if (v.phase !== 'finished') {
    const hide = (b) => (b.player === viewerId ? b : { player: b.player, color: null });
    v.winnerBets = v.winnerBets.map(hide);
    v.loserBets = v.loserBets.map(hide);
    for (const p of v.players) {
      if (p.id !== viewerId) p.finishCards = p.finishCards.length;
    }
  }
  return v;
}

/**
 * Monte Carlo estimate of who wins / comes second this leg, given a
 * (public) game view. Returns { [color]: { first, second } } as fractions.
 */
export function legOdds(g, samples = 3000, rng = Math.random) {
  const tally = Object.fromEntries(RACING.map((c) => [c, { first: 0, second: 0 }]));
  for (let i = 0; i < samples; i++) {
    const stacks = {};
    for (const [k, st] of Object.entries(g.board.stacks)) stacks[k] = [...st];
    const board = { stacks, tiles: g.board.tiles };
    const dice = [...g.diceLeft];
    while (dice.length > 1 && !finished(board)) rollDie(board, dice, rng);
    const [a, b] = ranking(board);
    tally[a].first++;
    tally[b].second++;
  }
  for (const c of RACING) {
    tally[c].first /= samples;
    tally[c].second /= samples;
  }
  return tally;
}

/** Expected coins from taking the top leg tile of each colour now. */
export function legTileEV(g, odds) {
  const out = {};
  for (const c of RACING) {
    const top = g.legStacks[c].at(-1);
    if (top == null) continue;
    const o = odds[c];
    out[c] = top * o.first + 1 * o.second - (1 - o.first - o.second);
  }
  return out;
}
