// Board: SVG renderer for polygon maps. Mode-agnostic — game UIs describe
// what to draw (fills, units, badges, arrows, highlights) and the board
// renders it. Adjacency comes from the map's edge list only.

const SVG_NS = 'http://www.w3.org/2000/svg'

class Board {
    constructor(container, map, options = {}) {
        this.map = map
        this.adj = MapCore.buildAdjacency(map)
        this.options = options
        this.clickHandler = null
        this.hoverHandler = null
        this.graphVisible = false

        container.innerHTML = ''
        container.style.position = 'relative'
        this.svg = el('svg', {
            viewBox: `0 0 ${map.width} ${map.height}`,
            class: 'board-svg',
            preserveAspectRatio: 'xMidYMid meet'
        })
        container.appendChild(this.svg)

        this.defs = el('defs')
        this.svg.appendChild(this.defs)
        this._buildArrowMarkers()

        // static layers (built once) then dynamic layers (rebuilt per render).
        // The graph overlay sits under orders, labels and pieces so unit
        // counts stay readable when it is on.
        this.layers = {}
        for (const name of ['base', 'regions', 'routes', 'highlight', 'graph', 'markers', 'arrows', 'labels', 'figures', 'pieces']) {
            this.layers[name] = el('g', { class: `layer-${name}` })
            this.svg.appendChild(this.layers[name])
        }

        this.polys = {}
        this.wraps = new Set((map.wrapEdges || []).map(e => e.slice().sort().join('|')))
        this._buildBase()
        this._buildRegions(options.regions || [])
        this._buildRoutes()
        this._buildLabels()
        this._buildGraphLayer()
        this.layers.graph.style.display = 'none'
        if (options.legend) this._buildLegend(container, options.legend)
    }

    isWrap(a, b) { return this.wraps.has([a, b].sort().join('|')) }

    // Path data for a connection a→b. Wrapped connections leave one side of
    // the map and come back in on the other, so they're two open strokes.
    _connectionPaths(a, b, bow) {
        const pa = this.map.territories[a].center
        const pb = this.map.territories[b].center
        if (!this.isWrap(a, b)) return [curvePath(pa, pb, bow)]
        const w = this.map.width
        const shift = pb[0] > pa[0] ? -w : w // go the other way round
        const ghostB = [pb[0] + shift, pb[1]]
        const ghostA = [pa[0] - shift, pa[1]]
        return [edgeLine(pa, ghostB, w), edgeLine(pb, ghostA, w)]
    }

