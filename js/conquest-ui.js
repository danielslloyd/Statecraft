// Conquest mode UI. Hotseat humans + bots. Bot turns run automatically with a
// short delay so the log and board are readable.

const CONQUEST_PLAYER_PRESETS = [
    { name: 'Red', color: '#c0392b' },
    { name: 'Blue', color: '#2980b9' },
    { name: 'Green', color: '#27ae60' },
    { name: 'Purple', color: '#8e44ad' },
    { name: 'Orange', color: '#d68910' },
    { name: 'Teal', color: '#16a085' }
]

const MAX_SUGGESTED_SETS = 3

// Troop icon denominations, largest first (each icon stands for this many armies)
const FIGURE_VALUES = [['artillery', 10], ['cavalry', 5], ['infantry', 1]]
const MAX_FIGURES = 6

class ConquestUI {
    // opts: { playerCount, humanCount } for a new game, or { saved } to resume
    constructor(app, map, opts) {
        this.app = app
        if (opts.saved) {
            this.game = ConquestGame.restore(map, opts.saved)
        } else {
            const players = CONQUEST_PLAYER_PRESETS.slice(0, opts.playerCount).map((p, i) => ({
                ...p, isBot: i >= opts.humanCount
            }))
            this.game = new ConquestGame(map, players)
        }
        this.bots = this.game.players.map((p, i) => p.isBot ? new ConquestBot(this.game, i) : null)

        const continents = Object.values(map.conquest.continents)
        this.board = new Board(app.boardEl, map, {
            regions: continents,
            legend: [
                { lineClass: 'route-line', label: 'Sea route (connected)' },
                { lineClass: 'region-outline', color: '#c8a239', label: 'Continent border (bonuses in panel)' }
            ]
        })
        this.board.onTerritoryClick(tid => this.onClick(tid))
        this.sel = null          // selected own territory (attack/fortify source)
        this.target = null       // chosen destination (attack/fortify)
        this.moveCount = 1       // amount for occupy/fortify
        this.selectedCards = new Set()
        this.botTimer = null
        this.lastBattle = null

        app.setTitle(`Conquest — ${map.name}`)
        this.board.setGraphVisible(app.prefs.graph)
        this.renderAll()
        this.scheduleBots()
    }

    destroy() { clearTimeout(this.botTimer) }

    // what main.js persists; restored via { saved }
    snapshot() { return this.game.serialize() }
    summary() {
        const g = this.game
        const humans = g.players.filter(p => !p.isBot).length
        return `${g.map.name} · round ${g.round} · ${g.players.length} players (${humans} human)`
    }
    isOver() { return !!this.game.winner }

    // the current human must trade before placing (5+ cards)
    tradeBlocking() {
        const g = this.game
        return g.phase === 'reinforce' && this.humanTurn() && g.mustTrade(g.currentPlayer().id)
    }

    isConquerable(tid) { return this.game.territoryIds.includes(tid) }
    humanTurn() { return !this.game.currentPlayer().isBot && !this.game.winner }

    // ---- bot pacing ----

    scheduleBots() {
        clearTimeout(this.botTimer)
        if (this.game.winner || !this.game.currentPlayer().isBot) return
        this.botTimer = setTimeout(() => {
            this.bots[this.game.currentPlayer().id].takeTurn()
            this.renderAll()
            this.scheduleBots()
        }, 450)
    }

    // ---- interaction ----

