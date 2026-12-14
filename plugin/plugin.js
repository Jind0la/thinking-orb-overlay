/* thinking-orb — live agent-status orb for the Hermes status bar.
 * Port of jakubantalik/thinking-orbs engine (MIT) — see NOTICE.
 * State from host.state + gateway events (busy/tools/reasoning/streaming).
 * Chip-Toggle (2026-08-20): Klick auf den Orb-Chip selbst startet/stoppt
 * die native Orb-App (Backend-Routen /app/status|/app/start|/app/stop);
 * ist die App aus, ist der Chip gedimmt. */
import { jsx } from 'react/jsx-runtime'
import { useEffect, useRef, useState } from 'react'
import { useValue, host, useQuery, useMutation, useQueryClient } from '@hermes/plugin-sdk'

/* ================= engine (port of thinking-orbs) ================= */
const lerp = (a, b, f) => a + (b - a) * f
const frac = x => x - Math.floor(x)
function hashD(a, b) { const h = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453; return h - Math.floor(h) }
function vnoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y)
  let fx = x - xi, fy = y - yi
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy)
  const a = hashD(xi, yi), b = hashD(xi + 1, yi), c = hashD(xi, yi + 1), d = hashD(xi + 1, yi + 1)
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy
}
function fibDir(i, n) {
  const golden = Math.PI * (3 - Math.sqrt(5))
  const y = 1 - (2 * (i + 0.5)) / n
  const rad = Math.sqrt(1 - y * y)
  const a = i * golden
  return [rad * Math.cos(a), y, rad * Math.sin(a)]
}
const angleDelta = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b))
function makeProj(yaw, tilt, cx, cy, scale) {
  const st = Math.sin(tilt), ct = Math.cos(tilt), sy = Math.sin(yaw), cyw = Math.cos(yaw)
  return (x, y, z) => {
    const x1 = x * cyw + z * sy
    const z1 = -x * sy + z * cyw
    const y1 = y * ct - z1 * st
    const z2 = y * st + z1 * ct
    return [cx + x1 * scale, cy - y1 * scale, z2]
  }
}
const radiusScale = (size, pow) => Math.pow(size / 300, pow)
function finalizeFrame(dots, lines, rMin = 0.3) {
  const visible = []
  for (const d of dots) { if ((d.a ?? 1) < 0.02) continue; d.r = Math.max(rMin, d.r); visible.push(d) }
  visible.sort((a, b) => a.z - b.z)
  return { dots: visible, lines: (lines || []).filter(l => (l.a ?? 1) >= 0.02) }
}
function paint(ctx, dots, dark) {
  for (const d of dots) {
    const alpha = d.a ?? 1
    const w = Math.min(1, Math.max(0, d.white))
    const g = Math.round((dark ? 1 - w : w) * 255)
    ctx.fillStyle = `rgba(${g},${g},${g},${alpha})`
    ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2); ctx.fill()
  }
}
function paintLines(ctx, lines, dark) {
  for (const l of lines) {
    const alpha = l.a ?? 1
    const w = Math.min(1, Math.max(0, l.white))
    const g = Math.round((dark ? 1 - w : w) * 255)
    ctx.strokeStyle = `rgba(${g},${g},${g},${alpha})`
    ctx.lineWidth = l.w
    ctx.beginPath(); ctx.moveTo(l.x1, l.y1); ctx.lineTo(l.x2, l.y2); ctx.stroke()
  }
}
const COUNT_PAIRS = [['latRings', 'lonDensity'], ['rings', 'lonDensity'], ['lanes', 'segs']]
const COUNT_KEYS = ['orbitN', 'ghostN', 'nodeN', 'strandN', 'signals']
const RADIUS_KEYS = ['rBase', 'rDepth', 'rActive', 'rDot', 'ghostR', 'partR', 'partRDepth', 'nodeR', 'nodeRDepth']
function scaleCounts(opts, scale) {
  const out = { ...opts }, done = new Set()
  const rt = Math.sqrt(scale)
  for (const [a, b] of COUNT_PAIRS) {
    const va = out[a], vb = out[b]
    if (va != null && vb != null && !done.has(a) && !done.has(b)) {
      out[a] = Math.max(2, Math.round(va * rt)); out[b] = Math.max(2, Math.round(vb * rt))
      done.add(a); done.add(b)
    }
  }
  for (const k of COUNT_KEYS) { const v = out[k]; if (v != null && v !== 0 && !done.has(k)) out[k] = Math.max(1, Math.round(v * scale)) }
  if (out.iconD != null) out.iconD = Math.max(0.02, out.iconD * scale)
  return out
}
function scaleRadii(opts, scale) {
  const out = { ...opts }
  for (const k of RADIUS_KEYS) { const v = out[k]; if (v != null) out[k] = v * scale }
  out.rSizeMul = (out.rSizeMul ?? 1) * scale
  return out
}
const BASE = {
  globe:   { latRings: 17, lonDensity: 44, rBase: 0.6, rDepth: 1.7, rBoost: 1.0, inkFar: 0.62, inkSpan: 0.54, rsPow: 0.6, rMin: 0.3 },
  orbits:  { orbitN: 12, ghostN: 40, ghostR: 0.9, ghostA: 0.5, particles: 3, partR: 1.2, partRDepth: 1.6, rsPow: 0.6, rMin: 0.3 },
  rubik:   { latRings: 15, lonDensity: 40, moveCount: 14, rBase: 0.6, rDepth: 1.7, rActive: 0.3, inkFar: 0.62, inkSpan: 0.54, rsPow: 0.6, rMin: 0.3 },
  wave:    { rings: 15, lonDensity: 40, rBase: 0.6, rDepth: 1.7, rsPow: 0.6, rMin: 0.3 },
  web:     { nodeN: 30, thr: 0.72, signals: 5, nodeR: 1.4, nodeRDepth: 1.8, lineW: 0.8, rsPow: 0.6, rMin: 0.3 },
  braid:   { strandN: 52, turns: 3.0, ghostN: 150, rBase: 1.2, rDepth: 1.8, rsPow: 0.6, rMin: 0.3 },
  ribbon:  { lanes: 5, segs: 88, ghostN: 150, rBase: 1.1, rDepth: 1.7, rsPow: 0.6, rMin: 0.3 },
  ring:    { lanes: 5, segs: 88, ghostN: 0, faceOn: 1, rBase: 1.1, rDepth: 1.7, rsPow: 0.6, rMin: 0.3 },
  morph:   { rDot: 0.021, iconD: 1, rMin: 0.25 }
}
const PRESETS = {
  orbits: { 20: { speed: 3.9, count: 0.238, size: 2.4 }, 64: { speed: 1.885, count: 1, size: 1 } },
  globe:  { 20: { speed: 2.665, count: 0.105, size: 1.75, extra: { scanMul: 4.335, dimBase: 0.45 } }, 64: { speed: 2.015, count: 0.42, size: 1.15, extra: { scanMul: 4.08, dimBase: 0.45 } } },
  rubik:  { 20: { speed: 1.95, count: 0.088, size: 1.9 }, 64: { speed: 1.82, count: 0.35, size: 1.05 } },
  wave:   { 20: { speed: 3.998, count: 0.105, size: 1.6 }, 64: { speed: 4.388, count: 0.341, size: 1 } },
  web:    { 20: { speed: 6.63, count: 0.25, size: 1.52 }, 64: { speed: 3.315, count: 1.35, size: 0.95 } },
  braid:  { 20: { speed: 2.75, count: 0.1125, size: 1.36 }, 64: { speed: 1.625, count: 0.5, size: 1 } },
  ribbon: { 20: { speed: 3.12, count: 0.051, size: 1.073, extra: { spin: 0, bandMul: 4.94, wobMul: 1 } }, 64: { speed: 2.34, count: 0.25, size: 0.85, extra: { spin: 0, bandMul: 3.9, wobMul: 1 } } },
  ring:   { 20: { speed: 3.78, count: 0.028, size: 1.622, extra: { spin: 0, bandMul: 3.968, wobMul: 0.565 } }, 64: { speed: 3.24, count: 0.25, size: 0.956, extra: { spin: 0, bandMul: 3.627, wobMul: 0.368 } } },
  morph:  { 20: { speed: 2.08, count: 0.53, size: 1.011, extra: { spread: 1.45 } }, 64: { speed: 2.405, count: 0.702, size: 0.395, extra: { spread: 1.45 } } }
}
const STATE_TO_MODE = {
  working: 'orbits', searching: 'globe', solving: 'rubik', listening: 'wave',
  connecting: 'web', weaving: 'braid', composing: 'ribbon', breathing: 'ring', shaping: 'morph'
}
const LABELS = {
  working: 'Working', searching: 'Searching', solving: 'Solving', listening: 'Listening',
  connecting: 'Connecting', weaving: 'Weaving', composing: 'Composing', breathing: 'Thinking', shaping: 'Shaping'
}
function frameOrbits(size, t, o) {
  const cx = size / 2, cy = size / 2, R = (size / 2) * 0.82
  const pt = makeProj(t * 0.12, 0.3, cx, cy, 1)
  const rs = radiusScale(size, o.rsPow ?? 0.6)
  const dots = []
  const orbitN = o.orbitN ?? 12, ghostN = o.ghostN ?? 40, particles = o.particles ?? 3
  for (let orb = 0; orb < orbitN; orb++) {
    const h1 = hashD(orb, 1.7), h2 = hashD(orb, 5.2), h3 = hashD(orb, 8.9)
    const ro = R * (0.45 + 0.52 * h1)
    const th = h1 * 2 * Math.PI, phi = Math.acos(2 * h2 - 1)
    const nx = Math.sin(phi) * Math.cos(th), ny = Math.cos(phi), nz = Math.sin(phi) * Math.sin(th)
    let ux = -ny, uy = nx; const uz = 0
    const ul = Math.max(1e-6, Math.sqrt(ux * ux + uy * uy)); ux /= ul; uy /= ul
    const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux
    const speed = (0.25 + 0.55 * h3) * (h3 > 0.5 ? 1 : -1)
    for (let k = 0; k < ghostN; k++) {
      const a = (k / ghostN) * 2 * Math.PI
      const [px, py, z] = pt((ux * Math.cos(a) + vx * Math.sin(a)) * ro, (uy * Math.cos(a) + vy * Math.sin(a)) * ro, (uz * Math.cos(a) + vz * Math.sin(a)) * ro)
      const depth = (z / ro + 1) / 2
      dots.push({ x: px, y: py, z, r: (o.ghostR ?? 0.9) * rs, white: 0.72, a: (o.ghostA ?? 0.5) * (0.4 + 0.6 * depth) })
    }
    for (let m = 0; m < particles; m++) {
      const a = t * speed + (m / particles) * 2 * Math.PI + h2 * 6
      const [px, py, z] = pt((ux * Math.cos(a) + vx * Math.sin(a)) * ro, (uy * Math.cos(a) + vy * Math.sin(a)) * ro, (uz * Math.cos(a) + vz * Math.sin(a)) * ro)
      const depth = (z / ro + 1) / 2
      dots.push({ x: px, y: py, z, r: ((o.partR ?? 1.2) + (o.partRDepth ?? 1.6) * depth) * rs, white: 0.3 - 0.22 * depth })
    }
  }
  return finalizeFrame(dots, [], o.rMin)
}
function frameGlobe(size, t, o) {
  const spin = 0.5, cx = size / 2, cy = size / 2, radius = (size / 2) * 0.82
  const tilt = 0.4 + 0.06 * Math.sin(t * 0.35)
  const pt = makeProj(t * spin, tilt, cx, cy, radius)
  const scan = t * (spin + (1.7 - spin) * (o.scanMul ?? 1))
  const rs = radiusScale(size, o.rsPow ?? 0.6)
  const dimBase = o.dimBase ?? 1
  const dots = []
  const latRings = o.latRings ?? 17, lonDensity = o.lonDensity ?? 44
  for (let li = 0; li <= latRings; li++) {
    const lat = -Math.PI / 2 + (li / latRings) * Math.PI
    const cosLat = Math.cos(lat), sinLat = Math.sin(lat)
    const lonCount = Math.max(1, Math.round(Math.abs(cosLat) * lonDensity))
    for (let lj = 0; lj < lonCount; lj++) {
      const lon = (lj / lonCount) * 2 * Math.PI
      const [px, py, z] = pt(cosLat * Math.cos(lon), sinLat, cosLat * Math.sin(lon))
      const depth = (z + 1) / 2
      const d = angleDelta(lon + t * spin, scan)
      const boost = Math.exp(-(d * d) / 0.18) * Math.max(0, z)
      dots.push({ x: px, y: py, z, r: ((o.rBase ?? 0.6) + (o.rDepth ?? 1.7) * depth + (o.rBoost ?? 1) * boost) * rs, white: (o.inkFar ?? 0.62) - (o.inkSpan ?? 0.54) * depth, a: dimBase + (1 - dimBase) * Math.min(1, boost) })
    }
  }
  return finalizeFrame(dots, [], o.rMin)
}
function makeMoves(count) {
  const moves = []
  for (let i = 0; i < count; i++) {
    const axis = Math.min(2, Math.floor(hashD(i, 2.3) * 3))
    const lo = -1.0 + 0.5 * Math.min(3, Math.floor(hashD(i, 5.9) * 4))
    const dir = hashD(i, 7.7) < 0.5 ? 1 : -1
    moves.push({ axis, lo, hi: lo + 0.5, ang: (dir * Math.PI) / 2 })
  }
  return moves
}
function solveCycle(time, count, slotDur, rest) {
  const cyc = 2 * count * slotDur + rest
  const tc = time % cyc
  const amount = new Array(count).fill(0)
  let active = -1
  if (tc < 2 * count * slotDur) {
    const slot = Math.floor(tc / slotDur)
    const p = (tc - slot * slotDur) / slotDur
    const cl = Math.min(1, p / 0.7)
    const ep = 1 - (1 - cl) ** 3
    if (slot < count) { for (let i = 0; i < slot; i++) amount[i] = 1; amount[slot] = ep; active = slot }
    else { const u = 2 * count - 1 - slot; for (let i = 0; i < u; i++) amount[i] = 1; amount[u] = 1 - ep; active = u }
  }
  return { amount, active }
}
function applyMoves(pt3, moves, sc) {
  let [x, y, z] = pt3
  let inActive = false
  for (let i = 0; i < moves.length; i++) {
    if (sc.amount[i] <= 0) continue
    const mv = moves[i]
    const coord = mv.axis === 0 ? x : mv.axis === 1 ? y : z
    if (coord < mv.lo || coord >= mv.hi) continue
    if (i === sc.active) inActive = true
    const a = mv.ang * sc.amount[i], ca = Math.cos(a), sa = Math.sin(a)
    if (mv.axis === 0) { const y2 = y * ca - z * sa; z = y * sa + z * ca; y = y2 }
    else if (mv.axis === 1) { const x2 = x * ca + z * sa; z = -x * sa + z * ca; x = x2 }
    else { const x2 = x * ca - y * sa; y = x * sa + y * ca; x = x2 }
  }
  return [x, y, z, inActive]
}
function frameRubik(size, t, o) {
  const cx = size / 2, cy = size / 2, R = (size / 2) * 0.82
  const pt = makeProj(t * 0.55, 0.35 + 0.1 * Math.sin(t * 0.9), cx, cy, R)
  const rs = radiusScale(size, o.rsPow ?? 0.6)
  const moveCount = o.moveCount ?? 14
  const moves = makeMoves(moveCount)
  const sc = solveCycle(t, moveCount, 0.42, 1.2)
  const dots = []
  const latRings = o.latRings ?? 15, lonDensity = o.lonDensity ?? 40
  for (let li = 0; li <= latRings; li++) {
    const lat = -Math.PI / 2 + (li / latRings) * Math.PI
    const cosLat = Math.cos(lat), sinLat = Math.sin(lat)
    const lonCount = Math.max(1, Math.round(Math.abs(cosLat) * lonDensity))
    for (let lj = 0; lj < lonCount; lj++) {
      const lon = (lj / lonCount) * 2 * Math.PI
      const [x, y, z, inActive] = applyMoves([cosLat * Math.cos(lon), sinLat, cosLat * Math.sin(lon)], moves, sc)
      const [px, py, zr] = pt(x, y, z)
      const depth = (zr + 1) / 2
      dots.push({ x: px, y: py, z: zr, r: ((o.rBase ?? 0.6) + (o.rDepth ?? 1.7) * depth + (inActive ? (o.rActive ?? 0.3) : 0)) * rs, white: (o.inkFar ?? 0.62) - (o.inkSpan ?? 0.54) * depth - (inActive ? 0.14 : 0) })
    }
  }
  return finalizeFrame(dots, [], o.rMin)
}
function frameWave(size, t, o) {
  const cx = size / 2, cy = size / 2, R = (size / 2) * 0.874
  const pt = makeProj(t * 0.18, 0.38, cx, cy, 1)
  const rs = radiusScale(size, o.rsPow ?? 0.6)
  const dots = []
  const rings = o.rings ?? 15, lonDensity = o.lonDensity ?? 40
  for (let ri = 0; ri <= rings; ri++) {
    const lat = -Math.PI / 2 + (ri / rings) * Math.PI
    const cosLat = Math.cos(lat), sinLat = Math.sin(lat)
    const w = 0.62 * Math.sin(t * 2.1 - ri * 0.52) + 0.38 * Math.sin(t * 1.27 + ri * 0.83)
    const rr = R * (0.88 + 0.105 * w)
    const lonCount = Math.max(1, Math.round(Math.abs(cosLat) * lonDensity))
    for (let lj = 0; lj < lonCount; lj++) {
      const lon = (lj / lonCount) * 2 * Math.PI
      const [px, py, z] = pt(cosLat * Math.cos(lon) * rr, sinLat * rr, cosLat * Math.sin(lon) * rr)
      const depth = (z / R + 1) / 2
      const crest = Math.max(0, w)
      dots.push({ x: px, y: py, z, r: ((o.rBase ?? 0.6) + (o.rDepth ?? 1.7) * depth) * (1 + 0.4 * crest) * rs, white: 0.66 - 0.56 * depth - 0.1 * crest })
    }
  }
  return finalizeFrame(dots, [], o.rMin)
}
function frameWeb(size, t, o) {
  const cx = size / 2, cy = size / 2, R = (size / 2) * 0.8 * (o.spread ?? 1)
  const pt = makeProj(t * 0.12, 0.32, cx, cy, R)
  const rs = radiusScale(size, o.rsPow ?? 0.6)
  const nodeN = o.nodeN ?? 30, thr = o.thr ?? 0.72, nodeR = o.nodeR ?? 1.4, nodeRDepth = o.nodeRDepth ?? 1.8
  const nodes = []
  for (let i = 0; i < nodeN; i++) {
    const d = fibDir(i, nodeN)
    const x = d[0] + 0.3 * (vnoise(i * 0.31 + 9, t * 0.24) - 0.5) * 2
    const y = d[1] + 0.3 * (vnoise(i * 0.53 + 27, t * 0.21) - 0.5) * 2
    const z = d[2] + 0.3 * (vnoise(i * 0.77 + 55, t * 0.27) - 0.5) * 2
    const l = Math.sqrt(x * x + y * y + z * z)
    nodes.push([x / l, y / l, z / l])
  }
  const lines = [], dots = []
  for (let i = 0; i < nodeN; i++) for (let j = i + 1; j < nodeN; j++) {
    const dx = nodes[i][0] - nodes[j][0], dy = nodes[i][1] - nodes[j][1], dz = nodes[i][2] - nodes[j][2]
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
    if (dist >= thr) continue
    const [x1, y1, z1] = pt(nodes[i][0], nodes[i][1], nodes[i][2])
    const [x2, y2, z2] = pt(nodes[j][0], nodes[j][1], nodes[j][2])
    const depth = ((z1 + z2) / 2 + 1) / 2
    lines.push({ x1, y1, x2, y2, white: 0.42, a: (1 - dist / thr) * (0.3 + 0.55 * depth), w: Math.max(0.6, (o.lineW ?? 0.8) * rs) })
  }
  for (let i = 0; i < nodeN; i++) {
    const [px, py, z] = pt(nodes[i][0], nodes[i][1], nodes[i][2])
    const depth = (z + 1) / 2
    const pulse = 1 + 0.25 * Math.sin(t * 1.4 + i * 2.7)
    dots.push({ x: px, y: py, z, r: (nodeR + nodeRDepth * depth) * pulse * rs, white: 0.55 - 0.45 * depth })
  }
  const signals = o.signals ?? 5
  for (let s = 0; s < signals; s++) {
    const seg = Math.floor(t * 0.55 + s * 7.31)
    const a = Math.floor(hashD(seg, s * 3.1 + 1.7) * nodeN)
    const b = Math.floor(hashD(seg, s * 5.7 + 4.2) * nodeN)
    if (a === b) continue
    const f = frac(t * 0.55 + s * 7.31)
    const x = lerp(nodes[a][0], nodes[b][0], f), y = lerp(nodes[a][1], nodes[b][1], f), z = lerp(nodes[a][2], nodes[b][2], f)
    const l = Math.max(1e-6, Math.sqrt(x * x + y * y + z * z))
    const [px, py, zr] = pt(x / l, y / l, z / l)
    const depth = (zr + 1) / 2
    dots.push({ x: px, y: py, z: zr, r: (nodeR * 1.5 + nodeRDepth * depth) * rs, white: 0.05, a: 0.5 + 0.5 * depth })
  }
  return finalizeFrame(dots, lines, o.rMin)
}
function frameBraid(size, t, o) {
  const cx = size / 2, cy = size / 2, R = (size / 2) * 0.76
  const pt = makeProj(t * 0.4, 0.3, cx, cy, 1)
  const rs = radiusScale(size, o.rsPow ?? 0.6)
  const dots = []
  const ghostN = o.ghostN ?? 150
  for (let i = 0; i < ghostN; i++) {
    const d = fibDir(i, ghostN)
    const [px, py, z] = pt(d[0] * R, d[1] * R, d[2] * R)
    const depth = (z / R + 1) / 2
    dots.push({ x: px, y: py, z, r: 0.8 * rs, white: 0.78, a: 0.1 + 0.22 * depth })
  }
  const strandN = o.strandN ?? 52, turns = o.turns ?? 3
  for (let s = 0; s < 3; s++) {
    const phase = (s / 3) * 2 * Math.PI
    for (let i = 0; i < strandN; i++) {
      const u = (frac(i / strandN + t * 0.045) * 2 - 1) * 0.96
      const surf = Math.sqrt(Math.max(0, 1 - u * u))
      const endFade = Math.min(1, (1 - Math.abs(u)) / 0.1)
      const a = u * Math.PI * turns + phase
      const weave = 1 + 0.075 * Math.sin(u * Math.PI * turns * 2 + phase * 2 + t * 0.8)
      const rr = surf * R * weave
      const [px, py, zr] = pt(Math.cos(a) * rr, u * R * weave, Math.sin(a) * rr)
      const depth = (zr / R + 1) / 2
      dots.push({ x: px, y: py, z: zr, r: ((o.rBase ?? 1.2) + (o.rDepth ?? 1.8) * depth) * rs, white: 0.55 - 0.45 * depth, a: endFade * (0.45 + 0.55 * depth) })
    }
  }
  return finalizeFrame(dots, [], o.rMin)
}
function frameRibbon(size, t, o) {
  const cx = size / 2, cy = size / 2, R = (size / 2) * 0.78
  const spin = o.spin ?? 1, camTilt = 0.3
  const pt = makeProj(t * 0.1 * spin, camTilt, cx, cy, 1)
  const rs = radiusScale(size, o.rsPow ?? 0.6)
  const dots = []
  const ghostN = o.ghostN ?? 150
  for (let i = 0; i < ghostN; i++) {
    const d = fibDir(i, ghostN)
    const [px, py, z] = pt(d[0] * R, d[1] * R, d[2] * R)
    const depth = (z / R + 1) / 2
    dots.push({ x: px, y: py, z, r: 0.8 * rs, white: 0.78, a: 0.1 + 0.22 * depth })
  }
  const ya = t * 0.24 * spin
  const ta = o.faceOn ? -camTilt : 0.55 + 0.3 * Math.sin(t * 0.18) * spin
  const ux = Math.cos(ya), uy = 0, uz = Math.sin(ya)
  const vx = -uz * Math.sin(ta), vy = Math.cos(ta), vz = ux * Math.sin(ta)
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
  const wobAmp = 0.23 * (o.wobMul ?? 1)
  const baseR = o.faceOn ? R / (1 + 0.85 * wobAmp) : R
  const baseLanes = o.lanes ?? 5, segs = o.segs ?? 88
  const lanes = Math.max(1, Math.round(baseLanes * (o.bandMul ?? 1)))
  for (let w = 0; w < lanes; w++) {
    const laneOff = (w - (lanes - 1) / 2) * 0.075
    const edge = Math.abs(w - (lanes - 1) / 2) / Math.max(1, (lanes - 1) / 2)
    for (let k = 0; k < segs; k++) {
      const a = (k / segs) * 2 * Math.PI
      const wob = (0.16 * Math.sin(a * 3 - t * 1.7 + w * 0.22) + 0.07 * Math.sin(a * 5 + t * 1.1)) * (o.wobMul ?? 1)
      const radial = o.faceOn ? 1 + wob : 1
      const off = o.faceOn ? laneOff : laneOff + wob
      const x = ux * Math.cos(a) + vx * Math.sin(a) + nx * off
      const y = uy * Math.cos(a) + vy * Math.sin(a) + ny * off
      const z = uz * Math.cos(a) + vz * Math.sin(a) + nz * off
      const l = Math.sqrt(x * x + y * y + z * z)
      const rr = baseR * radial
      const [px, py, zr] = pt((x / l) * rr, (y / l) * rr, (z / l) * rr)
      const depth = (zr / R + 1) / 2
      dots.push({ x: px, y: py, z: zr, r: ((o.rBase ?? 1.1) + (o.rDepth ?? 1.7) * depth) * (1 - 0.25 * edge) * rs, white: 0.52 - 0.44 * depth + 0.18 * edge, a: 0.4 + 0.6 * depth })
    }
  }
  return finalizeFrame(dots, [], o.rMin)
}
function smoothE(x) { return x * x * (3 - 2 * x) }
function polyPath(verts) {
  const V = verts.length
  const L = []; let total = 0
  for (let i = 0; i < V; i++) {
    const a = verts[i], b = verts[(i + 1) % V]
    const l = Math.hypot(b[0] - a[0], b[1] - a[1])
    L.push(l); total += l
  }
  return (f) => {
    let target = f * total, i = 0
    while (target > L[i] && i < V - 1) { target -= L[i]; i++ }
    const a = verts[i], b = verts[(i + 1) % V]
    const ff = L[i] ? Math.min(1, target / L[i]) : 0
    return [a[0] + (b[0] - a[0]) * ff, a[1] + (b[1] - a[1]) * ff]
  }
}
const CIRCLE = (f) => { const a = -Math.PI / 2 + f * 2 * Math.PI; return [Math.cos(a) * 0.24, Math.sin(a) * 0.24] }
const TRIANGLE = polyPath([[0.0, -0.26], [0.24, 0.16], [-0.24, 0.16]])
const SQUARE = polyPath([[0, -0.2], [0.2, -0.2], [0.2, 0.2], [-0.2, 0.2], [-0.2, -0.2]])
const CYCLE = [CIRCLE, TRIANGLE, SQUARE]
const morphN = d => Math.max(6, Math.round(34 * d))
function frameMorph(size, t, o) {
  const K = CYCLE.length, HOLD = 1.4, MORPH = 0.9, SEG = HOLD + MORPH
  const tc = t % (SEG * K)
  const k = Math.floor(tc / SEG)
  const local = tc - k * SEG
  const m = local > HOLD ? smoothE((local - HOLD) / MORPH) : 0
  const sprd = o.spread ?? 1
  const pA = CYCLE[k], pB = CYCLE[(k + 1) % K]
  const M = 160
  const pts = []
  for (let i = 0; i < M; i++) {
    const f = i / M
    const a = pA(f), b = pB(f)
    pts.push([(a[0] + (b[0] - a[0]) * m) * sprd, (a[1] + (b[1] - a[1]) * m) * sprd])
  }
  const L = []; let total = 0
  for (let i = 0; i < M; i++) {
    const a = pts[i], b = pts[(i + 1) % M]
    const l = Math.hypot(b[0] - a[0], b[1] - a[1])
    L.push(l); total += l
  }
  const n = morphN(o.iconD ?? 1)
  const re = (o.rDot ?? 0.021) * 1.35 * sprd
  const pulse = 1 + 0.02 * Math.sin(local * 3.1)
  const dots = []
  const c2 = size / 2
  let seg = 0, acc = 0
  for (let k2 = 0; k2 < n; k2++) {
    const target = (k2 / n) * total
    while (acc + L[seg] < target && seg < M - 1) { acc += L[seg]; seg++ }
    const a = pts[seg], b = pts[(seg + 1) % M]
    const f = L[seg] ? Math.min(1, (target - acc) / L[seg]) : 0
    const x = (a[0] + (b[0] - a[0]) * f) * pulse
    const y = (a[1] + (b[1] - a[1]) * f) * pulse
    dots.push({ x: c2 + x * size, y: c2 + y * size, z: 0, r: Math.max(0.35, re * size), white: 0.1 })
  }
  return finalizeFrame(dots, [], o.rMin)
}
const FRAMES = {
  orbits: frameOrbits, globe: frameGlobe, rubik: frameRubik, wave: frameWave,
  web: frameWeb, braid: frameBraid, ribbon: frameRibbon, ring: frameRibbon, morph: frameMorph
}
function resolvePreset(state, size) {
  const mode = STATE_TO_MODE[state]
  const preset = PRESETS[mode][size === 64 ? 64 : 20]
  let opts = { ...BASE[mode] }
  if (preset.count !== 1) opts = scaleCounts(opts, preset.count)
  if (preset.size !== 1) opts = scaleRadii(opts, preset.size)
  if (preset.extra) opts = { ...opts, ...preset.extra }
  return { mode, speed: preset.speed, opts }
}

