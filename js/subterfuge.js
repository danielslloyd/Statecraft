// Subterfuge engine. Map-agnostic: runs on any map that passes
// MapCore.validateMap with a subterfuge layer.
//
// Rules implemented: move/hold/support/convoy, support cutting, convoy
// disruption, head-to-head battles, movement cycles (rotation), no
// self-dislodgement, retreats (with standoff-territory exclusion), and
// winter builds/disbands. Simplifications vs the full rulebook: no split
// coasts, fleets may move between any two adjacent non-inland territories,
// and convoy paradoxes resolve by disrupting the convoy.

class SubterfugeGame {
    constructor(map, options = {}) {
        const check = MapCore.validateMap(map)
        if (!check.ok) throw new Error('invalid map: ' + check.errors.join('; '))
        if (!map.modes.includes('subterfuge')) throw new Error('map does not support subterfuge')

        this.map = map
        this.adj = MapCore.buildAdjacency(map)
        this.powers = Object.keys(map.subterfuge.powers)
        this.rng = options.rng || Math.random

        this.year = map.subterfuge.startYear || 1901
        this.season = 'spring'
        this.phase = 'orders' // orders | retreats | builds | over
        this.units = []
        this.orders = {} // unitId -> order
        this.dislodged = [] // [{unit, from, options, choice}]
        this.adjustments = {} // power -> {delta, builds:[], disbands:[]}
        this.winner = null
        this.draw = null // powers sharing a draw, strongest first, once the game ends without a winner
        // options.yearLimit: play at most this many years, then end in a draw
        this.lastYear = options.yearLimit ? this.year + options.yearLimit - 1 : null
        this.botState = {} // power -> bot memory, kept in the game so saves restore it
        this.log = []
        this.lastResults = []

        let nextId = 1
        for (const power of this.powers) {
            for (const u of map.subterfuge.startingUnits[power] || []) {
                this.units.push({ id: 'u' + nextId++, power, type: u.type, territory: u.territory })
            }
        }
        this.nextUnitId = nextId

        this.scOwner = {}
        for (const sc of map.subterfuge.supplyCenters) this.scOwner[sc] = null
        for (const [power, homes] of Object.entries(map.subterfuge.homeCenters)) {
            for (const h of homes) this.scOwner[h] = power
        }
    }

    // ---- queries ----

    unitAt(tid) { return this.units.find(u => u.territory === tid) || null }
    unitsOf(power) { return this.units.filter(u => u.power === power) }
    supplyCount(power) { return Object.values(this.scOwner).filter(o => o === power).length }
    turnLabel() {
        const season = this.season === 'spring' ? 'Spring' : 'Fall'
        return this.phase === 'builds' ? `Winter ${this.year}` : `${season} ${this.year}`
    }

    canOccupy(type, tid) {
        const terrain = this.map.territories[tid].terrain
        if (type === 'army') return terrain === 'land' || terrain === 'coast'
        return terrain === 'sea' || terrain === 'coast'
    }

    canReach(unit, tid) {
        return this.adj[unit.territory].includes(tid) && this.canOccupy(unit.type, tid)
    }

    // Territories an army could reach by convoy: coastal destinations connected
    // through sea territories currently occupied by fleets (any power).
    convoyTargets(unit) {
        if (unit.type !== 'army' || this.map.territories[unit.territory].terrain !== 'coast') return []
        const targets = new Set()
        const seen = new Set()
        const queue = this.adj[unit.territory].filter(t =>
            this.map.territories[t].terrain === 'sea' && this.unitAt(t) && this.unitAt(t).type === 'fleet')
        queue.forEach(t => seen.add(t))
        while (queue.length) {
            const sea = queue.shift()
            for (const next of this.adj[sea]) {
                const terr = this.map.territories[next].terrain
                if (terr === 'coast' && next !== unit.territory) targets.add(next)
                if (terr === 'sea' && !seen.has(next)) {
                    const occ = this.unitAt(next)
                    if (occ && occ.type === 'fleet') { seen.add(next); queue.push(next) }
                }
            }
        }
        for (const t of this.adj[unit.territory]) targets.delete(t) // prefer direct moves
        return [...targets]
    }

