#!/usr/bin/env node
// Headless smoke tests: validate the shipped maps, then play full bot-vs-bot
// games of both modes checking state invariants every step.
// Run with: node tests/smoke.js

global.MapCore = require('../js/mapcore.js')
const { SubterfugeGame, SubterfugeBot } = require('../js/subterfuge.js')
const { ConquestGame, ConquestBot } = require('../js/conquest.js')

const europeMap = require('../maps/classic-europe.js')
const worldMap = require('../maps/classic-world.js')

let failures = 0
function assert(cond, msg) {
    if (!cond) {
        failures++
        console.error('  FAIL:', msg)
    }
}

function seededRng(seed) {
    let s = seed >>> 0
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0
        return s / 4294967296
    }
}

// ---- map validation ----

console.log('== map validation ==')
for (const map of [europeMap, worldMap]) {
    const res = MapCore.validateMap(map)
    assert(res.ok, `${map.id}: ${res.errors.join('; ')}`)
    for (const w of res.warnings) console.log(`  warn (${map.id}): ${w}`)
    console.log(`  ${map.id}: ${Object.keys(map.territories).length} territories, ${map.edges.length} edges, ok=${res.ok}`)
}

// deliberately broken maps must fail validation
const broken = JSON.parse(JSON.stringify(worldMap))
delete broken.territories.japan
assert(!MapCore.validateMap(broken).ok, 'map with dangling edges should fail validation')

const disconnected = JSON.parse(JSON.stringify(worldMap))
disconnected.edges = disconnected.edges.filter(([a, b]) => a !== 'japan' && b !== 'japan')
assert(!MapCore.validateMap(disconnected).ok, 'disconnected graph should fail validation')

// ---- subterfuge unit tests ----