/* ================= canvas component ================= */
function OrbCanvas({ size, stateRef }) {
  const canvasRef = useRef(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr = Math.min(2, (typeof devicePixelRatio !== 'undefined' && devicePixelRatio) || 1)
    canvas.width = Math.round(size * dpr)
    canvas.height = Math.round(size * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    let dark = mq.matches
    const onDark = e => { dark = e.matches }
    mq.addEventListener('change', onDark)
    let { mode, speed, opts } = resolvePreset(stateRef.current, size)
    let raf = 0
    const loop = (now) => {
      const t = (now / 1000) * speed
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, size, size)
      const f = FRAMES[mode](size, t, opts)
      if (f.lines.length) paintLines(ctx, f.lines, dark)
      paint(ctx, f.dots, dark)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    const stateWatch = window.setInterval(() => {
      const r = resolvePreset(stateRef.current, size)
      mode = r.mode; speed = r.speed; opts = r.opts
    }, 250)
    return () => {
      cancelAnimationFrame(raf)
      clearInterval(stateWatch)
      mq.removeEventListener('change', onDark)
    }
  }, [size, stateRef])

  return jsx('canvas', { ref: canvasRef, style: { width: size, height: size, display: 'block' }, 'aria-label': 'Era status orb' })
}

/* ================= chip ================= */
let _ctx = null
// Reload-fest: Modul-Globals starten bei jedem Plugin-Reload neu — ein
// Zähler ab 0 wäre nach jedem Reload kleiner als der Backend-Stand und alle
// Reports würden als "stale" verworfen (Orb friert ein). Start hoch statt 0.
// Startwert hoch statt 0: der Zähler lebt pro Fenster, ein Neustart darf nicht
// mit 0 beginnen (sonst sah der alte globale Guard alles als Out-of-Order).
let _seq = Date.now() % 1000000000
// Client-ID dieser Modul-Instanz (ein Fenster/Tab = ein Client). Der Backend-
// seq-Guard läuft PRO Client: ein fensterlokaler Zähler gegen einen globalen zu
// prüfen hat das zweite Fenster dauerhaft als "stale" ausgesperrt (2026-12-14).
const _cid = 'w' + Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 8)