    legalOrders(unit) {
        const moves = this.adj[unit.territory].filter(t => this.canOccupy(unit.type, t))
        const supports = []
        for (const dest of moves) {
            // support hold on dest
            if (this.unitAt(dest)) supports.push({ from: dest, to: dest })
            // support any move into dest
            for (const other of this.units) {
                if (other.id === unit.id || other.territory === dest) continue
                if (this.canReach(other, dest) || (other.type === 'army' && this.convoyTargets(other).includes(dest))) {
                    supports.push({ from: other.territory, to: dest })
                }
            }
        }
        const convoys = []
        if (unit.type === 'fleet' && this.map.territories[unit.territory].terrain === 'sea') {
            for (const other of this.units) {
                if (other.type !== 'army') continue
                for (const dest of this.convoyTargets(other)) convoys.push({ from: other.territory, to: dest })
            }
        }
        return { moves, convoyMoves: this.convoyTargets(unit), supports, convoys }
    }

    setOrder(unitId, order) {
        if (this.phase !== 'orders') throw new Error('not in orders phase')
        this.orders[unitId] = order
    }

    // ---- adjudication ----

    resolve() {
        if (this.phase !== 'orders') throw new Error('not in orders phase')
        const outcome = this._adjudicate()
        this.lastResults = outcome.results
        this.log.push({ turn: this.turnLabel(), entries: outcome.results.map(r => r.text) })

        for (const mv of outcome.applied) mv.unit.territory = mv.to

        this.dislodged = outcome.dislodged.map(d => ({
            unit: d.unit,
            from: d.unit.territory,
            options: this._retreatOptions(d.unit, d.attackerOrigin, outcome.standoffs),
            choice: undefined
        }))
        this.orders = {}

        if (this.dislodged.length) {
            this.phase = 'retreats'
        } else {
            this._afterMovement()
        }
        return outcome.results
    }

    _adjudicate() {
        const orders = {}
        const results = []
        for (const u of this.units) {
            orders[u.id] = this._validatedOrder(u, this.orders[u.id], results)
        }

        const disruptedConvoyers = new Set()
        let outcome = null
        for (let round = 0; round < 4; round++) {
            outcome = this._adjudicateOnce(orders, disruptedConvoyers)
            const newlyDisrupted = outcome.dislodged
                .filter(d => orders[d.unit.id].type === 'convoy' && !disruptedConvoyers.has(d.unit.id))
                .map(d => d.unit.id)
            if (!newlyDisrupted.length) break
            newlyDisrupted.forEach(id => disruptedConvoyers.add(id))
        }

        for (const u of this.units) {
            const o = orders[u.id]
            const name = t => this.map.territories[t].name
            const tag = `${u.power} ${u.type === 'army' ? 'A' : 'F'} ${name(u.territory)}`
            if (o.type === 'move') {
                const ok = outcome.moveStatus[u.id] === 'succeeds'
                results.push({ unit: u, ok, text: `${tag} -> ${name(o.to)}: ${ok ? 'moves' : 'bounces'}` })
            } else if (o.type === 'support') {
                const cut = outcome.cutSupports.has(u.id)
                const what = o.from === o.to ? `holds ${name(o.to)}` : `${name(o.from)} -> ${name(o.to)}`
                results.push({ unit: u, ok: !cut, text: `${tag} supports ${what}${cut ? ' (cut)' : ''}` })
            } else if (o.type === 'convoy') {
                const broken = disruptedConvoyers.has(u.id)
                results.push({ unit: u, ok: !broken, text: `${tag} convoys ${name(o.from)} -> ${name(o.to)}${broken ? ' (disrupted)' : ''}` })
            } else {
                results.push({ unit: u, ok: true, text: `${tag} holds` })
            }
        }
        for (const d of outcome.dislodged) {
            results.push({ unit: d.unit, ok: false, dislodged: true, text: `${d.unit.power} unit in ${this.map.territories[d.unit.territory].name} is dislodged` })
        }

        const applied = this.units
            .filter(u => orders[u.id].type === 'move' && outcome.moveStatus[u.id] === 'succeeds')
            .map(u => ({ unit: u, to: orders[u.id].to }))

        return { results, applied, dislodged: outcome.dislodged, standoffs: outcome.standoffs }
    }

    _validatedOrder(unit, order, results) {
        const hold = { type: 'hold' }
        if (!order || order.type === 'hold') return hold
        if (order.type === 'move') {
            if (this.canReach(unit, order.to)) return { type: 'move', to: order.to }
            if (unit.type === 'army' && this.convoyTargets(unit).includes(order.to)) {
                return { type: 'move', to: order.to, viaConvoy: true }
            }
            return hold
        }
        if (order.type === 'support') {
            if (order.to === unit.territory || !this.canReach(unit, order.to)) return hold
            if (!this.unitAt(order.from)) return hold
            return { type: 'support', from: order.from, to: order.to }
        }
        if (order.type === 'convoy') {
            if (unit.type !== 'fleet' || this.map.territories[unit.territory].terrain !== 'sea') return hold
            const army = this.unitAt(order.from)
            if (!army || army.type !== 'army') return hold
            return { type: 'convoy', from: order.from, to: order.to }
        }
        return hold
    }

