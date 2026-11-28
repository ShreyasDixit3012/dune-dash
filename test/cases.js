// Engine test cases. Runner-agnostic: test/engine.test.js runs them with node:test.
import * as E from '../shared/engine.js';

function eq(actual, expected, msg = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg} expected ${b}, got ${a}`);
}
function ok(v, msg = 'expected truthy') {
  if (!v) throw new Error(msg);
}
function throws(fn, msg = 'expected an error') {
  try {
    fn();
  } catch (e) {
    if (e instanceof E.RuleError) return;
    throw e;
  }
  throw new Error(msg);
}

/** rng that returns the given values in order (then 0). */
const seq = (...vals) => () => (vals.length ? vals.shift() : 0);
const players = (n = 3) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` }));
function game(stacks, n = 3) {
  const g = E.newGame(players(n));
  g.board.stacks = stacks;
  return g;
}
// rng value that makes rollDie pick die index i of n, and a die face v (1–3).
const pick = (i, n) => (i + 0.5) / n;
const face = (v) => (v - 1) / 3 + 0.01;

export const cases = {
  'setup places racing camels on 1–3 and crazy camels on 14–16'() {
    for (let k = 0; k < 50; k++) {
      const g = E.newGame(players(4));
      for (const c of E.RACING) {
        const { space } = E.findCamel(g.board, c);
        ok(space >= 1 && space <= 3, `${c} on ${space}`);
      }
      for (const c of E.CRAZY) {
        const { space } = E.findCamel(g.board, c);
        ok(space >= 14 && space <= 16, `${c} on ${space}`);
      }
      eq(g.players.map((p) => p.coins), [3, 3, 3, 3]);
      eq(g.legStacks.blue, [2, 2, 3, 5]);
    }
  },

  'player count limits'() {
    throws(() => E.newGame(players(1)));
    throws(() => E.newGame(players(9)));
  },

  'a moving camel carries the camels on its back and lands on top'() {
    const b = { stacks: { 1: ['blue', 'green', 'red'], 3: ['yellow'] }, tiles: {} };
    E.moveCamel(b, 'green', 2, 1);
    eq(b.stacks, { 1: ['blue'], 3: ['yellow', 'green', 'red'] });
  },

  'ranking: furthest first, top of stack ahead'() {
    const b = { stacks: { 2: ['blue', 'green'], 5: ['red', 'black'], 4: ['yellow', 'purple'] }, tiles: {} };
    eq(E.ranking(b), ['red', 'purple', 'yellow', 'green', 'blue']);
  },

  'cheering tile pays owner and pushes camels forward on top'() {
    const b = { stacks: { 1: ['blue'], 5: ['red'] }, tiles: { 4: { owner: 'p1', side: 'cheer' } } };
    const r = E.moveCamel(b, 'blue', 3, 1);
    eq(b.stacks, { 5: ['red', 'blue'] });
    eq(r.tile.owner, 'p1');
  },

  'booing tile pushes camels back and underneath'() {
    const b = { stacks: { 1: ['blue'], 3: ['red'] }, tiles: { 4: { owner: 'p1', side: 'boo' } } };
    E.moveCamel(b, 'blue', 3, 1);
    eq(b.stacks, { 3: ['blue', 'red'] });
  },

  'crazy camels move backwards and wrap around'() {
    const b = { stacks: { 2: ['black', 'blue'] }, tiles: {} };
    E.moveCamel(b, 'black', 3, -1);
    eq(b.stacks, { 15: ['black', 'blue'] });
  },

  'tiles work in a crazy camel’s direction of travel'() {
    const cheer = { stacks: { 10: ['white'] }, tiles: { 8: { owner: 'p0', side: 'cheer' } } };
    E.moveCamel(cheer, 'white', 2, -1);
    eq(cheer.stacks, { 7: ['white'] });
    const boo = { stacks: { 10: ['white'], 9: ['red'] }, tiles: { 8: { owner: 'p0', side: 'boo' } } };
    E.moveCamel(boo, 'white', 2, -1);
    eq(boo.stacks, { 9: ['white', 'red'] });
  },

  'grey die: the only crazy camel carrying racers moves'() {
    const b = { stacks: { 14: ['black'], 12: ['white', 'red'] }, tiles: {} };
    eq(E.chooseCrazy(b, 'black'), 'white');
  },

  'grey die: a crazy camel on top of the other moves'() {
    const b = { stacks: { 14: ['black', 'white'] }, tiles: {} };
    eq(E.chooseCrazy(b, 'black'), 'white');
  },

  'grey die: otherwise the rolled colour moves'() {
    const b = { stacks: { 14: ['black'], 12: ['white'] }, tiles: {} };
    eq(E.chooseCrazy(b, 'black'), 'black');
    const both = { stacks: { 14: ['black', 'red'], 12: ['white', 'blue'] }, tiles: {} };
    eq(E.chooseCrazy(both, 'black'), 'black');
  },

  'only the current player may act'() {
    const g = E.newGame(players(3));
    throws(() => E.act(g, 'p1', { type: 'roll' }));
    E.act(g, 'p0', { type: 'legBet', color: 'blue' });
    eq(g.turn, 1);
  },

  'leg tiles come off 5, 3, 2, 2 and then run out'() {
    const g = E.newGame(players(4));
    const vals = [];
    for (let i = 0; i < 4; i++) {
      E.act(g, E.currentPlayer(g).id, { type: 'legBet', color: 'red' });
      vals.push(g.players[i].legBets[0].value);
    }
    eq(vals, [5, 3, 2, 2]);
    throws(() => E.act(g, E.currentPlayer(g).id, { type: 'legBet', color: 'red' }));
  },

  'spectator tile placement rules'() {
    const g = game({ 1: ['blue', 'green', 'yellow', 'red', 'purple'], 16: ['black', 'white'] });
    throws(() => E.act(g, 'p0', { type: 'tile', space: 1, side: 'cheer' }), 'space 1');
    throws(() => E.act(g, 'p0', { type: 'tile', space: 16, side: 'cheer' }), 'occupied');
    E.act(g, 'p0', { type: 'tile', space: 5, side: 'cheer' });
    throws(() => E.act(g, 'p1', { type: 'tile', space: 6, side: 'boo' }), 'adjacent');
    throws(() => E.act(g, 'p1', { type: 'tile', space: 5, side: 'boo' }), 'taken');
    E.act(g, 'p1', { type: 'tile', space: 7, side: 'boo' });
    // p2 passes; p0 may move their own tile next to its old spot.
    E.act(g, 'p2', { type: 'legBet', color: 'blue' });
    E.act(g, 'p0', { type: 'tile', space: 4, side: 'boo' });
    eq(g.board.tiles, { 4: { owner: 'p0', side: 'boo' }, 7: { owner: 'p1', side: 'boo' } });
  },

  'a full leg: five dice, payouts, reset'() {
    const g = game({ 1: ['blue', 'green', 'yellow', 'red', 'purple'], 16: ['black', 'white'] });
    E.act(g, 'p0', { type: 'legBet', color: 'purple' }); // 5
    E.act(g, 'p1', { type: 'legBet', color: 'red' }); // 5
    E.act(g, 'p2', { type: 'legBet', color: 'blue' }); // 5
    // Roll the five racing dice in order, each a 1: blue moves first carrying everyone.
    const rolls = [];
    for (let i = 0; i < 5; i++) rolls.push(pick(0, 6 - i), face(1));
    const rng = seq(...rolls);
    for (let i = 0; i < 5; i++) E.act(g, E.currentPlayer(g).id, { type: 'roll' }, rng);
    // diceLeft order: blue, green, yellow, red, purple, grey → index 0 each time.
    // Final: blue (+5 stack) at 2? Track it via the leg summary instead.
    const order = g.lastLeg.order;
    eq(g.leg, 2);
    eq(g.diceLeft.length, 6);
    eq(g.legStacks.purple, [2, 2, 3, 5]);
    const byId = Object.fromEntries(g.lastLeg.summary.map((s) => [s.player, s]));
    const expect = (color, tickets) =>
      (color === order[0] ? 5 : color === order[1] ? 1 : -1) + tickets;
    // p0 & p1 rolled twice / p2 once... turns: p0,p1,p2 bet; rolls by p0,p1,p2,p0,p1.
    eq(byId.p0.delta, expect('purple', 2));
    eq(byId.p1.delta, expect('red', 2));
    eq(byId.p2.delta, expect('blue', 1));
    ok(g.players.every((p) => p.legBets.length === 0 && p.tickets === 0));
  },

  'coins never go below zero'() {
    const g = game({ 1: ['blue', 'green', 'yellow', 'red', 'purple'], 16: ['black', 'white'] });
    g.players[0].coins = 0;
    g.players[0].legBets = [{ color: 'blue', value: 5 }, { color: 'green', value: 5 }];
    g.diceLeft = ['purple', 'grey'];
    // purple (on top) moves 1 and leads; both of p0's bets lose but p0 can't
    // pay with 0 coins, so only the pyramid ticket counts.
    E.act(g, 'p0', { type: 'roll' }, seq(pick(0, 2), face(1)));
    eq(g.players[0].coins, 1);
  },

  'crossing the finish ends the game and scores overall bets'() {
    const g = game({ 15: ['blue'], 10: ['green', 'yellow', 'red'], 3: ['purple'], 12: ['black', 'white'] });
    E.act(g, 'p0', { type: 'overall', kind: 'winner', color: 'blue' });
    E.act(g, 'p1', { type: 'overall', kind: 'winner', color: 'blue' });
    E.act(g, 'p2', { type: 'overall', kind: 'winner', color: 'red' });
    E.act(g, 'p0', { type: 'overall', kind: 'loser', color: 'purple' });
    throws(() => E.act(g, 'p1', { type: 'overall', kind: 'loser', color: 'blue' }), 'card reuse');
    E.act(g, 'p1', { type: 'overall', kind: 'loser', color: 'green' });
    // p2 rolls blue 3 → space 18, finish.
    E.act(g, 'p2', { type: 'roll' }, seq(pick(0, 6), face(3)));
    eq(g.phase, 'finished');
    eq(g.results.winner, 'blue');
    eq(g.results.loser, 'purple');
    const coins = Object.fromEntries(g.players.map((p) => [p.id, p.coins]));
    // p0: 3 + 8 (first correct winner) + 8 (first correct loser) = 19
    // p1: 3 + 5 (second correct winner) - 1 (wrong loser) = 7
    // p2: 3 + 1 (ticket) - 1 (wrong winner) = 3
    eq(coins, { p0: 19, p1: 7, p2: 3 });
    eq(g.results.champions, ['p0']);
    throws(() => E.act(g, 'p0', { type: 'roll' }));
  },

  'viewFor hides other players’ secret bets'() {
    const g = E.newGame(players(3));
    E.act(g, 'p0', { type: 'overall', kind: 'winner', color: 'blue' });
    const v1 = E.viewFor(g, 'p1');
    eq(v1.winnerBets, [{ player: 'p0', color: null }]);
    eq(v1.players[0].finishCards, 4);
    const v0 = E.viewFor(g, 'p0');
    eq(v0.winnerBets[0].color, 'blue');
  },

  'spectator tiles stay on the board into the next leg'() {
    const g = game({ 1: ['blue', 'green', 'yellow', 'red', 'purple'], 16: ['black', 'white'] });
    E.act(g, 'p0', { type: 'tile', space: 8, side: 'cheer' });
    g.diceLeft = ['blue', 'grey'];
    E.act(g, 'p1', { type: 'roll' }, seq(pick(0, 2), face(1)));
    eq(g.leg, 2);
    eq(g.board.tiles, { 8: { owner: 'p0', side: 'cheer' } });
    eq(g.players[0].tile, { space: 8, side: 'cheer' });
  },

  'removing a player fixes the turn order and clears their tile and bets'() {
    const g = game({ 1: ['blue', 'green', 'yellow', 'red', 'purple'], 16: ['black', 'white'] });
    E.act(g, 'p0', { type: 'tile', space: 8, side: 'cheer' });
    E.act(g, 'p1', { type: 'overall', kind: 'winner', color: 'red' });
    // p2's turn. Remove p1 (before p2): p2 keeps the turn.
    E.removePlayer(g, 'p1');
    eq(E.currentPlayer(g).id, 'p2');
    eq(g.winnerBets, []);
    // Remove p2 (the current player): turn wraps to p0.
    throws(() => E.removePlayer(g, 'p2'), 'would leave one player');
    eq(g.players.map((p) => p.id), ['p0', 'p2']);
    const h = game({ 1: ['blue', 'green', 'yellow', 'red', 'purple'], 16: ['black', 'white'] }, 4);
    E.act(h, 'p0', { type: 'tile', space: 8, side: 'cheer' });
    E.act(h, 'p1', { type: 'legBet', color: 'red' });
    E.act(h, 'p2', { type: 'legBet', color: 'red' });
    E.removePlayer(h, 'p3'); // current player, last seat
    eq(E.currentPlayer(h).id, 'p0');
    E.removePlayer(h, 'p0');
    eq(h.board.tiles, {});
    eq(E.currentPlayer(h).id, 'p1');
  },

  'random full games always finish with consistent state'() {
    for (let k = 0; k < 200; k++) {
      const g = E.newGame(players(2 + (k % 7)));
      let turns = 0;
      while (g.phase === 'playing' && turns++ < 2000) {
        const p = E.currentPlayer(g);
        const r = Math.random();
        try {
          if (r < 0.6) E.act(g, p.id, { type: 'roll' });
          else if (r < 0.75) E.act(g, p.id, { type: 'legBet', color: E.RACING[Math.floor(Math.random() * 5)] });
          else if (r < 0.9) {
            const spaces = E.validTileSpaces(g, p.id);
            E.act(g, p.id, { type: 'tile', space: spaces[0], side: Math.random() < 0.5 ? 'cheer' : 'boo' });
          } else E.act(g, p.id, { type: 'overall', kind: Math.random() < 0.5 ? 'winner' : 'loser', color: p.finishCards[0] });
        } catch (e) {
          if (!(e instanceof E.RuleError)) throw e;
          E.act(g, p.id, { type: 'roll' });
        }
        const all = Object.values(g.board.stacks).flat();
        eq(all.length, 7, 'camel count');
        ok(g.players.every((pl) => pl.coins >= 0), 'non-negative coins');
      }
      eq(g.phase, 'finished');
    }
  },
};