// Live-Phasen aus Gateway-Events: macht searching/solving/composing/listening
// automatisch erreichbar, nicht nur working/breathing. Events sind global
// (nicht session-gefiltert) — für den Einzel-Chat-Betrieb präzise genug.
// answerDone: Timestamp der letzten abgeschlossenen Assistant-Message —
// das „Antwort final geschrieben“-Signal für den Attention-Pulse des Orbs.
const phaseState = { tools: 0, reasoning: false, streaming: false, waiting: false, answerDone: 0 }

function onGatewayEvent(e) {
  const t = e && e.type
  if (t === 'tool.start' || t === 'tool.generating') { phaseState.tools += 1; phaseState.waiting = false }
  else if (t === 'tool.complete') phaseState.tools = Math.max(0, phaseState.tools - 1)
  else if (t === 'reasoning.delta' || t === 'thinking.delta') { phaseState.reasoning = true; phaseState.waiting = false }
  else if (t === 'message.delta' || t === 'message.interim') { phaseState.streaming = true; phaseState.reasoning = false }
  else if (t === 'message.complete') { phaseState.streaming = false; phaseState.reasoning = false; phaseState.tools = 0; phaseState.answerDone = Date.now() }
  else if (t === 'clarify.request' || t === 'approval.request' || t === 'sudo.request' || t === 'secret.request') phaseState.waiting = true
}