console.log('== subterfuge adjudication ==')
{
    const g = new SubterfugeGame(europeMap, { rng: seededRng(1) })
    // basic bounce: A par -> bur, A mun -> bur
    const par = g.unitAt('par'), mun = g.unitAt('mun')
    g.setOrder(par.id, { type: 'move', to: 'bur' })
    g.setOrder(mun.id, { type: 'move', to: 'bur' })
    g.resolve()
    assert(par.territory === 'par' && mun.territory === 'mun', 'equal-strength moves should bounce')
}
{
    const g = new SubterfugeGame(europeMap, { rng: seededRng(1) })
    // supported attack dislodges: A par -> bur supported by A mar; A mun -> bur
    const par = g.unitAt('par'), mar = g.unitAt('mar'), mun = g.unitAt('mun')
    g.setOrder(par.id, { type: 'move', to: 'bur' })
    g.setOrder(mar.id, { type: 'support', from: 'par', to: 'bur' })
    g.setOrder(mun.id, { type: 'move', to: 'bur' })
    g.resolve()
    assert(par.territory === 'bur', 'supported move should win 2v1')
    assert(mun.territory === 'mun', 'unsupported competitor should bounce')
}
{
    const g = new SubterfugeGame(europeMap, { rng: seededRng(1) })
    // supported move into empty territory beats an unsupported competitor:
    // A mun -> tyr supported by A vie (cross-power support), vs A ven -> tyr
    const ven = g.unitAt('ven'), vie = g.unitAt('vie'), mun = g.unitAt('mun')
    g.setOrder(mun.id, { type: 'move', to: 'tyr' })
    g.setOrder(vie.id, { type: 'support', from: 'mun', to: 'tyr' })
    g.setOrder(ven.id, { type: 'move', to: 'tyr' })
    g.resolve()
    assert(mun.territory === 'tyr', 'supported move into empty territory beats competitor')
    assert(ven.territory === 'ven', 'weaker competitor bounces')
}
{
    const g = new SubterfugeGame(europeMap, { rng: seededRng(1) })
    // head-to-head: equal strength, both stay
    const vie = g.unitAt('vie'), ven = g.unitAt('ven')
    g.setOrder(vie.id, { type: 'move', to: 'tyr' })
    g.resolve() // spring: vie -> tyr
    assert(g.unitAt('tyr') && g.unitAt('tyr').power === 'AUSTRIA', 'setup move failed')
    const tyr = g.unitAt('tyr')
    g.setOrder(tyr.id, { type: 'move', to: 'ven' })
    g.setOrder(ven.id, { type: 'move', to: 'tyr' })
    g.resolve()
    assert(tyr.territory === 'tyr' && ven.territory === 'ven', 'head-to-head tie should hold both')
}
{
    // dislodgement produces a retreat phase
    const g = new SubterfugeGame(europeMap, { rng: seededRng(1) })
    const vie = g.unitAt('vie'), ven = g.unitAt('ven')
    g.setOrder(vie.id, { type: 'move', to: 'tyr' })
    g.resolve() // spring: Austria occupies Tyrolia
    const tyr = g.unitAt('tyr')
    // fall: Germany mun -> tyr supported by Italy ven (2v1 dislodges)
    const mun = g.unitAt('mun')
    g.setOrder(mun.id, { type: 'move', to: 'tyr' })
    g.setOrder(ven.id, { type: 'support', from: 'mun', to: 'tyr' })
    g.resolve()
    assert(mun.territory === 'tyr', 'supported attack should dislodge holder')
    assert(g.phase === 'retreats', 'dislodgement should trigger retreat phase')
    assert(g.dislodged.length === 1 && g.dislodged[0].unit === tyr, 'tyr unit should be dislodged')
    assert(!g.dislodged[0].options.includes('mun'), 'cannot retreat to attacker origin')
    g.setRetreat(tyr.id, g.dislodged[0].options[0] || null)
    g.resolveRetreats()
    assert(g.phase === 'orders' || g.phase === 'builds', 'game continues after retreats')
}
{
    // convoy: England London army convoyed across the Channel
    const g = new SubterfugeGame(europeMap, { rng: seededRng(1) })
    const lvp = g.unitAt('lvp'), lon = g.unitAt('lon')
    g.setOrder(lvp.id, { type: 'move', to: 'wal' })
    g.resolve()
    const wal = g.unitAt('wal')
    const fLon = g.unitAt('lon')
    g.setOrder(fLon.id, { type: 'move', to: 'eng' })
    g.resolve() // builds may trigger? no, fall->builds only if deltas; SC unchanged so next spring
    const fEng = g.unitAt('eng')
    assert(fEng && fEng.type === 'fleet', 'fleet should reach English Channel')
    assert(g.convoyTargets(wal).includes('bre'), 'convoy target via occupied sea should be listed')
    g.setOrder(wal.id, { type: 'move', to: 'bre' })
    g.setOrder(fEng.id, { type: 'convoy', from: 'wal', to: 'bre' })
    const bre = g.unitAt('bre') // French fleet starts in bre — it will defend
    g.resolve()
    // French fleet holds with strength 1, attack strength 1 → bounce, but convoy itself is valid
    assert(wal.territory === 'wal', 'convoyed attack vs holder should bounce at 1v1')
}

// ---- subterfuge full game ----

