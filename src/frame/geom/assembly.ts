import earcut from 'earcut'
import { buildFrame } from './frame.ts'
import { offsetLoopMiter } from './miterSweep.ts'
import { offsetLoop, offsetLoopAtDeltas } from './offset.ts'
import { asPolygonCorners, decimateClosed, ensureCcw, loopBounds, minEdgeDistance, perimeter, pointInPoly, removeDegen, signedArea, simplifyClosed } from './plan.ts'
import type { FrameParams, Mesh, PlanVertex, Triangle, Vec3 } from './types.ts'

export type FitPreset = 'tight' | 'standard' | 'loose'
export type WireSide = 'bottom' | 'top' | 'left' | 'right'

/** All gaps are per side, in millimetres. */
export interface Tolerances {
  /** Gap between printed lithophane and the rabbet wall. */
  printedGap: number
  /** Gap between laser-cut sheet (glass, light panel) and the rabbet wall. */
  acrylicGap: number
  /** Gap between the printed backer and its seat (press fit). */
  backerGap: number
  /** Extra rabbet depth so the stack is not proud of the back. */
  depthSlack: number
  /** Laser kerf (full width of the cut). Cut outlines grow by half of it. */
  kerf: number
}

export const FIT_PRESETS: Record<FitPreset, Tolerances> = {
  tight: { printedGap: 0.6, acrylicGap: 0.2, backerGap: 0.1, depthSlack: 0.3, kerf: 0.15 },
  standard: { printedGap: 0.8, acrylicGap: 0.3, backerGap: 0.15, depthSlack: 0.4, kerf: 0.15 },
  loose: { printedGap: 1.1, acrylicGap: 0.45, backerGap: 0.25, depthSlack: 0.6, kerf: 0.15 },
}

export interface StackSettings {
  glass: { on: boolean; thickness: number }
  panel: { on: boolean; thickness: number }
  led: { stripWidth: number; stripThickness: number; clearance: number; wireSide: WireSide }
  backer: { on: boolean; thickness: number }
  fit: FitPreset
  tol: Tolerances
}

export const DEFAULT_STACK: StackSettings = {
  glass: { on: true, thickness: 2 },
  panel: { on: true, thickness: 3 },
  led: { stripWidth: 8, stripThickness: 2.5, clearance: 0.5, wireSide: 'bottom' },
  backer: { on: true, thickness: 2 },
  fit: 'standard',
  tol: { ...FIT_PRESETS.standard },
}

/** Minimum solid lip in front of the stack. */
export const MIN_FRONT_LIP_MM = 2
const MIN_WALL_OUTSIDE_POCKET_MM = 4

export interface StackLevels {
  /** z ranges measured from the back of the frame (z = 0). */
  backer: [number, number] | null
  plinth: [number, number] | null
  panel: [number, number] | null
  litho: [number, number]
  glass: [number, number] | null
  /** Height of the LED channel zone (0 without a light panel). */
  channelHeight: number
  channelWidth: number
  /** v where the wide pocket ends and the lithophane pocket starts. */
  channelDepth: number
  rabbetDepth: number
}

export function stackLevels(s: StackSettings, lithoThickness: number): StackLevels {
  const tb = s.backer.on ? Math.max(0, s.backer.thickness) : 0
  const tp = s.panel.on ? Math.max(0, s.panel.thickness) : 0
  const hc = s.panel.on ? Math.max(tp, s.led.stripWidth) : 0
  const tl = Math.max(0, lithoThickness)
  const tg = s.glass.on ? Math.max(0, s.glass.thickness) : 0
  const plinthH = hc - tp
  const z1 = tb + hc
  const z2 = z1 + tl
  const z3 = z2 + tg
  return {
    backer: s.backer.on ? [0, tb] : null,
    plinth: s.panel.on && s.backer.on && plinthH > 1e-6 ? [tb, tb + plinthH] : null,
    panel: s.panel.on ? [tb + plinthH, z1] : null,
    litho: [z1, z2],
    glass: s.glass.on ? [z2, z3] : null,
    channelHeight: hc,
    channelWidth: s.panel.on ? Math.max(0, s.led.stripThickness + s.led.clearance) : 0,
    channelDepth: s.panel.on ? z1 : 0,
    rabbetDepth: z3 + Math.max(0, s.tol.depthSlack),
  }
}