    // Two-step selection in attack and fortify: click your source, then the
    // destination. Nothing happens until a panel button confirms it.
    onClick(tid) {
        if (!this.humanTurn() || !this.isConquerable(tid)) return
        const g = this.game
        const me = g.currentPlayer().id
        const mine = g.state[tid].owner === me

        if (g.phase === 'reinforce') {
            if (this.tradeBlocking()) return
            if (mine && g.toPlace > 0) {
                g.placeArmies(tid, Math.min(this.placeAmount || 1, g.toPlace))
            }
        } else if (g.phase === 'attack') {
            if (g.pendingOccupy) return // must resolve occupation first
            if (mine) {
                const reselect = this.sel === tid
                this.sel = !reselect && this.canAttackFrom(tid) ? tid : null
                this.target = null
                this.lastBattle = null
            } else if (this.sel && g.canAttack(this.sel, tid)) {
                if (this.target !== tid) this.lastBattle = null
                this.target = tid
            }
        } else if (g.phase === 'fortify') {
            if (!mine) return
            if (this.sel && tid !== this.sel && g.canFortify(this.sel, tid)) {
                this.target = tid
                this.moveCount = g.state[this.sel].armies - 1
            } else {
                this.sel = this.sel !== tid && g.state[tid].armies >= 2 ? tid : null
                this.target = null
            }
        }
        this.renderAll()
    }

    canAttackFrom(tid) {
        const g = this.game
        return g.adj[tid].some(n => this.isConquerable(n) && g.canAttack(tid, n))
    }

    // blitz: keep rolling until the territory falls or the attacker can't continue
    roll(untilDone) {
        const g = this.game
        const from = this.sel, to = this.target
        if (!from || !to || !g.canAttack(from, to)) return
        const total = { aLoss: 0, dLoss: 0, rolls: 0 }
        let res
        do {
            res = g.attack(from, to)
            total.aLoss += res.aLoss
            total.dLoss += res.dLoss
            total.rolls += 1
        } while (untilDone && !res.conquered && g.canAttack(from, to))
        this.lastBattle = { ...res, ...total, fromName: g.map.territories[from].name, toName: g.map.territories[to].name }
        if (res.conquered) {
            this.moveCount = g.state[from].armies - 1
        } else if (!g.canAttack(from, to)) {
            this.target = null
            if (!this.canAttackFrom(from)) this.sel = null
        }
        this.renderAll()
    }

    cancelSelection() {
        this.sel = null
        this.target = null
        this.renderAll()
    }

    fortifyConfirm() {
        this.game.fortify(this.sel, this.target, this.moveCount)
        this.endTurn()
    }

    endAttack() {
        this.game.endAttack()
        this.sel = null
        this.target = null
        this.lastBattle = null
        this.renderAll()
    }

    endTurn() {
        this.sel = null
        this.target = null
        this.lastBattle = null
        this.selectedCards.clear()
        this.lastTrade = null
        this.game.endTurn()
        this.renderAll()
        this.scheduleBots()
    }

    occupyConfirm() {
        const { from, to } = this.game.pendingOccupy
        this.game.occupy(this.moveCount)
        // carry on from whichever side can still attack
        this.target = null
        this.sel = this.canAttackFrom(to) ? to : this.canAttackFrom(from) ? from : null
        this.renderAll()
    }

    tradeSelected() {
        this.trade([...this.selectedCards])
    }

    trade(indices) {
        try {
            this.lastTrade = this.game.tradeCards(indices)
            this.selectedCards.clear()
        } catch (e) { /* invalid set: ignore */ }
        this.renderAll()
    }

    // One suggested set per distinct combination of kinds, preferring cards
    // whose territory we own (those earn the +2 bonus).
    suggestedSets(player) {
        const g = this.game
        const owned = c => c.territory && g.state[c.territory].owner === player.id
        const best = new Map()
        for (const set of g.tradeableSets(player.cards)) {
            const cards = set.map(i => player.cards[i])
            const key = cards.map(c => c.kind).sort().join('+')
            const bonusCard = cards.find(owned)
            const wilds = cards.filter(c => c.kind === 'wild').length
            const prev = best.get(key)
            if (!prev || (bonusCard && !prev.bonusCard)) best.set(key, { set, cards, wilds, bonusCard })
        }
        // keep wilds in hand unless they're needed to make a set
        const all = [...best.values()]
        const fewestWilds = Math.min(...all.map(s => s.wilds))
        return all.filter(s => s.wilds === fewestWilds)
            .sort((a, b) => !!b.bonusCard - !!a.bonusCard)
            .slice(0, MAX_SUGGESTED_SETS)
    }