    _convoyPathExists(from, to, orders, disrupted) {
        const isConvoyer = tid => {
            const f = this.unitAt(tid)
            if (!f || f.type !== 'fleet' || disrupted.has(f.id)) return false
            const o = orders[f.id]
            return o.type === 'convoy' && o.from === from && o.to === to
        }
        const seen = new Set()
        const queue = this.adj[from].filter(t => this.map.territories[t].terrain === 'sea' && isConvoyer(t))
        queue.forEach(t => seen.add(t))
        while (queue.length) {
            const sea = queue.shift()
            if (this.adj[sea].includes(to)) return true
            for (const next of this.adj[sea]) {
                if (this.map.territories[next].terrain === 'sea' && !seen.has(next) && isConvoyer(next)) {
                    seen.add(next)
                    queue.push(next)
                }
            }
        }
        return false
    }

    _adjudicateOnce(orders, disruptedConvoyers) {
        const byId = {}
        this.units.forEach(u => { byId[u.id] = u })
        const occupant = {}
        this.units.forEach(u => { occupant[u.territory] = u })

        // effective move set (convoyed moves need an intact convoy path)
        const moving = {} // uid -> {to, convoyed}
        for (const u of this.units) {
            const o = orders[u.id]
            if (o.type !== 'move') continue
            if (o.viaConvoy || !this.canReach(u, o.to)) {
                if (this._convoyPathExists(u.territory, o.to, orders, disruptedConvoyers)) {
                    moving[u.id] = { to: o.to, convoyed: true }
                }
                // convoyed move with no path: unit just holds this round
            } else {
                moving[u.id] = { to: o.to, convoyed: false }
            }
        }

        // support cutting: support aimed at province P is cut by any attack on
        // the supporter from a foreign unit, except an attack from P itself
        const cutSupports = new Set()
        for (const u of this.units) {
            const o = orders[u.id]
            if (o.type !== 'support') continue
            for (const [aid, mv] of Object.entries(moving)) {
                const attacker = byId[aid]
                if (mv.to !== u.territory) continue
                if (attacker.power === u.power) continue
                if (attacker.territory === o.to && !mv.convoyed) continue
                cutSupports.add(u.id)
                break
            }
        }

        // valid supports grouped by what they support
        const moveSupports = {} // "from|to" -> [supporting units]
        const holdSupports = {} // tid -> [supporting units]
        for (const u of this.units) {
            const o = orders[u.id]
            if (o.type !== 'support' || cutSupports.has(u.id)) continue
            const target = occupant[o.from]
            if (!target) continue
            if (o.from === o.to) {
                if (moving[target.id]) continue // can't support-hold a moving unit
                ;(holdSupports[o.from] = holdSupports[o.from] || []).push(u)
            } else {
                if (!moving[target.id] || moving[target.id].to !== o.to) continue
                const key = `${o.from}|${o.to}`
                ;(moveSupports[key] = moveSupports[key] || []).push(u)
            }
        }

        const attackStrength = uid => {
            const u = byId[uid]
            const sup = moveSupports[`${u.territory}|${moving[uid].to}`] || []
            return 1 + sup.length
        }
        // strength counted against a specific defender: supports from the
        // defender's own power never help dislodge it
        const strengthVs = (uid, defenderPower) => {
            const u = byId[uid]
            const sup = moveSupports[`${u.territory}|${moving[uid].to}`] || []
            return 1 + sup.filter(s => s.power !== defenderPower).length
        }
        const holdStrength = tid => {
            const u = occupant[tid]
            if (!u) return 0
            if (moving[u.id]) return 1 // trying to leave; supports-to-hold invalid
            return 1 + (holdSupports[tid] || []).length
        }

        const status = {} // uid -> succeeds | fails
        const movers = Object.keys(moving)
        const moversTo = tid => movers.filter(id => moving[id].to === tid)

        const evaluate = uid => {
            const u = byId[uid]
            const dest = moving[uid].to
            const myStrength = attackStrength(uid)

            // competitors: every other move aimed at the same destination
            for (const other of moversTo(dest)) {
                if (other === uid) continue
                if (attackStrength(other) >= myStrength) return 'fails'
            }

            const defender = occupant[dest]
            if (!defender) return 'succeeds'

            // head-to-head: defender moving straight back at us (no convoy)
            const dMove = moving[defender.id]
            const headToHead = dMove && dMove.to === u.territory && !dMove.convoyed && !moving[uid].convoyed
            if (headToHead) {
                if (defender.power === u.power) return 'fails'
                return strengthVs(uid, defender.power) > attackStrength(defender.id) ? 'succeeds' : 'fails'
            }

            if (dMove) {
                if (status[defender.id] === 'succeeds') return 'succeeds'
                if (status[defender.id] === 'fails') {
                    if (defender.power === u.power) return 'fails'
                    return strengthVs(uid, defender.power) > 1 ? 'succeeds' : 'fails'
                }
                return undefined // defender unresolved; try next pass
            }

            if (defender.power === u.power) return 'fails'
            return strengthVs(uid, defender.power) > holdStrength(dest) ? 'succeeds' : 'fails'
        }

        // iterate to fixpoint
        for (let pass = 0; pass < movers.length + 2; pass++) {
            let progress = false
            for (const uid of movers) {
                if (status[uid]) continue
                const s = evaluate(uid)
                if (s) { status[uid] = s; progress = true }
            }
            if (!progress) break
        }

        // remaining undecided moves form dependency cycles (A->B->C->A):
        // rotations succeed as a group
        const undecided = movers.filter(id => !status[id])
        for (const startId of undecided) {
            if (status[startId]) continue
            const chain = []
            let cur = startId
            let isCycle = false
            const chainSet = new Set()
            while (cur && !status[cur] && !chainSet.has(cur)) {
                chain.push(cur)
                chainSet.add(cur)
                const next = occupant[moving[cur].to]
                cur = next && moving[next.id] ? next.id : null
                if (cur === startId) { isCycle = true; break }
            }
            const verdict = isCycle ? 'succeeds' : 'fails'
            for (const id of chain) if (!status[id]) status[id] = verdict
        }
        for (const uid of movers) if (!status[uid]) status[uid] = 'fails'

        // dislodgements: a unit that stays put in a territory entered by a
        // successful foreign move
        const dislodged = []
        for (const uid of movers) {
            if (status[uid] !== 'succeeds') continue
            const dest = moving[uid].to
            const defender = occupant[dest]
            if (!defender) continue
            if (moving[defender.id] && status[defender.id] === 'succeeds') continue
            dislodged.push({ unit: defender, attackerOrigin: byId[uid].territory })
        }

        // standoffs: destinations attacked by failed moves and left vacant —
        // dislodged units may not retreat there
        const standoffs = new Set()
        for (const uid of movers) {
            if (status[uid] !== 'fails') continue
            const dest = moving[uid].to
            const stays = occupant[dest] && !(moving[occupant[dest].id] && status[occupant[dest].id] === 'succeeds')
            const taken = moversTo(dest).some(id => status[id] === 'succeeds')
            if (!stays && !taken) standoffs.add(dest)
        }

        return { moveStatus: status, dislodged, standoffs, cutSupports }
    }