export interface AssemblyInput {
  /** Lithophane photo opening (mask), centred, y up. */
  sight: PlanVertex[]
  /** Lithophane outer edge (mask + border), centred, y up. */
  pack: PlanVertex[]
  border: number
  lithoThickness: number
  frame: FrameParams
  stack: StackSettings
}

export interface BackerShape {
  outer: PlanVertex[]
  plinth: PlanVertex[] | null
  slot: PlanVertex[] | null
  thickness: number
  plinthHeight: number
}

export interface Assembly {
  params: FrameParams
  levels: StackLevels
  sight: PlanVertex[]
  pack: PlanVertex[]
  mitered: boolean
  pocket: PlanVertex[]
  channelRing: PlanVertex[] | null
  /** Finished part outlines (before kerf compensation). */
  glass: PlanVertex[] | null
  panel: PlanVertex[] | null
  backer: BackerShape | null
  /** LED strip length around the channel (mm). */
  ledLength: number
  notes: string[]
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** Outward parallel of a loop: miter first, disk offset as fallback. */
export function growLoop(loop: PlanVertex[], d: number): PlanVertex[] {
  if (Math.abs(d) < 1e-9) return loop
  if (d > 0) {
    const mitered = offsetLoopMiter(loop, d)
    if (mitered && mitered.length >= 3) return mitered
  }
  return (
    offsetLoop(loop, d, {
      maxGrid: 3072,
      cellSize: 0.06,
      smoothRouted: false,
      smoothIters: 0,
    }) ?? loop
  )
}

/**
 * Outward parallels of one loop at several distances. Miter parallels where
 * they work; the rest share a single distance-field pass.
 */
export function growLoopMany(loop: PlanVertex[], deltas: number[]): Map<number, PlanVertex[]> {
  const out = new Map<number, PlanVertex[]>()
  const pending: number[] = []
  for (const d of deltas) {
    if (out.has(d)) continue
    if (Math.abs(d) < 1e-9) {
      out.set(d, loop)
      continue
    }
    const mitered = d > 0 ? offsetLoopMiter(loop, d) : null
    if (mitered && mitered.length >= 3) out.set(d, mitered)
    else if (d > 0) pending.push(d)
    else out.set(d, growLoop(loop, d))
  }
  if (pending.length > 0) {
    const rings = offsetLoopAtDeltas(loop, pending, { maxGrid: 3072, cellSize: 0.06, smoothRouted: false, smoothIters: 0 })
    for (const d of pending) out.set(d, rings.get(d) ?? loop)
  }
  return out
}

function wireSlot(
  pocketIn: PlanVertex[],
  backerOuter: PlanVertex[],
  sight: PlanVertex[],
  channelWidth: number,
  side: WireSide,
): PlanVertex[] | null {
  const pocket = ensureCcw(pocketIn)
  const w = channelWidth - 1
  if (w < 1.2 || pocket.length < 3) return null
  const dir =
    side === 'bottom' ? { x: 0, y: -1 } : side === 'top' ? { x: 0, y: 1 } : side === 'left' ? { x: -1, y: 0 } : { x: 1, y: 0 }
  const b = loopBounds(pocket)
  const cx = (b.minX + b.maxX) / 2
  const cy = (b.minY + b.maxY) / 2
  const n = pocket.length
  // Rank wall points: furthest along `dir`, close to the centre line.
  const ranked: { i: number; score: number }[] = []
  for (let i = 0; i < n; i++) {
    const p = pocket[i]!
    const q = pocket[(i + 1) % n]!
    const mx = (p.x + q.x) / 2 - cx
    const my = (p.y + q.y) / 2 - cy
    ranked.push({ i, score: mx * dir.x + my * dir.y - Math.abs(mx * dir.y - my * dir.x) * 0.6 })
  }
  ranked.sort((a, c) => c.score - a.score)
  const hl = 2.5
  const hw = w / 2
  const stride = Math.max(1, Math.floor(n / 240))
  for (let r = 0; r < ranked.length; r += stride) {
    const i = ranked[r]!.i
    const p = pocket[i]!
    // Tangent over a longer chord so tiny edges do not give a noisy direction.
    // Polygons with few corners use the edge itself.
    const span = n < 24 ? 0 : Math.max(1, Math.floor(n / 120))
    const a = pocket[(i - span + n) % n]!
    const c = pocket[(i + 1 + span) % n]!
    const len = Math.hypot(c.x - a.x, c.y - a.y)
    if (len < 1e-6) continue
    const tx = (c.x - a.x) / len
    const ty = (c.y - a.y) / len
    const nx = ty
    const ny = -tx
    const q = pocket[(i + 1) % n]!
    const mx = (p.x + q.x) / 2 + nx * (channelWidth / 2)
    const my = (p.y + q.y) / 2 + ny * (channelWidth / 2)
    const at = (s: number, t: number): PlanVertex => ({ x: mx + tx * hl * s + nx * hw * t, y: my + ty * hl * s + ny * hw * t })
    const probes = [at(-1, -1), at(0, -1), at(1, -1), at(1, 0), at(1, 1), at(0, 1), at(-1, 1), at(-1, 0)]
    const ok = probes.every(
      (pt) =>
        pointInPoly(pt, backerOuter) &&
        minEdgeDistance(pt, backerOuter) > 0.2 &&
        !pointInPoly(pt, sight) &&
        minEdgeDistance(pt, sight) > 0.3,
    )
    if (ok) return ensureCcw([at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)])
  }
  return null
}