    // ---- rendering ----

    renderAll() {
        this.renderBoard()
        this.renderStatus()
        this.renderControls()
        this.app.renderLog(this.game.log.slice(-60).map(l => ({ text: l.text })))
        const p = this.game.currentPlayer()
        this.app.setTurnInfo(this.game.winner
            ? `${this.game.winner.name} wins!`
            : `Round ${this.game.round} — ${p.name}${p.isBot ? ' (bot)' : ''} — ${this.game.phase}`)
        this.app.autosave()
    }

    renderBoard() {
        const g = this.game
        const scene = { fills: {}, highlights: {}, badges: [], figures: [], arrows: [] }
        for (const tid of g.territoryIds) {
            const st = g.state[tid]
            scene.fills[tid] = mixColor(g.players[st.owner].color, '#cfc5ad', 0.62)
            scene.badges.push({
                territory: tid,
                text: String(st.armies),
                color: g.players[st.owner].color
            })
            if (this.app.prefs.figures) {
                scene.figures.push({ territory: tid, color: g.players[st.owner].color, ...figureKinds(st.armies) })
            }
        }
        if (this.humanTurn()) {
            const me = g.currentPlayer().id
            if (g.phase === 'reinforce' && g.toPlace > 0 && !this.tradeBlocking()) {
                for (const tid of g.territoriesOf(me)) scene.highlights[tid] = 'option'
            } else if (g.phase === 'attack' && g.pendingOccupy) {
                scene.highlights[g.pendingOccupy.from] = 'select'
                scene.highlights[g.pendingOccupy.to] = 'target'
                scene.arrows.push({ from: g.pendingOccupy.from, to: g.pendingOccupy.to, kind: 'fortify' })
            } else if (g.phase === 'attack' && this.sel) {
                scene.highlights[this.sel] = 'select'
                for (const n of g.adj[this.sel]) {
                    if (this.isConquerable(n) && g.canAttack(this.sel, n)) scene.highlights[n] = 'danger'
                }
                if (this.target) {
                    scene.highlights[this.target] = 'target'
                    scene.arrows.push({ from: this.sel, to: this.target, kind: 'attack' })
                }
            } else if (g.phase === 'attack') {
                for (const tid of g.territoriesOf(me)) if (this.canAttackFrom(tid)) scene.highlights[tid] = 'option'
            } else if (g.phase === 'fortify' && this.sel) {
                scene.highlights[this.sel] = 'select'
                for (const tid of g.territoriesOf(me)) {
                    if (tid !== this.sel && g.canFortify(this.sel, tid)) scene.highlights[tid] = 'option'
                }
                if (this.target) {
                    scene.highlights[this.target] = 'target'
                    scene.arrows.push({ from: this.sel, to: this.target, kind: 'fortify' })
                }
            } else if (g.phase === 'fortify') {
                for (const tid of g.territoriesOf(me)) if (g.state[tid].armies >= 2) scene.highlights[tid] = 'option'
            }
        }
        this.board.render(scene)
    }

    renderStatus() {
        const g = this.game
        const rows = g.players.map(p => {
            const terrs = g.territoriesOf(p.id).length
            const armies = g.territoriesOf(p.id).reduce((s, t) => s + g.state[t].armies, 0)
            const cls = ['status-row', p.alive ? '' : 'dead', g.currentPlayer().id === p.id ? 'current' : ''].join(' ')
            return `<div class="${cls}">
                <span class="color-chip" style="background:${p.color}"></span>
                <span class="grow">${p.name}${p.isBot ? ' 🤖' : ''}</span>
                <span>${terrs} terr · ${armies} armies · ${p.cards.length} cards</span>
            </div>`
        })
        const continents = Object.entries(g.map.conquest.continents).map(([cid, c]) => {
            const owner = g.players.find(p => g.continentsOf(p.id).includes(cid))
            return `<div class="status-row">
                <span class="color-chip continent-chip" style="border-color:${c.color}"></span>
                <span class="grow">${c.name}</span>
                <span class="continent-owner" style="color:${owner ? owner.color : '#6b7694'}">${owner ? owner.name : '—'}</span>
                <span>+${c.bonus}</span>
            </div>`
        })
        this.app.statusEl.innerHTML = rows.join('') +
            `<div style="margin-top:8px;color:#9aa5c4;font-size:12px">Continent bonuses</div>` +
            continents.join('')
    }

