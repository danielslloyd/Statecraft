// App shell: menu, screen switching, saved games and the shared services
// (board container, status/controls/log panels) that mode UIs render into.

const SAVE_VERSION = 1
const PREFS_KEY = 'statecraft.prefs'
const saveKey = mode => `statecraft.save.${mode}`
const MODE_NAMES = { subterfuge: 'Subterfuge', conquest: 'Conquest' }

const app = {
    boardEl: null,
    statusEl: null,
    controlsEl: null,
    logEl: null,
    activeUI: null,
    activeMode: null,
    activeMapId: null,
    prefs: { graph: false, figures: false },

    setTitle(text) { document.getElementById('game-title').textContent = text },
    setTurnInfo(text) { document.getElementById('turn-info').textContent = text },

    renderLog(lines) {
        this.logEl.innerHTML = lines.map(l =>
            l.heading ? `<div class="log-turn">${l.heading}</div>` : `<div>${l.text}</div>`
        ).join('')
        this.logEl.scrollTop = this.logEl.scrollHeight
    },

    // Called by mode UIs after every state change. A finished game is
    // dropped rather than offered for resuming.
    autosave() {
        const ui = this.activeUI
        if (!ui || !this.activeMode) return
        if (ui.isOver()) {
            removeSave(this.activeMode)
            return
        }
        writeStorage(saveKey(this.activeMode), {
            version: SAVE_VERSION,
            mapId: this.activeMapId,
            summary: ui.summary(),
            savedAt: Date.now(),
            data: ui.snapshot()
        })
    },

    savePrefs() { writeStorage(PREFS_KEY, this.prefs) }
}

// ---- storage helpers (localStorage can be full or disabled) ----

function readStorage(key) {
    try { return JSON.parse(localStorage.getItem(key)) } catch (e) { return null }
}

function writeStorage(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)) } catch (e) {
        console.warn(`could not save ${key}:`, e)
    }
}

function removeSave(mode) {
    try { localStorage.removeItem(saveKey(mode)) } catch (e) { /* ignore */ }
}

function loadSave(mode) {
    const save = readStorage(saveKey(mode))
    if (!save || save.version !== SAVE_VERSION || !(window.STATECRAFT_MAPS || {})[save.mapId]) return null
    return save
}

function timeAgo(ms) {
    const min = Math.round((Date.now() - ms) / 60000)
    if (min < 1) return 'just now'
    if (min < 60) return `${min} min ago`
    const hr = Math.round(min / 60)
    if (hr < 24) return `${hr} h ago`
    return `${Math.round(hr / 24)} d ago`
}

// ---- screens ----

function mapsForMode(mode) {
    return Object.values(window.STATECRAFT_MAPS || {}).filter(m => m.modes.includes(mode))
}

function showScreen(id) {
    document.getElementById('screen-menu').classList.toggle('hidden', id !== 'menu')
    document.getElementById('screen-game').classList.toggle('hidden', id !== 'game')
}

function startGame(mode, map, makeUI) {
    if (app.activeUI && app.activeUI.destroy) app.activeUI.destroy()
    app.activeUI = null
    app.activeMode = null
    showScreen('game')
    document.getElementById('toggle-graph').checked = app.prefs.graph
    document.getElementById('toggle-figures').checked = app.prefs.figures
    document.getElementById('figures-toggle').classList.toggle('hidden', mode !== 'conquest')
    try {
        app.activeUI = makeUI()
    } catch (e) {
        console.error(`could not start ${mode}:`, e)
        removeSave(mode)
        exitToMenu()
        return
    }
    app.activeMode = mode
    app.activeMapId = map.id
    app.autosave()
}

function exitToMenu() {
    if (app.activeUI) app.autosave()
    if (app.activeUI && app.activeUI.destroy) app.activeUI.destroy()
    app.activeUI = null
    app.activeMode = null
    renderResumeBoxes()
    showScreen('menu')
}

// Start a fresh game, confirming first if that would replace a saved one.
function startNew(mode, map, makeUI) {
    const save = loadSave(mode)
    if (save && !confirm(`Start a new ${MODE_NAMES[mode]} game?\n\nThis replaces your saved game:\n${save.summary}`)) return
    startGame(mode, map, makeUI)
}