/**
 * Resolve every size that depends on the lithophane: rabbet steps, pocket
 * walls, and the outline of each part that goes into the frame.
 */
export function resolveAssembly(input: AssemblyInput): Assembly {
  const notes: string[] = []
  const sight = ensureCcw(removeDegen(input.sight))
  const pack = ensureCcw(decimateClosed(removeDegen(input.pack), 2048))
  const tol = input.stack.tol
  const levels = stackLevels(input.stack, input.lithoThickness)
  const rw = round2(Math.max(0.1, input.border + tol.printedGap))
  const cw = round2(levels.channelWidth)
  const rd = round2(levels.rabbetDepth)

  let mouldingWidth = input.frame.mouldingWidth
  const needW = rw + cw + MIN_WALL_OUTSIDE_POCKET_MM
  if (mouldingWidth < needW) {
    mouldingWidth = round2(needW)
    notes.push(`Moulding width raised to ${mouldingWidth} mm to fit the stack.`)
  }
  let mouldingHeight = input.frame.mouldingHeight
  const needH = rd + MIN_FRONT_LIP_MM
  if (mouldingHeight < needH) {
    mouldingHeight = round2(needH)
    notes.push(`Moulding height raised to ${mouldingHeight} mm to fit the stack.`)
  }

  const params: FrameParams = {
    ...input.frame,
    mouldingWidth,
    mouldingHeight,
    rabbetWidth: rw,
    rabbetDepth: rd,
    rabbetStack: { ...input.frame.rabbetStack, enabled: false },
    fitClearance: tol.printedGap,
    channel: cw > 1e-6 && levels.channelDepth > 1e-6 ? { width: cw, depth: round2(levels.channelDepth) } : null,
  }

  const corners = params.shape === 'imported' ? asPolygonCorners(sight) : null
  const mitered = !!corners
  const hasChannel = !!params.channel
  const dPocket = tol.printedGap
  const dChannel = tol.printedGap + cw
  const dSheet = Math.max(0, tol.printedGap - tol.acrylicGap)
  const dBacker = tol.printedGap + (hasChannel ? cw : 0) - tol.backerGap
  const wantSheet = input.stack.glass.on || input.stack.panel.on
  const wantBacker = input.stack.backer.on && !!levels.backer

  let pocket: PlanVertex[]
  let channelRing: PlanVertex[] | null = null
  let backerOuter: PlanVertex[] | null = null
  let sheet: PlanVertex[] | null = null
  const miterWall = (d: number): PlanVertex[] | null => (corners ? offsetLoopMiter(corners, input.border + d) : null)
  const mp = miterWall(dPocket)
  const mc = hasChannel ? miterWall(dChannel) : null
  const mb = wantBacker ? miterWall(dBacker) : null
  if (mp && (!hasChannel || mc) && (!wantBacker || mb)) {
    pocket = ensureCcw(mp)
    channelRing = mc ? ensureCcw(mc) : null
    backerOuter = mb ? ensureCcw(mb) : null
    if (wantSheet) sheet = ensureCcw(growLoop(pack, dSheet))
  } else {
    const deltas = [dPocket]
    if (hasChannel) deltas.push(dChannel)
    if (wantBacker) deltas.push(dBacker)
    if (wantSheet) deltas.push(dSheet)
    const rings = growLoopMany(pack, deltas)
    pocket = ensureCcw(rings.get(dPocket) ?? pack)
    channelRing = hasChannel ? ensureCcw(rings.get(dChannel) ?? pocket) : null
    backerOuter = wantBacker ? ensureCcw(rings.get(dBacker) ?? pocket) : null
    sheet = wantSheet ? ensureCcw(rings.get(dSheet) ?? pack) : null
  }
  const tidy = (loop: PlanVertex[]): PlanVertex[] => (loop.length > 600 ? ensureCcw(simplifyClosed(loop, 0.01)) : loop)
  pocket = tidy(pocket)
  if (channelRing) channelRing = tidy(channelRing)
  if (backerOuter) backerOuter = tidy(backerOuter)
  if (sheet) sheet = tidy(sheet)
  const glass = input.stack.glass.on ? sheet : null
  const panel = input.stack.panel.on ? sheet : null

  let backer: BackerShape | null = null
  if (wantBacker && backerOuter && levels.backer) {
    const slot = hasChannel ? wireSlot(pocket, backerOuter, sight, cw, input.stack.led.wireSide) : null
    if (hasChannel && !slot) notes.push('No room for a wire slot in the backer; drill a hole for the LED wires.')
    backer = {
      outer: backerOuter,
      plinth: levels.plinth ? sight : null,
      slot,
      thickness: levels.backer[1],
      plinthHeight: levels.plinth ? levels.plinth[1] - levels.plinth[0] : 0,
    }
  }
  if (input.stack.panel.on && !input.stack.backer.on) {
    notes.push('Without a backer nothing holds the light panel against the lithophane.')
  }

  return {
    params,
    levels,
    sight,
    pack,
    mitered,
    pocket,
    channelRing,
    glass,
    panel,
    backer,
    ledLength: params.channel ? perimeter(pocket) : 0,
    notes,
  }
}