    // ---- retreats ----

    _retreatOptions(unit, attackerOrigin, standoffs) {
        return this.adj[unit.territory].filter(t =>
            t !== attackerOrigin &&
            !standoffs.has(t) &&
            this.canOccupy(unit.type, t) &&
            !this.unitAt(t))
    }

    setRetreat(unitId, territoryOrNull) {
        const d = this.dislodged.find(x => x.unit.id === unitId)
        if (!d) throw new Error('unit is not dislodged')
        if (territoryOrNull !== null && !d.options.includes(territoryOrNull)) throw new Error('illegal retreat')
        d.choice = territoryOrNull
    }

    resolveRetreats() {
        if (this.phase !== 'retreats') throw new Error('not in retreats phase')
        const counts = {}
        for (const d of this.dislodged) {
            if (d.choice) counts[d.choice] = (counts[d.choice] || 0) + 1
        }
        for (const d of this.dislodged) {
            const name = this.map.territories[d.from].name
            if (d.choice && counts[d.choice] === 1) {
                d.unit.territory = d.choice
                this.log.push({ turn: this.turnLabel(), entries: [`${d.unit.power} retreats ${name} -> ${this.map.territories[d.choice].name}`] })
            } else {
                this.units = this.units.filter(u => u.id !== d.unit.id)
                this.log.push({ turn: this.turnLabel(), entries: [`${d.unit.power} unit in ${name} disbands`] })
            }
        }
        this.dislodged = []
        this._afterMovement()
    }

    // ---- season / build flow ----

