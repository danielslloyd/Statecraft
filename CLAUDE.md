# CLAUDE.md - AI Assistant Guide for Statecraft

## Project Overview

**Statecraft** hosts two board-game modes — **Subterfuge** (simultaneous
orders, supports, convoys) and **Conquest** (dice combat, continents, cards) —
that both run on arbitrary polygon maps with an explicit
connection graph. Vanilla JavaScript + SVG, no build tools, no dependencies.
Open `index.html` in a browser to play.

The previous (canvas-based, Subterfuge-only) implementation lives untouched in
`legacy/`, including its web/SMS servers. Don't extend it; it exists for
reference only.

## Architecture

Two ironclad design rules:

1. **The graph is the source of truth.** All legality (moves, attacks,
   supports, convoys, fortify paths) is decided by the map's `edges` list.
   Polygons are presentation only; nothing is ever inferred from geometry.
2. **Engines are UI-free and browser-free.** `js/subterfuge.js` and
   `js/conquest.js` (plus `js/mapcore.js`) run headless under Node — that's how
   the tests work. Keep DOM code in `js/board.js`, `js/*-ui.js`, `js/main.js`.

### Files

| File | Role |
|------|------|
| `js/mapcore.js` | `MapCore.validateMap` (enforces MAP_REQUIREMENTS.md), adjacency building, BFS, point-in-polygon |
| `js/board.js` | `Board`: SVG renderer. Static layers (polygons, dashed route lines, labels, graph overlay) built once; dynamic scene (`fills/highlights/markers/units/badges/arrows`) re-rendered declaratively via `board.render(scene)` |
| `js/subterfuge.js` | `SubterfugeGame` (state machine: orders → retreats → builds → over; solo win, year-limit or declared draw), iterative adjudicator, `SubterfugeBot` (scored greedy orders + supports + convoys, tuned via `BOT_TUNING`; bot memory lives in `game.botState` so saves restore it) |
| `js/conquest.js` | `ConquestGame` (reinforce → attack → fortify), dice, cards, continents, `ConquestBot` |
| `js/subterfuge-ui.js`, `js/conquest-ui.js` | Mode controllers: click state machines + side-panel rendering |
| `js/main.js` | Menu, screen switching, `app` shell object passed to mode UIs, localStorage autosave/resume (one slot per mode) and display prefs |
| `maps/*.js` | **Generated** map data — never edit by hand |
| `tools/gen-maps.js` | Map generator: seeds + adjacency → Voronoi polygons → `maps/*.js`. The Conquest world map uses a coastline solver (seed/radius relaxation) so land borders match the graph exactly; sea crossings are listed in `WORLD_SEA_ROUTES` |
| `tests/smoke.js` | Headless tests: map validation, adjudication cases, full bot-vs-bot games with invariant checks |
| `MAP_REQUIREMENTS.md` | Map format spec (the MUSTs are what `validateMap` enforces) |

### Map format (summary — full spec in MAP_REQUIREMENTS.md)

```js
{ id, name, modes: ['subterfuge'|'conquest'], width, height,
  territories: { tid: { name, terrain: 'land'|'coast'|'sea', center, polygon } },
  edges: [[a, b], ...],              // undirected, deduped, connected
  subterfuge: { powers, supplyCenters, homeCenters, startingUnits,
               victorySupplyCenters, startYear },
  conquest: { continents: { cid: { name, bonus, color, territories } } } }
```

Maps register themselves in `window.STATECRAFT_MAPS` (and `module.exports`
for Node). To change a shipped map, edit the data tables in
`tools/gen-maps.js` and rerun it — `maps/*.js` files carry a generated-file
header for a reason.

## Development workflow

```bash
node tools/gen-maps.js   # regenerate maps after editing generator data
node tests/smoke.js      # MUST pass before committing engine/map changes
```

Then open `index.html` (hard refresh) and check the browser console — maps
are re-validated at startup and failures are logged there.

There is no test framework; `tests/smoke.js` is plain Node with a local
`assert`. The Subterfuge bot test asserts that bot games reach a solo win; if you
retune `BOT_TUNING`, check win rates over many seeds, not just the test's six.
Extend it when you touch adjudication or engine rules — the
existing style is: set up a `SubterfugeGame` with a seeded RNG, issue orders,
resolve, assert territories.

### Saved games

Engines expose `serialize()` (plain JSON, no map/adjacency/rng) and
`static restore(map, data, options)`. Mode UIs implement `snapshot()`,
`summary()` and `isOver()` and call `app.autosave()` at the end of
`renderAll()`. Bump `SAVE_VERSION` in `js/main.js` if engine state changes
shape; older saves are then ignored.

## Rules fidelity notes

Subterfuge adjudicator (`_adjudicateOnce`) implements: strength comparison
with supports, support cutting (not from the attacked province, never by own
power), no self-dislodgement, supports-from-defender's-power don't count
toward dislodging it, head-to-head battles, movement cycles (rotations
succeed), convoy path BFS + disruption re-runs, retreat exclusions (attacker
origin + standoff provinces), builds only in owned vacant home centers.

Deliberate simplifications — keep them unless asked: no split coasts;
fleet movement allowed between any two adjacent non-inland territories;
convoy paradoxes resolve by disrupting the convoy; no forced mid-battle card
trades in Conquest; no 2-player Conquest neutral armies.

## Conventions

- ES6+, no semicolons, single quotes, 4-space indent
- `SCREAMING_SNAKE_CASE` constants, `camelCase` functions, `PascalCase` classes
- Engines throw `Error` on illegal API calls (UI is expected to pre-filter
  with `canAttack`/`legalOrders`/etc.)
- UI color scheme: background `#1a1a2e`, panels `#16213e`, accent `#e94560`,
  borders `#0f3460`
- No frameworks, no npm dependencies, no build step — keep it vanilla

## What NOT to do

- Don't edit `maps/*.js` by hand (regenerate via `tools/gen-maps.js`)
- Don't let engines touch the DOM or `window`
- Don't infer adjacency from polygon geometry
- Don't add build tooling or frameworks unless explicitly requested
- Don't resurrect `legacy/` code paths
- Don't use trademarked game names anywhere (UI, code, docs, file names);
  the modes are Subterfuge and Conquest