function resumeGame(mode) {
    const save = loadSave(mode)
    if (!save) return renderResumeBoxes()
    const map = window.STATECRAFT_MAPS[save.mapId]
    const make = mode === 'conquest'
        ? () => new ConquestUI(app, map, { saved: save.data })
        : () => new SubterfugeUI(app, map, { saved: save.data })
    startGame(mode, map, make)
}

function renderResumeBoxes() {
    for (const mode of Object.keys(MODE_NAMES)) {
        const box = document.getElementById(`${mode}-resume`)
        const save = loadSave(mode)
        box.classList.toggle('hidden', !save)
        // with a save on offer, Resume is the primary action
        document.getElementById(`start-${mode}`).classList.toggle('btn-primary', !save)
        if (!save) continue
        box.querySelector('.resume-summary').textContent = save.summary
        box.querySelector('.resume-when').textContent = `saved ${timeAgo(save.savedAt)}`
    }
}

function populateMenu() {
    const subMaps = mapsForMode('subterfuge')
    const conquestMaps = mapsForMode('conquest')

    const subMapSel = document.getElementById('sub-map')
    subMapSel.innerHTML = subMaps.map(m => `<option value="${m.id}">${m.name}</option>`).join('')

    const conquestMapSel = document.getElementById('conquest-map')
    conquestMapSel.innerHTML = conquestMaps.map(m => `<option value="${m.id}">${m.name}</option>`).join('')

    const powerSel = document.getElementById('sub-power')
    const fillPowers = () => {
        const map = window.STATECRAFT_MAPS[subMapSel.value]
        powerSel.innerHTML = Object.entries(map.subterfuge.powers)
            .map(([key, p]) => `<option value="${key}">${p.name}</option>`)
            .join('') + `<option value="">Spectate (all bots)</option>`
    }
    fillPowers()
    subMapSel.onchange = fillPowers

    document.getElementById('start-subterfuge').onclick = () => {
        const map = window.STATECRAFT_MAPS[subMapSel.value]
        const humanPower = powerSel.value || null
        const yearLimit = +document.getElementById('sub-length').value || null
        startNew('subterfuge', map, () => new SubterfugeUI(app, map, { humanPower, yearLimit }))
    }

    document.getElementById('start-conquest').onclick = () => {
        const map = window.STATECRAFT_MAPS[conquestMapSel.value]
        const playerCount = +document.getElementById('conquest-players').value
        const humanCount = Math.min(+document.getElementById('conquest-humans').value, playerCount)
        startNew('conquest', map, () => new ConquestUI(app, map, { playerCount, humanCount }))
    }

    for (const mode of Object.keys(MODE_NAMES)) {
        const box = document.getElementById(`${mode}-resume`)
        box.querySelector('.resume-go').onclick = () => resumeGame(mode)
        box.querySelector('.resume-discard').onclick = () => {
            if (!confirm(`Discard your saved ${MODE_NAMES[mode]} game? This can't be undone.`)) return
            removeSave(mode)
            renderResumeBoxes()
        }
    }
    renderResumeBoxes()
}

document.addEventListener('DOMContentLoaded', () => {
    app.boardEl = document.getElementById('board-wrap')
    app.statusEl = document.getElementById('panel-status')
    app.controlsEl = document.getElementById('panel-controls')
    app.logEl = document.getElementById('panel-log')
    app.prefs = { ...app.prefs, ...(readStorage(PREFS_KEY) || {}) }

    // validate shipped maps loudly so authoring mistakes surface immediately
    for (const map of Object.values(window.STATECRAFT_MAPS || {})) {
        const res = MapCore.validateMap(map)
        if (!res.ok) console.error(`map ${map.id} failed validation:`, res.errors)
        for (const w of res.warnings) console.warn(`map ${map.id}:`, w)
    }

    populateMenu()

    document.getElementById('btn-menu').onclick = exitToMenu
    document.getElementById('toggle-graph').onchange = e => {
        app.prefs.graph = e.target.checked
        app.savePrefs()
        if (app.activeUI) app.activeUI.board.setGraphVisible(app.prefs.graph)
    }
    document.getElementById('toggle-figures').onchange = e => {
        app.prefs.figures = e.target.checked
        app.savePrefs()
        if (app.activeUI && app.activeUI.renderBoard) app.activeUI.renderBoard()
    }
})