function deriveState(gateway, busy, awaiting, phase) {
  const g = typeof gateway === 'string' && !['open', 'connected', 'online'].includes(gateway) ? 'connecting' : null
  if (g) return g
  if (!busy) {
    if (phase.waiting || awaiting) return 'listening'
    return 'breathing'
  }
  if (phase.streaming) return 'composing'
  if (phase.reasoning) return 'solving'
  if (phase.tools > 0) return 'searching'
  if (awaiting) return 'listening'
  return 'working'
}

// --- App-Toggle (Orb an/aus) — Agent-Screen-Muster: 5s-Polling auf
// /app/status, Mutation liest den Status FRISCH (nie den gecachten Query —
// sonst togglet ein veralteter Cache in die falsche Richtung). Der Orb-Chip
// selbst ist der Button: Klick togglet die App, aus = gedimmt.
function useOrbAppStatus() {
  return useQuery({
    queryKey: ['thinking-orb', 'app-status'],
    queryFn: async () => {
      if (!_ctx) throw new Error('thinking-orb api not ready')
      return _ctx.rest('/app/status')
    },
    refetchInterval: 5000,
    staleTime: 2000
  })
}

function useOrbToggle() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      if (!_ctx) throw new Error('thinking-orb api not ready')
      const s = await _ctx.rest('/app/status')
      if (s && s.supported === false) {
        throw new Error(s.error || 'Thinking Orb requires a local macOS backend')
      }
      return _ctx.rest(s && s.running ? '/app/stop' : '/app/start', { method: 'POST' })
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['thinking-orb', 'app-status'] })
  })
}