    _afterMovement() {
        if (this.season === 'spring') {
            this.season = 'fall'
            this.phase = 'orders'
            return
        }
        // fall: capture supply centers, then adjust
        for (const sc of Object.keys(this.scOwner)) {
            const u = this.unitAt(sc)
            if (u) this.scOwner[sc] = u.power
        }
        const victory = this.map.subterfuge.victorySupplyCenters
        for (const p of this.powers) {
            if (this.supplyCount(p) >= victory) {
                this.winner = p
                this.phase = 'over'
                this.log.push({ turn: this.turnLabel(), entries: [`${p} controls ${this.supplyCount(p)} supply centers and wins!`] })
                return
            }
        }
        if (this.lastYear && this.year >= this.lastYear) {
            this.declareDraw('Year limit reached')
            return
        }
        this.adjustments = {}
        let any = false
        for (const p of this.powers) {
            const delta = this.supplyCount(p) - this.unitsOf(p).length
            this.adjustments[p] = { delta, builds: [], disbands: [] }
            if (delta !== 0) any = true
        }
        if (any) {
            this.phase = 'builds'
        } else {
            this._nextYear()
        }
    }

    buildOptions(power) {
        return (this.map.subterfuge.homeCenters[power] || []).filter(h =>
            this.scOwner[h] === power && !this.unitAt(h))
    }

    setAdjustments(power, { builds = [], disbands = [] } = {}) {
        if (this.phase !== 'builds') throw new Error('not in builds phase')
        const a = this.adjustments[power]
        if (a.delta > 0) {
            const options = this.buildOptions(power)
            const seen = new Set()
            for (const b of builds) {
                if (!options.includes(b.territory) || seen.has(b.territory)) throw new Error('illegal build site')
                if (!this.canOccupy(b.type, b.territory)) throw new Error(`cannot build ${b.type} there`)
                seen.add(b.territory)
            }
            a.builds = builds.slice(0, a.delta)
        } else if (a.delta < 0) {
            const mine = new Set(this.unitsOf(power).map(u => u.id))
            a.disbands = [...new Set(disbands)].filter(id => mine.has(id)).slice(0, -a.delta)
        }
    }

    resolveBuilds() {
        if (this.phase !== 'builds') throw new Error('not in builds phase')
        const entries = []
        for (const p of this.powers) {
            const a = this.adjustments[p]
            for (const b of a.builds) {
                this.units.push({ id: 'u' + this.nextUnitId++, power: p, type: b.type, territory: b.territory })
                entries.push(`${p} builds ${b.type} in ${this.map.territories[b.territory].name}`)
            }
            if (a.delta < 0) {
                let toRemove = a.disbands.slice()
                // auto-disband if the player under-specified
                while (toRemove.length < -a.delta) {
                    const rest = this.unitsOf(p).filter(u => !toRemove.includes(u.id))
                    if (!rest.length) break
                    toRemove.push(rest[rest.length - 1].id)
                }
                for (const id of toRemove) {
                    const u = this.units.find(x => x.id === id)
                    if (!u) continue
                    entries.push(`${p} disbands ${u.type} in ${this.map.territories[u.territory].name}`)
                    this.units = this.units.filter(x => x.id !== id)
                }
            }
        }
        if (entries.length) this.log.push({ turn: this.turnLabel(), entries })
        this._nextYear()
    }

    _nextYear() {
        this.year += 1
        this.season = 'spring'
        this.phase = 'orders'
        this.adjustments = {}
    }

    // End the game now, shared by every power still holding a supply center.
    declareDraw(reason = 'Draw agreed') {
        if (this.phase === 'over') throw new Error('game is already over')
        this.draw = this.powers
            .filter(p => this.supplyCount(p) > 0)
            .sort((a, b) => this.supplyCount(b) - this.supplyCount(a))
        this.phase = 'over'
        this.orders = {}
        this.dislodged = []
        this.adjustments = {}
        this.log.push({ turn: this.turnLabel(), entries: [`${reason}: the game ends in a draw between ${this.draw.join(', ')}`] })
    }

    // ---- persistence ----

    // Plain-JSON snapshot of everything except the map, adjacency and rng.
    serialize() {
        const { map, adj, rng, ...rest } = this
        return JSON.parse(JSON.stringify(rest))
    }

    static restore(map, data, options = {}) {
        const game = Object.create(SubterfugeGame.prototype)
        Object.assign(game, JSON.parse(JSON.stringify(data)))
        game.map = map
        game.adj = MapCore.buildAdjacency(map)
        game.rng = options.rng || Math.random
        // saves from before year limits and draws existed
        if (game.lastYear === undefined) game.lastYear = null
        if (game.draw === undefined) game.draw = null
        if (game.botState === undefined) game.botState = {}
        // retreats mutate the dislodged unit in place, so it must be the live unit
        const byId = new Map(game.units.map(u => [u.id, u]))
        for (const d of game.dislodged) d.unit = byId.get(d.unit.id) || d.unit
        return game
    }
}

