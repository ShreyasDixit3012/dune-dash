# 🐪 Dune Dash

A real-time multiplayer camel-racing **betting** game for the browser. 2–8 players
(best with 3–8) join with a 4-letter room code. Nobody signs up, and nothing to install
for players.

Five racing camels run clockwise round a 16-space desert track, two crazy camels run the
wrong way, and the camels pile on top of each other. You don't own a camel. You bet on
the chaos, and whoever has the most coins when the first camel crosses the line wins.

## Quick start

Requires [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
npm start
```

Open <http://localhost:3000>, enter a name and click **Create a room**. Share the invite
link (or the code) with friends. Anyone on the same network can join via your machine's
IP address, e.g. `http://192.168.1.20:3000`. To play over the internet, deploy it (see
below).

| Command        | What it does                          |
| -------------- | ------------------------------------- |
| `npm start`    | Run the server (port `PORT`, default 3000) |
| `npm run dev`  | Run with auto-restart on file changes |
| `npm test`     | Run the rules-engine tests and an end-to-end multiplayer test |

## Rules

Everyone starts with **3 coins**. Camels start on spaces 1–3 (rolled at random). The two
crazy camels start on spaces 14–16. On your turn, do **one** action:

1. **Roll a die.** Take a pyramid ticket (worth +1 coin at the end of the leg). A random
   die comes out of the pyramid, and that camel moves 1–3 spaces.
2. **Take a leg bet.** Take the top tile of one colour (each colour has tiles worth 5, 3,
   2, 2). At the end of the leg, a tile pays its value if that camel is 1st, +1 if 2nd,
   and −1 otherwise.
3. **Place (or move/flip) your spectator tile.** Put it on an empty space that isn't
   space 1 and isn't next to another player's tile.
   - **+1 (cheer):** a camel landing here moves 1 more space and goes on **top**.
   - **−1 (boo):** it moves 1 space back and goes **underneath**.
   - The tile owner earns 1 coin every time a camel lands on it.
   - Your tile **stays on the board from leg to leg** until you move or flip it.
4. **Bet on the overall winner or loser.** Play one of your five camel cards face down.
   Correct bets pay **8, 5, 3, 2, 1, 1…** in the order they were placed. Wrong bets cost
   1. Each card can be used only once.

**Moving and stacking.** A moving camel carries every camel on its back. It lands on top
of any camels already on the destination space. In a stack, the camel on top is ahead.

**Crazy camels (black and white).** They add chaos, and they never count as winners or
losers.
- They run **backwards** (anticlockwise).
- The pyramid's sixth die is the **grey die**. It shows a number (1–3) printed in black or
  white, and the crazy camel of that colour moves back that many spaces.
- Like any camel, a crazy camel **carries everything on its back**. If it moves while
  racing camels sit on top of it, it drags them backwards. A racing camel that lands on a
  crazy camel simply stacks on top.
- Two exceptions decide which crazy camel moves, whatever colour was rolled:
  1. If only **one** crazy camel has racing camels on its back, that one moves.
  2. Otherwise, if one crazy camel sits **directly on top of** the other, the top one
     moves.

**Legs.** A leg ends when 5 of the 6 dice have been rolled. Leg bets and pyramid tickets
are paid, then leg tiles and dice reset. Spectator tiles stay. The race ends the moment a racing camel crosses the
finish line after space 16. The final leg is scored, then the overall winner and loser
bets. Most coins wins, and tied players share the win. Nobody's coins drop below 0.

### Rule interpretations

These cases are rare and the sources disagree or say nothing, so the game handles them
like this:

- Spectator tiles act in the direction of travel. For a crazy camel, +1 means one more
  space backwards, and −1 means one space forwards and underneath.
- A crazy camel passing space 1 wraps round to space 16.
- 2-player games are allowed, for testing and casual play.
- **House rule:** spectator tiles stay on the board between legs. In the standard rules
  they are returned at the end of each leg.

## Features

- Room codes and invite links, with a lobby where the host starts the game.
- **Reconnects.** Refresh or lose Wi-Fi and you drop back into your seat. A per-browser
  token is stored in `localStorage`. The host can skip a disconnected player's turn.
- **Kick.** The host can remove a player from the lobby or a running game with the ✕
  next to their name. Their spectator tile and bets are removed, and they can't rejoin
  that room.
- Spectators: people who join after the start can watch.
- Secret overall bets are hidden *on the server*, so other players' browsers never
  receive them.
- A screen-sized layout: players and the action log on the left, the board in the centre
  and your actions on the right, with no page scrolling on a laptop. Smaller screens
  stack the columns.
- A leg summary pop-up, a final results screen and an in-game crazy-camel explainer.

## Project layout

```
server/index.js    Express + Socket.IO server (static files, socket events)
server/rooms.js    Rooms, lobby, reconnect tokens, per-player views
shared/engine.js   Pure rules engine, shared by the server and the browser
public/            Browser client (vanilla JS, no build step)
test/              Engine tests + end-to-end server test (node:test)
```

The server is authoritative. Clients send intents (`roll`, `legBet`, `tile`, `overall`),
and the engine validates them. Each player then gets their own filtered view of the
state.

## Deploying

Any host that runs a long-lived Node process with WebSockets will work.

**Render (one click):** the repo includes a `render.yaml` Blueprint. In Render, choose
**New → Blueprint**, pick this repository, and click **Apply**. Render installs the
dependencies, runs `npm start` and gives you a public `onrender.com` link to share.

Elsewhere (Railway, Fly.io, a VPS), set the start command to `npm start`. The platform
supplies `PORT` automatically.

Game state lives in memory, so a restart or redeploy ends any running games. On Render's
free plan, the server also sleeps after about 15 minutes with no visitors. The next
visit wakes it up, which takes up to a minute.

## License

MIT