export function buildAssemblyFrame(a: Assembly): Mesh {
  return buildFrame(a.params, a.sight, a.mitered ? null : a.pocket, a.mitered ? null : a.channelRing)
}

function v3(p: PlanVertex, z: number): Vec3 {
  return { x: p.x, y: p.y, z }
}

function capTriangles(outer: PlanVertex[], holes: PlanVertex[][], z: number, up: boolean, out: Triangle[]): void {
  const pts: PlanVertex[] = [...outer]
  const holeIdx: number[] = []
  for (const h of holes) {
    holeIdx.push(pts.length)
    pts.push(...h)
  }
  const flat: number[] = []
  for (const p of pts) flat.push(p.x, p.y)
  const idx = earcut(flat, holeIdx.length ? holeIdx : undefined, 2)
  for (let i = 0; i < idx.length; i += 3) {
    const a = pts[idx[i]!]!
    const b = pts[idx[i + 1]!]!
    const c = pts[idx[i + 2]!]!
    const ccw = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 0
    if (ccw === up) out.push({ a: v3(a, z), b: v3(b, z), c: v3(c, z) })
    else out.push({ a: v3(a, z), b: v3(c, z), c: v3(b, z) })
  }
}

/** Vertical wall around a CCW loop. `outward` false makes the wall of a hole. */
function wallTriangles(loop: PlanVertex[], z0: number, z1: number, outward: boolean, out: Triangle[]): void {
  const n = loop.length
  for (let i = 0; i < n; i++) {
    const p = loop[i]!
    const q = loop[(i + 1) % n]!
    if (outward) {
      out.push({ a: v3(p, z0), b: v3(q, z0), c: v3(q, z1) })
      out.push({ a: v3(p, z0), b: v3(q, z1), c: v3(p, z1) })
    } else {
      out.push({ a: v3(p, z0), b: v3(q, z1), c: v3(q, z0) })
      out.push({ a: v3(p, z0), b: v3(p, z1), c: v3(q, z1) })
    }
  }
}