// ---- bot ----
//
// Each turn the bot scores every unit's options (hold or move to a reachable
// territory) by how close they bring it to supply centers worth taking, with
// extra weight on centers of one "target" power (a weak neighbour, re-picked
// now and then) and on guarding threatened home centers in the fall. Orders
// are assigned greedily, then idle units support the most valuable attacks,
// and armies stranded on islands are convoyed by their own fleets. A little
// randomness from game.rng breaks ties so bot games differ from seed to seed.

const BOT_TUNING = {
    NEUTRAL_SC: 8,       // value of an unowned supply center
    TARGET_SC: 7,        // value of a center held by the target power
    OTHER_SC: 4,         // value of any other foreign center
    DECAY: 0.75,         // value kept per step of distance
    FALL_CAPTURE: 1.5,   // multiplier for stepping onto a center in fall
    SPRING_CAPTURE: 0.5,
    DEFEND_FALL: 6,      // sitting on an own threatened center in fall
    DEFEND_SPRING: 2,
    HOLD_BONUS: 0.3,
    JITTER: 3,
    RETARGET_CHANCE: 0.25 // chance per year to re-pick the target power
}

class SubterfugeBot {
    constructor(game, power) {
        this.game = game
        this.power = power
    }

    // the power this bot is currently focusing on, stored in the game so it survives save/restore
    get target() { return (this.game.botState[this.power] || {}).target || null }
    set target(p) { this.game.botState[this.power] = { ...this.game.botState[this.power], target: p } }

    rand() { return this.game.rng() }