    // Outline each region (e.g. a continent) along the boundary segments that
    // don't border another territory of the same region.
    _buildRegions(regions) {
        for (const region of regions) {
            const members = region.territories.filter(t => this.map.territories[t])
            const polys = members.map(t => this.map.territories[t].polygon)
            let d = ''
            polys.forEach((poly, i) => {
                for (let k = 0; k < poly.length; k++) {
                    const p = poly[k], q = poly[(k + 1) % poly.length]
                    const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]
                    const inner = polys.some((other, j) => j !== i && nearPolygonEdge(mid, other, 1))
                    if (!inner) d += `M ${p[0]} ${p[1]} L ${q[0]} ${q[1]} `
                }
            })
            this.layers.regions.appendChild(el('path', { d, class: 'region-outline', stroke: region.color }))
        }
    }

    _buildLegend(container, items) {
        const box = document.createElement('div')
        box.className = 'board-legend'
        box.innerHTML = items.map(it => `<div class="legend-row">
            <svg width="28" height="10"><line x1="2" y1="5" x2="26" y2="5" class="${it.lineClass}"
                ${it.color ? `stroke="${it.color}"` : ''}/></svg>${it.label}</div>`).join('')
        container.appendChild(box)
    }

    terrainFill(tid) {
        const t = this.map.territories[tid]
        if (t.terrain === 'sea') return '#31506e'
        return '#cfc5ad'
    }

    _buildBase() {
        this.svg.insertBefore(
            el('rect', { x: 0, y: 0, width: this.map.width, height: this.map.height, class: 'board-bg' }),
            this.layers.base
        )
        for (const tid of Object.keys(this.map.territories)) {
            const t = this.map.territories[tid]
            const poly = el('polygon', {
                points: t.polygon.map(p => p.join(',')).join(' '),
                class: 'territory' + (t.terrain === 'sea' ? ' territory-sea' : ''),
                fill: this.terrainFill(tid),
                'data-tid': tid
            })
            poly.addEventListener('click', e => {
                e.stopPropagation()
                if (this.clickHandler) this.clickHandler(tid)
            })
            poly.addEventListener('mouseenter', () => this.hoverHandler && this.hoverHandler(tid))
            poly.addEventListener('mouseleave', () => this.hoverHandler && this.hoverHandler(null))
            this.layers.base.appendChild(poly)
            this.polys[tid] = poly
        }
    }

    // Adjacent territories whose polygons do not share a border still connect;
    // draw those connections as dashed sea/air routes so players can see them
    // without the graph layer.
    _buildRoutes() {
        for (const [a, b] of this.map.edges) {
            const ta = this.map.territories[a]
            const tb = this.map.territories[b]
            if (MapCore.polygonsTouch(ta.polygon, tb.polygon)) continue
            for (const d of this._connectionPaths(a, b, 0.18)) {
                this.layers.routes.appendChild(el('path', { d, class: 'route-line' }))
            }
        }
    }

    _buildLabels() {
        for (const tid of Object.keys(this.map.territories)) {
            const t = this.map.territories[tid]
            const label = el('text', {
                x: t.center[0], y: t.center[1] + 24,
                class: 'territory-label' + (t.terrain === 'sea' ? ' territory-label-sea' : '')
            })
            label.textContent = t.name
            this.layers.labels.appendChild(label)
        }
    }

    _buildGraphLayer() {
        for (const [a, b] of this.map.edges) {
            for (const d of this._connectionPaths(a, b, 0)) {
                this.layers.graph.appendChild(el('path', { d, class: 'graph-edge' }))
            }
        }
        for (const tid of Object.keys(this.map.territories)) {
            const [cx, cy] = this.map.territories[tid].center
            const t = this.map.territories[tid]
            this.layers.graph.appendChild(el('circle', {
                cx, cy, r: 7,
                class: 'graph-node' + (t.terrain === 'sea' ? ' graph-node-sea' : '')
            }))
        }
    }

    _buildArrowMarkers() {
        for (const [id, color] of [
            ['arrow-move', '#e74c3c'], ['arrow-support', '#3498db'],
            ['arrow-convoy', '#9b59b6'], ['arrow-attack', '#e74c3c'],
            ['arrow-fortify', '#27ae60'], ['arrow-neutral', '#f0e8d8']
        ]) {
            const marker = el('marker', {
                id, viewBox: '0 0 10 10', refX: 9, refY: 5,
                markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse'
            })
            marker.appendChild(el('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: color }))
            this.defs.appendChild(marker)
        }
    }

    setGraphVisible(visible) {
        this.graphVisible = visible
        this.layers.graph.style.display = visible ? '' : 'none'
    }

    onTerritoryClick(fn) { this.clickHandler = fn }
    onTerritoryHover(fn) { this.hoverHandler = fn }

    // scene: { fills, highlights, markers, units, badges, arrows, figures }
    render(scene = {}) {
        const fills = scene.fills || {}
        for (const tid of Object.keys(this.polys)) {
            this.polys[tid].setAttribute('fill', fills[tid] || this.terrainFill(tid))
            this.polys[tid].classList.toggle('territory-dim', !!scene.dim && !scene.dim.has(tid))
        }

        clear(this.layers.highlight)
        for (const [tid, kind] of Object.entries(scene.highlights || {})) {
            const t = this.map.territories[tid]
            this.layers.highlight.appendChild(el('polygon', {
                points: t.polygon.map(p => p.join(',')).join(' '),
                class: `hl hl-${kind}`
            }))
        }

        clear(this.layers.markers)
        for (const m of scene.markers || []) {
            const [cx, cy] = this.map.territories[m.territory].center
            if (m.type === 'star') {
                this.layers.markers.appendChild(el('path', {
                    d: starPath(cx, cy - 14, 6), class: 'sc-star', fill: m.color || '#f5d76e'
                }))
            }
        }

        clear(this.layers.arrows)
        for (const a of scene.arrows || []) {
            const from = this.map.territories[a.from].center
            const to = this.map.territories[a.to].center
            const d = this.isWrap(a.from, a.to)
                ? this._connectionPaths(a.from, a.to, 0)[0]
                : curvePath(from, to, 0.12, 16)
            this.layers.arrows.appendChild(el('path', {
                d,
                class: `order-arrow order-${a.kind || 'move'}`,
                'marker-end': `url(#arrow-${a.kind || 'move'})`
            }))
        }

        clear(this.layers.figures)
        for (const f of scene.figures || []) this._drawFigures(f)

        clear(this.layers.pieces)
        for (const u of scene.units || []) {
            const [cx, cy] = this.map.territories[u.territory].center
            const dx = (u.offsetIndex || 0) * 26
            const g = el('g', { class: 'unit' + (u.dim ? ' unit-dim' : '') })
            if (u.shape === 'triangle') {
                g.appendChild(el('path', {
                    d: `M ${cx + dx} ${cy - 12} L ${cx + dx + 11} ${cy + 8} L ${cx + dx - 11} ${cy + 8} Z`,
                    fill: u.color, class: 'unit-shape'
                }))
            } else {
                g.appendChild(el('rect', {
                    x: cx + dx - 10, y: cy - 10, width: 20, height: 20, rx: 3,
                    fill: u.color, class: 'unit-shape'
                }))
            }
            const label = el('text', { x: cx + dx, y: cy + 4, class: 'unit-label', fill: u.textColor || '#fff' })
            label.textContent = u.label || ''
            g.appendChild(label)
            this.layers.pieces.appendChild(g)
        }

        for (const b of scene.badges || []) {
            const [cx, cy] = this.map.territories[b.territory].center
            const g = el('g', { class: 'badge' })
            g.appendChild(el('circle', { cx, cy, r: 13, fill: b.color, class: 'badge-circle' }))
            const label = el('text', { x: cx, y: cy + 4, class: 'badge-label', fill: b.textColor || '#fff' })
            label.textContent = b.text
            g.appendChild(label)
            this.layers.pieces.appendChild(g)
        }
    }

    // A row of troop icons centred above the territory's badge.
    // f: { territory, kinds: ['artillery'|'cavalry'|'infantry', ...], color, more }
    _drawFigures(f) {
        const [cx, cy] = this.map.territories[f.territory].center
        const widths = f.kinds.map(k => FIGURE_SHAPES[k].width)
        const gap = 2
        const moreWidth = f.more ? 9 : 0
        const total = widths.reduce((a, b) => a + b, 0) + gap * (widths.length - 1) + moreWidth
        let x = cx - total / 2
        const baseY = cy - 16
        const g = el('g', { class: 'figures' })
        f.kinds.forEach((kind, i) => {
            const shape = FIGURE_SHAPES[kind]
            const fig = el('g', {
                transform: `translate(${x + widths[i] / 2} ${baseY})`,
                class: `figure figure-${kind}`
            })
            for (const [tag, attrs] of shape.parts) fig.appendChild(el(tag, { ...attrs, fill: f.color }))
            g.appendChild(fig)
            x += widths[i] + gap
        })
        if (f.more) {
            const plus = el('text', { x: x + 3, y: baseY - 3, class: 'figure-more' })
            plus.textContent = '+'
            g.appendChild(plus)
        }
        this.layers.figures.appendChild(g)
    }
}

// Troop icon outlines, drawn with the origin at bottom-centre.
const FIGURE_SHAPES = {
    infantry: {
        width: 9,
        parts: [
            ['circle', { cx: 0, cy: -13, r: 2.8 }],
            ['path', { d: 'M -3.6 -9.6 L 3.6 -9.6 L 4.4 -4 L 2.2 -4 L 2.4 0 L 0.5 0 L 0 -3.6 L -0.5 0 L -2.4 0 L -2.2 -4 L -4.4 -4 Z' }]
        ]
    },
    cavalry: {
        width: 16,
        parts: [
            ['path', { d: 'M -7.5 -7 Q -6 -10 0 -9.4 L 3.4 -9.4 L 5.6 -13.6 L 7.6 -13.2 L 8 -9.8 L 6.8 -8.6 L 5.2 -9 L 4.6 -5.6 L 4.6 0 L 2.8 0 L 2.6 -4.6 L -3.8 -4.6 L -4.6 0 L -6.4 0 L -6 -5 Z' }],
            ['circle', { cx: -0.6, cy: -15, r: 2.3 }],
            ['path', { d: 'M -2.6 -12.6 L 1.4 -12.6 L 1.4 -9.2 L -2.6 -9.2 Z' }]
        ]
    },
    artillery: {
        width: 17,
        parts: [
            ['path', { d: 'M -8.5 -5.6 L 7.4 -12.6 L 8.5 -10 L -7.2 -2.8 Z' }],
            ['path', { d: 'M -1 -3 L -8 0 L -8.6 -1.4 L -1.6 -4.4 Z' }],
            ['circle', { cx: 0, cy: -4.4, r: 4.2 }]
        ]
    }
}

// ---- small SVG helpers ----

function el(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    return node
}

function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild)
}