/**
 * CCW loop ready for meshing: simplified to 0.01 mm and with no exactly
 * collinear vertices, so the cap triangulation keeps every wall vertex.
 */
function ccw(loopIn: PlanVertex[]): PlanVertex[] {
  let loop = simplifyClosed(loopIn, 0.01)
  for (let pass = 0; pass < 4; pass++) {
    const n = loop.length
    const kept = loop.filter((p, i) => {
      const a = loop[(i - 1 + n) % n]!
      const b = loop[(i + 1) % n]!
      return Math.abs((p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x)) > 1e-9
    })
    if (kept.length === n || kept.length < 3) break
    loop = kept
  }
  return signedArea(loop) < 0 ? [...loop].reverse() : loop
}

/** Solid prism of a loop with optional through holes. */
export function prismMesh(outerIn: PlanVertex[], holesIn: PlanVertex[][], z0: number, z1: number): Mesh {
  const outer = ccw(outerIn)
  const holes = holesIn.map((h) => ccw(h))
  const t: Triangle[] = []
  capTriangles(outer, holes, z0, false, t)
  capTriangles(outer, holes, z1, true, t)
  wallTriangles(outer, z0, z1, true, t)
  for (const h of holes) wallTriangles(h, z0, z1, false, t)
  return { triangles: t }
}

/** Backer plate, with a raised plinth that presses the light panel forward and a wire slot. */
export function buildBackerMesh(b: BackerShape): Mesh {
  const outer = ccw(b.outer)
  const slot = b.slot ? [ccw(b.slot)] : []
  if (!b.plinth || b.plinthHeight <= 1e-6) return prismMesh(outer, slot, 0, b.thickness)
  const plinth = ccw(b.plinth)
  const t: Triangle[] = []
  const zt = b.thickness
  const zp = b.thickness + b.plinthHeight
  capTriangles(outer, slot, 0, false, t)
  wallTriangles(outer, 0, zt, true, t)
  for (const h of slot) wallTriangles(h, 0, zt, false, t)
  capTriangles(outer, [...slot, plinth], zt, true, t)
  wallTriangles(plinth, zt, zp, true, t)
  capTriangles(plinth, [], zp, true, t)
  return { triangles: t }
}

export function loopSize(loop: PlanVertex[]): { width: number; height: number } {
  const b = loopBounds(loop)
  return { width: b.maxX - b.minX, height: b.maxY - b.minY }
}