console.log('== subterfuge bot games ==')
{
    const playSub = (seed, options = {}) => {
        const g = new SubterfugeGame(europeMap, { rng: seededRng(seed), ...options })
        const bots = g.powers.map(p => new SubterfugeBot(g, p))
        let steps = 0
        while (g.phase !== 'over' && g.year < 1951 && steps++ < 1000) {
            if (g.phase === 'orders') {
                bots.forEach(b => b.submitOrders())
                g.resolve()
            } else if (g.phase === 'retreats') {
                bots.forEach(b => b.submitRetreats())
                g.resolveRetreats()
            } else if (g.phase === 'builds') {
                bots.forEach(b => b.submitAdjustments())
                g.resolveBuilds()
            }

            // invariants (during retreats a dislodged unit legitimately shares
            // its territory with the attacker until it retreats)
            if (g.phase !== 'retreats') {
                const seen = new Set()
                for (const u of g.units) {
                    assert(!seen.has(u.territory), `two units in ${u.territory} (${g.turnLabel()})`)
                    seen.add(u.territory)
                    assert(g.canOccupy(u.type, u.territory), `${u.type} illegally in ${u.territory}`)
                }
            }
            const totalSCs = Object.values(g.scOwner).filter(Boolean).length
            assert(totalSCs <= Object.keys(g.scOwner).length, 'SC bookkeeping broken')
        }
        return g
    }

    // bots should play to a solo win, not a permanent stalemate
    const seeds = [1, 2, 3, 4, 5, 6]
    const games = seeds.map(seed => playSub(seed))
    const wins = games.filter(g => g.winner)
    for (const g of wins) {
        assert(g.supplyCount(g.winner) >= europeMap.subterfuge.victorySupplyCenters, 'winner lacks a majority')
        assert(g.phase === 'over', 'won game should be over')
    }
    assert(wins.length >= seeds.length - 1, `expected bot games to end in a win, got ${wins.length}/${seeds.length}`)
    const summary = games.map(g => g.winner ? `${g.winner} ${g.year}` : `none by ${g.year}`).join(', ')
    console.log(`  ${wins.length}/${seeds.length} games won: ${summary}`)

    // year limit: the game stops after the last fall and is drawn
    const limited = playSub(1, { yearLimit: 3 })
    assert(limited.phase === 'over' && !limited.winner, 'year-limited game should end without a winner')
    assert(limited.year === 1903 && limited.season === 'fall', `limited game ended at ${limited.turnLabel()}`)
    assert(limited.draw && limited.draw.length > 1, 'draw should list the surviving powers')
    const counts = limited.draw.map(p => limited.supplyCount(p))
    assert(counts.every((c, i) => c > 0 && (i === 0 || counts[i - 1] >= c)), 'draw should list survivors, strongest first')
    let threw = false
    try { limited.declareDraw() } catch (e) { threw = true }
    assert(threw, 'declaring a draw on a finished game should throw')

    // a draw can be declared at any time
    const early = new SubterfugeGame(europeMap, { rng: seededRng(9) })
    early.declareDraw()
    assert(early.phase === 'over' && early.draw.length === early.powers.length, 'opening draw should include every power')
}

// ---- conquest full game ----

console.log('== conquest bot game ==')
{
    const players = [
        { name: 'Red', color: '#c0392b', isBot: true },
        { name: 'Blue', color: '#2980b9', isBot: true },
        { name: 'Green', color: '#27ae60', isBot: true },
        { name: 'Purple', color: '#8e44ad', isBot: true }
    ]
    const g = new ConquestGame(worldMap, players, { rng: seededRng(7) })

    // setup invariants
    let total = 0
    for (const tid of g.territoryIds) {
        assert(g.state[tid].armies >= 1, `territory ${tid} has no armies`)
        assert(g.state[tid].owner >= 0 && g.state[tid].owner < 4, `territory ${tid} unowned`)
        total += g.state[tid].armies
    }
    assert(total === 4 * 30, `initial armies should be 120, got ${total}`)

    const bots = players.map((_, i) => new ConquestBot(g, i))
    let turns = 0
    while (!g.winner && turns++ < 2000) {
        bots[g.currentPlayer().id].takeTurn()
        for (const tid of g.territoryIds) {
            assert(g.state[tid].armies >= 1, `${tid} left with ${g.state[tid].armies} armies`)
            assert(g.players[g.state[tid].owner].alive, `${tid} owned by dead player`)
        }
    }
    console.log(`  ${turns} turns; winner=${g.winner ? g.winner.name : 'none'}; round=${g.round}`)
    assert(g.winner || g.round > 3, 'conquest game should progress')
}

// ---- polygons agree with the graph (conquest world map) ----