    renderControls() {
        const g = this.game
        const el = this.app.controlsEl
        if (g.winner) {
            el.innerHTML = `<div class="controls-title">${g.winner.name} conquers the world!</div>`
            return
        }
        if (!this.humanTurn()) {
            el.innerHTML = `<div class="controls-hint">Bots are playing…</div>`
            return
        }
        const me = g.currentPlayer()
        let html = ''

        if (g.phase === 'reinforce' && this.tradeBlocking()) {
            html += `<div class="trade-alert">
                    <div class="trade-alert-title">Trade cards to continue</div>
                    You hold ${me.cards.length} cards. With 5 or more you must trade a set
                    before placing armies. Pick a set below.
                </div>`
            html += this.cardsHtml(me, true)
        } else if (g.phase === 'reinforce') {
            html += `<div class="controls-title">Reinforce: ${g.toPlace} to place</div>`
            if (this.lastTrade) {
                html += `<div class="controls-hint trade-done">Traded for +${this.lastTrade} armies.</div>`
            }
            html += this.cardsHtml(me, true)
            html += `<div class="controls-hint">Click your territories to place armies.</div>
                <div class="btn-row">Per click:
                    <button class="btn btn-small ${(!this.placeAmount || this.placeAmount === 1) ? 'active' : ''}" data-amt="1">1</button>
                    <button class="btn btn-small ${this.placeAmount === 3 ? 'active' : ''}" data-amt="3">3</button>
                    <button class="btn btn-small ${this.placeAmount === 99 ? 'active' : ''}" data-amt="99">All</button>
                </div>`
        } else if (g.phase === 'attack') {
            const name = t => g.map.territories[t].name
            const armies = t => g.state[t].armies
            if (g.pendingOccupy) {
                const { from, to, min } = g.pendingOccupy
                const max = armies(from) - 1
                html += `<div class="controls-title">${name(to)} conquered!</div>
                    ${this.battleHtml()}
                    <div class="controls-hint">Move armies from ${name(from)} into ${name(to)} (at least ${min}).</div>
                    ${this.countPicker(min, max)}
                    <div class="btn-row"><button class="btn btn-primary" id="conquest-occupy">Move in <span class="count-echo">${this.moveCount}</span></button></div>`
            } else if (this.sel && this.target) {
                const aDice = Math.min(3, armies(this.sel) - 1)
                const dDice = Math.min(2, armies(this.target))
                html += `<div class="controls-title">Attack ${name(this.target)}</div>
                    <div class="matchup">
                        <span class="side">${name(this.sel)}<b>${armies(this.sel)}</b></span>
                        <span class="vs">⚔</span>
                        <span class="side">${name(this.target)}<b>${armies(this.target)}</b></span>
                    </div>
                    <div class="controls-hint">You roll ${aDice} ${aDice === 1 ? 'die' : 'dice'}, they roll ${dDice}.</div>
                    ${this.battleHtml()}
                    <div class="btn-row">
                        <button class="btn btn-primary" id="conquest-roll">Roll once</button>
                        <button class="btn" id="conquest-blitz">Attack until done</button>
                        <button class="btn btn-small" id="conquest-cancel">Cancel</button>
                    </div>`
            } else {
                html += `<div class="controls-title">Attack</div>
                    ${this.battleHtml()}
                    <div class="controls-hint">${this.sel
                        ? `<b>${name(this.sel)}</b> selected. Now click an enemy territory shaded red.`
                        : 'Click one of your territories with a dotted outline to attack from (it needs 2+ armies and an enemy neighbour).'}</div>
                    <div class="btn-row">
                        ${this.sel ? '<button class="btn btn-small" id="conquest-cancel">Cancel</button>' : ''}
                        <button class="btn" id="conquest-endattack">End attack phase</button>
                    </div>`
            }
            html += this.cardsHtml(me, false)
        } else if (g.phase === 'fortify') {
            const name = t => g.map.territories[t].name
            html += `<div class="controls-title">Fortify (optional, one move)</div>`
            if (this.sel && this.target) {
                html += `<div class="controls-hint">Move armies from ${name(this.sel)} to ${name(this.target)}. This ends your turn.</div>
                    ${this.countPicker(1, g.state[this.sel].armies - 1)}
                    <div class="btn-row">
                        <button class="btn btn-primary" id="conquest-fortify">Move <span class="count-echo">${this.moveCount}</span></button>
                        <button class="btn btn-small" id="conquest-cancel">Cancel</button>
                    </div>`
            } else {
                html += `<div class="controls-hint">${this.sel
                    ? `<b>${name(this.sel)}</b> selected. Click a connected territory of yours (outlined) to move to.`
                    : 'Click a territory with 2+ armies to move from, or end your turn.'}</div>`
            }
            html += `<div class="btn-row"><button class="btn ${this.target ? '' : 'btn-primary'}" id="conquest-endturn">End turn</button></div>`
            html += this.cardsHtml(me, false)
        }
        el.innerHTML = html

        el.querySelectorAll('[data-amt]').forEach(b => {
            b.onclick = () => { this.placeAmount = +b.dataset.amt; this.renderControls() }
        })
        el.querySelectorAll('[data-card]').forEach(b => {
            b.onclick = () => {
                const i = +b.dataset.card
                if (this.selectedCards.has(i)) this.selectedCards.delete(i)
                else if (this.selectedCards.size < 3) this.selectedCards.add(i)
                this.renderControls()
            }
        })
        el.querySelectorAll('[data-set]').forEach(b => {
            b.onclick = () => this.trade(b.dataset.set.split(',').map(Number))
        })
        const hook = (id, fn) => { const n = el.querySelector(id); if (n) n.onclick = fn }
        hook('#conquest-trade', () => this.tradeSelected())
        hook('#conquest-occupy', () => this.occupyConfirm())
        hook('#conquest-endattack', () => this.endAttack())
        hook('#conquest-endturn', () => this.endTurn())
        hook('#conquest-roll', () => this.roll(false))
        hook('#conquest-blitz', () => this.roll(true))
        hook('#conquest-cancel', () => this.cancelSelection())
        hook('#conquest-fortify', () => this.fortifyConfirm())
        const range = el.querySelector('#count-range')
        if (range) {
            range.oninput = () => {
                this.moveCount = +range.value
                el.querySelectorAll('.count-echo').forEach(n => { n.textContent = range.value })
            }
        }
    }