// Quadratic curve from a to b, bowed sideways by `bow` (fraction of length),
// optionally trimmed `trim` px short of the target so arrowheads sit outside
// units.
function curvePath(a, b, bow = 0.15, trim = 0) {
    const dx = b[0] - a[0], dy = b[1] - a[1]
    const len = Math.hypot(dx, dy) || 1
    const mx = (a[0] + b[0]) / 2 - dy * bow
    const my = (a[1] + b[1]) / 2 + dx * bow
    let ex = b[0], ey = b[1]
    if (trim > 0) {
        const tx = b[0] - mx, ty = b[1] - my
        const tlen = Math.hypot(tx, ty) || 1
        ex = b[0] - (tx / tlen) * trim
        ey = b[1] - (ty / tlen) * trim
    }
    return `M ${a[0]} ${a[1]} Q ${mx} ${my} ${ex} ${ey}`
}

// Straight line from a toward b, stopping at the map's left/right edge.
function edgeLine(a, b, width) {
    const edgeX = b[0] < 0 ? 2 : width - 2
    const t = (edgeX - a[0]) / (b[0] - a[0])
    const y = a[1] + t * (b[1] - a[1])
    return `M ${a[0]} ${a[1]} L ${edgeX} ${y}`
}

function nearPolygonEdge(p, poly, tolerance) {
    for (let i = 0; i < poly.length; i++) {
        const q = poly[i], r = poly[(i + 1) % poly.length]
        const dx = r[0] - q[0], dy = r[1] - q[1]
        const len2 = dx * dx + dy * dy
        let t = len2 ? ((p[0] - q[0]) * dx + (p[1] - q[1]) * dy) / len2 : 0
        t = Math.max(0, Math.min(1, t))
        if (Math.hypot(q[0] + t * dx - p[0], q[1] + t * dy - p[1]) <= tolerance) return true
    }
    return false
}

function starPath(cx, cy, r) {
    const pts = []
    for (let i = 0; i < 10; i++) {
        const rad = i % 2 === 0 ? r : r * 0.45
        const ang = -Math.PI / 2 + (i * Math.PI) / 5
        pts.push(`${cx + rad * Math.cos(ang)},${cy + rad * Math.sin(ang)}`)
    }
    return `M ${pts.join(' L ')} Z`
}