function OrbChip() {
  const busy = useValue(host.state.busy)
  const awaiting = useValue(host.state.awaitingResponse)
  const gateway = useValue(host.state.gateway)
  const [phaseTick, setPhaseTick] = useState(0)
  const stateRef = useRef('breathing')
  const app = useOrbAppStatus()
  const toggle = useOrbToggle()
  const orbSupported = !app.data || app.data.supported !== false
  const orbRunning = !!(app.data && app.data.running)

  // Gateway-Events abonnieren → Phasen-State aktualisieren (Re-Render via Tick)
  useEffect(() => {
    const dispose = host.onEvent('*', (e) => {
      onGatewayEvent(e)
      setPhaseTick(t => t + 1)
    })
    return () => dispose && dispose()
  }, [])

  // Status an das Plugin-Backend melden (→ 127.0.0.1:8799 für die Orb-App).
  // `cid` + monotoner `seq`: das Backend ordnet Reports pro Client, führt die
  // States aller lebenden Fenster zusammen (Aktivität vor Leerlauf) und lehnt
  // nur echte Out-of-Order-Reports desselben Fensters ab.
  const report = () => {
    const state = deriveState(gateway, busy, awaiting, phaseState)
    const seq = ++_seq
    const body = { state, seq, cid: _cid }
    // Attention: genau der Report, der die fertige Antwort begleitet, trägt
    // den Timestamp — einmalig, danach verbraucht. Heartbeat/State-Reports
    // ohne attention lassen im Backend den letzten Wert bestehen; die App
    // pulst nur bei Änderung (kein Doppel-Pulse).
    if (phaseState.answerDone > 0) {
      body.attention = phaseState.answerDone
      phaseState.answerDone = 0
    }
    _ctx?.rest('/report', { method: 'POST', body }).catch(() => {})
  }
  useEffect(() => {
    report()
  }, [busy, awaiting, gateway, phaseTick])

  // Heartbeat: gleicht verschluckte/fehlgeschlagene Reports an — der Orb
  // darf nie dauerhaft auf einem alten State stehen bleiben.
  useEffect(() => {
    const iv = window.setInterval(report, 5000)
    return () => window.clearInterval(iv)
  }, [busy, awaiting, gateway, phaseTick])

  stateRef.current = deriveState(gateway, busy, awaiting, phaseState)

  return jsx('button', {
    type: 'button',
    disabled: !orbSupported || toggle.isPending,
    style: {
      display: 'flex', alignItems: 'center', padding: 0, border: 'none',
      background: 'transparent', cursor: 'pointer', width: 22, height: 22,
      opacity: orbSupported && !orbRunning ? 0.45 : 1,
      transition: 'opacity 200ms'
    },
    onClick: () => { if (orbSupported && !toggle.isPending) toggle.mutate() },
    'aria-label': orbSupported
      ? ('Era status: ' + LABELS[stateRef.current] + (orbRunning ? ' — orb on, click to hide' : ' — orb off, click to show'))
      : 'Thinking Orb requires a local macOS backend',
    children: jsx(OrbCanvas, { size: 22, stateRef: stateRef })
  })
}

export default {
  id: 'thinking-orb',
  name: 'Thinking Orb',
  register(ctx) {
    _ctx = ctx
    ctx.register({
      id: 'thinking-orb-chip',
      area: 'statusBar.right',
      order: 10,
      render: () => jsx(OrbChip, {})
    })
  }
}