    // Cards are always listed so players know what they hold; during
    // reinforce each tradeable combination gets a one-click button.
    cardsHtml(player, canTradeNow) {
        const g = this.game
        if (!player.cards.length) {
            return canTradeNow
                ? `<div class="controls-hint">No cards yet. Conquer a territory to draw one at the end of your turn.</div>`
                : ''
        }
        const cardLabel = c => c.kind === 'wild' ? 'wild'
            : `${c.kind}${c.territory ? ' · ' + g.map.territories[c.territory].name : ''}`
        const cards = player.cards.map((c, i) => {
            const cls = ['conquest-card', canTradeNow ? 'pickable' : '', this.selectedCards.has(i) ? 'selected' : ''].join(' ')
            return `<span class="${cls}" ${canTradeNow ? `data-card="${i}"` : ''}>
                ${cardIcon(c.kind)}${cardLabel(c)}</span>`
        }).join('')
        const rules = `Sets: 3 of a kind, 1 of each, or any 2 + a wild.`

        if (!canTradeNow) {
            const sets = g.tradeableSets(player.cards).length
            return `<div class="controls-section cards-section">
                <div class="cards-heading">Your cards (${player.cards.length})</div>
                <div class="card-row">${cards}</div>
                <div class="controls-hint">${sets ? 'You have a set. ' : ''}Cards are traded at the start of your turn.</div>
            </div>`
        }

        const value = g.nextTradeValue()
        const suggestions = this.suggestedSets(player)
        const setButtons = suggestions.map(s => {
            const kinds = s.cards.map(c => cardIcon(c.kind)).join('')
            const bonus = s.bonusCard ? ` <span class="set-bonus">+2 on ${g.map.territories[s.bonusCard.territory].name}</span>` : ''
            return `<button class="btn btn-trade" data-set="${s.set.join(',')}">
                Trade ${kinds} for +${value}${bonus}</button>`
        }).join('')
        const canTradeSel = this.selectedCards.size === 3 &&
            g.tradeableSets(player.cards).some(s => s.every(i => this.selectedCards.has(i)))
        return `<div class="controls-section cards-section">
            <div class="cards-heading">Your cards (${player.cards.length}) · next set +${value} armies</div>
            ${suggestions.length
                ? `<div class="trade-sets">${setButtons}</div>`
                : `<div class="controls-hint">No set to trade yet. ${rules}</div>`}
            <div class="card-row">${cards}</div>
            ${suggestions.length ? `<div class="controls-hint">${rules} Or pick 3 cards yourself:
                <button class="btn btn-small" id="conquest-trade" ${canTradeSel ? '' : 'disabled'}>Trade selected</button></div>` : ''}
        </div>`
    }