    submitOrders() {
        const g = this.game
        const units = g.unitsOf(this.power)
        if (!units.length) return
        if (g.season === 'spring') this._updateTarget()

        const fall = g.season === 'fall'
        const scValue = this._scValues()
        const potential = { army: this._potential('army', scValue), fleet: this._potential('fleet', scValue) }
        const threatened = this._threatenedCenters()
        const stranded = new Set(units.filter(u => u.type === 'army' && potential.army[u.territory] === 0).map(u => u.id))
        const strandedSpots = new Set(units.filter(u => stranded.has(u.id)).map(u => u.territory))

        const scoreDest = (u, t) => {
            let s = potential[u.type][t] || 0
            if (scValue[t]) s += scValue[t] * (fall ? BOT_TUNING.FALL_CAPTURE : BOT_TUNING.SPRING_CAPTURE)
            if (threatened.has(t)) s += fall ? BOT_TUNING.DEFEND_FALL : BOT_TUNING.DEFEND_SPRING
            // fleets drift towards stranded armies so they can carry them
            if (u.type === 'fleet' && g.map.territories[t].terrain === 'sea' &&
                g.adj[t].some(n => strandedSpots.has(n))) s += 3
            if (t === u.territory) s += BOT_TUNING.HOLD_BONUS
            return s + this.rand() * BOT_TUNING.JITTER
        }

        const orders = {} // unitId -> order
        const dest = {}   // unitId -> destination territory (own territory for non-moves)
        const claimed = new Set()

        // 1. convoys for stranded armies
        for (const u of units) {
            if (!stranded.has(u.id)) continue
            const plan = this._convoyPlan(u, orders, claimed, scValue, potential)
            if (!plan) continue
            orders[u.id] = { type: 'move', to: plan.to }
            dest[u.id] = plan.to
            claimed.add(plan.to)
            for (const f of plan.fleets) {
                orders[f.id] = { type: 'convoy', from: u.territory, to: plan.to }
                dest[f.id] = f.territory
                claimed.add(f.territory)
            }
        }

        // 2. greedy assignment over all (unit, destination) options
        const options = []
        for (const u of units) {
            if (orders[u.id]) continue
            for (const t of [u.territory, ...g.adj[u.territory].filter(t => g.canReach(u, t))]) {
                options.push({ u, t, score: scoreDest(u, t) })
            }
        }
        options.sort((a, b) => b.score - a.score)
        const holdScore = {}
        for (const o of options) if (o.t === o.u.territory) holdScore[o.u.id] = o.score
        const chosenScore = {}

        let progress = true
        while (progress) {
            progress = false
            for (const o of options) {
                const { u, t } = o
                if (orders[u.id] || claimed.has(t)) continue
                if (t !== u.territory) {
                    const occ = g.unitAt(t)
                    if (occ && occ.power === this.power) {
                        // only follow an own unit that is already leaving, and never swap places
                        const leaving = orders[occ.id] && orders[occ.id].type === 'move'
                        if (!leaving || orders[occ.id].to === u.territory) continue
                    }
                }
                orders[u.id] = t === u.territory ? { type: 'hold' } : { type: 'move', to: t }
                dest[u.id] = t
                chosenScore[u.id] = o.score
                claimed.add(t)
                progress = true
                break
            }
        }
        // anything left (all options blocked) holds
        for (const u of units) {
            if (!orders[u.id]) { orders[u.id] = { type: 'hold' }; dest[u.id] = u.territory; chosenScore[u.id] = holdScore[u.id] || 0 }
        }

        // 3. turn low-value orders into supports for contested moves
        const attacks = units
            .filter(u => orders[u.id].type === 'move' && !orders[u.id].viaConvoy && g.canReach(u, orders[u.id].to))
            .map(u => {
                const to = orders[u.id].to
                const occ = g.unitAt(to)
                const enemyHere = occ && occ.power !== this.power
                const contested = g.units.some(e => e.power !== this.power && g.canReach(e, to))
                const worth = (enemyHere ? 6 : contested ? 3 : 0) + (scValue[to] || 0) * 0.5
                return { u, to, worth, need: enemyHere ? 1 + this._enemyHelpers(to, occ) : contested ? 1 : 0 }
            })
            .filter(a => a.worth > 0 && a.need > 0)
            .sort((a, b) => b.worth - a.worth)
        const supportCount = {}
        for (const a of attacks) {
            for (const s of units) {
                if ((supportCount[a.u.id] || 0) >= a.need) break
                if (s.id === a.u.id || orders[s.id].type === 'convoy' || orders[s.id].type === 'support') continue
                if (!g.canReach(s, a.to)) continue
                // a unit gives up its own plan only for something worth more
                const own = (chosenScore[s.id] || 0) - (orders[s.id].type === 'move' ? 0 : 1)
                if (orders[s.id].type === 'move' && scValue[orders[s.id].to]) continue
                if (s.territory in g.scOwner && g.scOwner[s.territory] !== this.power && fall) continue
                if (own > a.worth + (potential[s.type][s.territory] || 0)) continue
                if (orders[s.id].type === 'move') claimed.delete(orders[s.id].to)
                orders[s.id] = { type: 'support', from: a.u.territory, to: a.to }
                supportCount[a.u.id] = (supportCount[a.u.id] || 0) + 1
            }
        }
        // leftover holders back up threatened neighbours that are holding
        for (const s of units) {
            if (orders[s.id].type !== 'hold' || threatened.has(s.territory)) continue
            const friend = units.find(f => f.id !== s.id && threatened.has(f.territory) &&
                orders[f.id].type === 'hold' && g.canReach(s, f.territory))
            if (friend) orders[s.id] = { type: 'support', from: friend.territory, to: friend.territory }
        }

        for (const u of units) g.setOrder(u.id, orders[u.id])
    }

    // Supply center -> value of taking it (0 for own centers).
    _scValues() {
        const g = this.game
        const out = {}
        for (const [sc, owner] of Object.entries(g.scOwner)) {
            if (owner === this.power) continue
            out[sc] = owner === null ? BOT_TUNING.NEUTRAL_SC : owner === this.target ? BOT_TUNING.TARGET_SC : BOT_TUNING.OTHER_SC
        }
        return out
    }

    // territory -> best (value * DECAY^distance) over centers this unit type can reach
    _potential(type, scValue) {
        const g = this.game
        const best = {}
        for (const [sc, value] of Object.entries(scValue)) {
            if (!g.canOccupy(type, sc)) continue
            const dist = { [sc]: 0 }
            const queue = [sc]
            while (queue.length) {
                const cur = queue.shift()
                const v = value * Math.pow(BOT_TUNING.DECAY, dist[cur])
                if (!(cur in best) || v > best[cur]) best[cur] = v
                for (const n of g.adj[cur]) {
                    if (n in dist || !g.canOccupy(type, n)) continue
                    dist[n] = dist[cur] + 1
                    queue.push(n)
                }
            }
        }
        for (const t of Object.keys(g.map.territories)) if (!(t in best)) best[t] = 0
        return best
    }

    // own supply centers an enemy unit could move into this turn
    _threatenedCenters() {
        const g = this.game
        const out = new Set()
        for (const [sc, owner] of Object.entries(g.scOwner)) {
            if (owner !== this.power) continue
            if (g.units.some(e => e.power !== this.power && g.canReach(e, sc))) out.add(sc)
        }
        return out
    }