console.log('== world map borders ==')
{
    const MapCore = require('../js/mapcore.js')
    const ids = Object.keys(worldMap.territories)
    const edgeKeys = new Set(worldMap.edges.map(e => e.slice().sort().join('|')))
    let borders = 0, routes = 0
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const a = worldMap.territories[ids[i]].polygon, b = worldMap.territories[ids[j]].polygon
        const shared = Math.min(MapCore.sharedBorderLength(a, b), MapCore.sharedBorderLength(b, a))
        const key = [ids[i], ids[j]].sort().join('|')
        if (edgeKeys.has(key)) {
            assert(shared >= 20 || shared < 0.5, `${key}: ambiguous ${shared.toFixed(1)}px border`)
            if (shared >= 20) borders++
            else routes++
        } else {
            assert(shared < 0.5, `${key} share a ${shared.toFixed(1)}px border but are not connected`)
        }
    }
    console.log(`  ${borders} land borders, ${routes} sea routes, no false borders`)
}

// ---- save / restore ----

console.log('== persistence ==')
{
    // Subterfuge: snapshot mid-retreat (live unit refs matter there), then
    // play the original and the restored copy forward with identical rngs.
    const stepSub = (g, bots) => {
        if (g.phase === 'orders') { bots.forEach(b => b.submitOrders()); g.resolve() }
        else if (g.phase === 'retreats') { bots.forEach(b => b.submitRetreats()); g.resolveRetreats() }
        else if (g.phase === 'builds') { bots.forEach(b => b.submitAdjustments()); g.resolveBuilds() }
    }
    const a = new SubterfugeGame(europeMap, { rng: seededRng(42) })
    const botsA = a.powers.map(p => new SubterfugeBot(a, p))
    let guard = 0
    while (a.phase !== 'retreats' && !a.winner && guard++ < 200) stepSub(a, botsA)
    assert(a.phase === 'retreats', 'expected to reach a retreat phase')
    const saved = JSON.stringify(a.serialize())
    const b = SubterfugeGame.restore(europeMap, JSON.parse(saved), { rng: seededRng(5) })
    a.rng = seededRng(5)
    const botsB = b.powers.map(p => new SubterfugeBot(b, p))
    for (let i = 0; i < 12; i++) { stepSub(a, botsA); stepSub(b, botsB) }
    assert(JSON.stringify(a.serialize()) === JSON.stringify(b.serialize()), 'restored subterfuge game diverged')

    // saves made before year limits existed still load and play on
    const old = a.serialize()
    delete old.lastYear
    delete old.draw
    delete old.botState
    const legacySave = SubterfugeGame.restore(europeMap, old)
    assert(legacySave.lastYear === null && legacySave.draw === null, 'old save should restore with no year limit')
    stepSub(legacySave, legacySave.powers.map(p => new SubterfugeBot(legacySave, p)))

    // Conquest: same idea, including a finished game's winner
    const players = ['Red', 'Blue', 'Green'].map(name => ({ name, color: '#888', isBot: true }))
    const c = new ConquestGame(worldMap, players, { rng: seededRng(3) })
    const botsC = players.map((_, i) => new ConquestBot(c, i))
    for (let i = 0; i < 15 && !c.winner; i++) botsC[c.currentPlayer().id].takeTurn()
    const d = ConquestGame.restore(worldMap, JSON.parse(JSON.stringify(c.serialize())), { rng: seededRng(8) })
    c.rng = seededRng(8)
    const botsD = players.map((_, i) => new ConquestBot(d, i))
    for (let i = 0; i < 400 && !c.winner; i++) {
        botsC[c.currentPlayer().id].takeTurn()
        botsD[d.currentPlayer().id].takeTurn()
    }
    assert(JSON.stringify(c.serialize()) === JSON.stringify(d.serialize()), 'restored conquest game diverged')
    if (c.winner) {
        const e = ConquestGame.restore(worldMap, c.serialize())
        assert(e.winner === e.players[c.winner.id], 'winner should be restored as a player')
    }
    console.log(`  subterfuge restored at ${a.turnLabel()}, conquest winner=${c.winner ? c.winner.name : 'none'}`)
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall smoke tests passed')
process.exit(failures ? 1 : 0)