    battleHtml() {
        const b = this.lastBattle
        if (!b) return ''
        const dice = (roll, cls) => roll.map(n => `<span class="die ${cls}">${n}</span>`).join('')
        const summary = b.rolls > 1
            ? `${b.rolls} rolls: you lost ${b.aLoss}, they lost ${b.dLoss}`
            : `you lost ${b.aLoss}, they lost ${b.dLoss}`
        return `<div class="battle">
            <div class="dice-row">${dice(b.aRoll, 'die-atk')}<span class="vs">vs</span>${dice(b.dRoll, 'die-def')}</div>
            <div class="controls-hint">${b.rolls > 1 ? 'Last roll shown. ' : ''}${summary}${b.conquered ? ` — ${b.toName} taken` : ''}</div>
        </div>`
    }

    countPicker(min, max) {
        this.moveCount = Math.max(min, Math.min(this.moveCount, max))
        if (min === max) return `<div class="controls-hint">Moving ${min}.</div>`
        return `<div class="count-picker">
            <span>${min}</span>
            <input type="range" id="count-range" min="${min}" max="${max}" value="${this.moveCount}">
            <span>${max}</span>
        </div>`
    }
}

// Break an army count into troop icons (10s, 5s, 1s), capped for space.
function figureKinds(armies) {
    const kinds = []
    let left = armies
    for (const [kind, value] of FIGURE_VALUES) {
        while (left >= value) { kinds.push(kind); left -= value }
    }
    return kinds.length > MAX_FIGURES
        ? { kinds: kinds.slice(0, MAX_FIGURES), more: true }
        : { kinds, more: false }
}

// Inline-SVG version of the board's troop icon for a card kind.
function cardIcon(kind) {
    if (kind === 'wild') return `<span class="card-icon card-wild">★</span>`
    const shape = FIGURE_SHAPES[kind]
    const w = shape.width + 2
    const parts = shape.parts.map(([tag, attrs]) =>
        `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`).join('')
    return `<svg class="card-icon" viewBox="${-w / 2} -18 ${w} 19" width="${w}" height="19">${parts}</svg>`
}