    // enemy units (other than the defender) that could support the defender's hold
    _enemyHelpers(tid, defender) {
        const g = this.game
        return g.units.filter(e => e.power === defender.power && e.id !== defender.id && g.canReach(e, tid)).length
    }

    // Pick a weak, nearby power to focus on; keep it for a while once chosen.
    _updateTarget() {
        const g = this.game
        const alive = g.powers.filter(p => p !== this.power && g.supplyCount(p) > 0)
        if (this.target && alive.includes(this.target) && this.rand() > BOT_TUNING.RETARGET_CHANCE) return
        const mine = g.unitsOf(this.power)
        let best = null
        let bestScore = -Infinity
        for (const p of alive) {
            let near = 0
            for (const [sc, owner] of Object.entries(g.scOwner)) {
                if (owner !== p) continue
                if (mine.some(u => u.territory === sc || g.adj[u.territory].includes(sc) ||
                    g.adj[u.territory].some(n => g.adj[n].includes(sc)))) near++
            }
            if (!near) continue
            const score = near * 2 - g.supplyCount(p) + this.rand() * 3
            if (score > bestScore) { bestScore = score; best = p }
        }
        this.target = best
    }

    // Convoy a stranded army to the best coastal destination its own idle
    // fleets can chain to. Returns { to, fleets } or null.
    _convoyPlan(army, orders, claimed, scValue, potential) {
        const g = this.game
        const isOwnSeaFleet = t => {
            const f = g.unitAt(t)
            return f && f.power === this.power && f.type === 'fleet' &&
                g.map.territories[t].terrain === 'sea' && !orders[f.id]
        }
        const prev = {}
        const queue = g.adj[army.territory].filter(isOwnSeaFleet)
        queue.forEach(t => { prev[t] = null })
        let best = null
        while (queue.length) {
            const sea = queue.shift()
            for (const n of g.adj[sea]) {
                const terr = g.map.territories[n].terrain
                if (terr === 'sea' && !(n in prev) && isOwnSeaFleet(n)) { prev[n] = sea; queue.push(n) }
                if (terr !== 'coast' || n === army.territory || claimed.has(n)) continue
                const occ = g.unitAt(n)
                if (occ && occ.power === this.power) continue
                const score = (scValue[n] || 0) + (potential.army[n] || 0) + this.rand() * BOT_TUNING.JITTER
                if (score > 0 && (!best || score > best.score)) best = { to: n, via: sea, score }
            }
        }
        if (!best) return null
        const fleets = []
        for (let s = best.via; s !== null; s = prev[s]) fleets.push(g.unitAt(s))
        return { to: best.to, fleets }
    }

    submitRetreats() {
        const g = this.game
        for (const d of g.dislodged) {
            if (d.unit.power !== this.power) continue
            const scored = d.options.slice().sort((a, b) => {
                const score = t => (t in g.scOwner ? -2 : 0) + (g.map.territories[t].terrain !== 'sea' ? -1 : 0)
                return score(a) - score(b)
            })
            g.setRetreat(d.unit.id, scored[0] || null)
        }
    }

    submitAdjustments() {
        const g = this.game
        const a = g.adjustments[this.power]
        if (!a || a.delta === 0) return
        if (a.delta > 0) {
            const builds = []
            for (const site of g.buildOptions(this.power).slice(0, a.delta)) {
                const wantFleet = g.map.territories[site].terrain === 'coast' &&
                    g.unitsOf(this.power).filter(u => u.type === 'fleet').length <
                    g.unitsOf(this.power).filter(u => u.type === 'army').length
                builds.push({ territory: site, type: wantFleet ? 'fleet' : 'army' })
            }
            g.setAdjustments(this.power, { builds })
        } else {
            // disband units farthest from any owned supply center
            const dist = u => {
                let best = 99
                for (const sc of Object.keys(g.scOwner)) {
                    if (g.scOwner[sc] !== this.power) continue
                    const p = MapCore.shortestPath(g.adj, u.territory, sc, t => g.canOccupy(u.type, t))
                    if (p) best = Math.min(best, p.length)
                }
                return best
            }
            const ordered = g.unitsOf(this.power).slice().sort((x, y) => dist(y) - dist(x))
            g.setAdjustments(this.power, { disbands: ordered.slice(0, -a.delta).map(u => u.id) })
        }
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SubterfugeGame, SubterfugeBot, BOT_TUNING }
}
