import { offsetLoop } from '../frame/geom/offset.ts'
import { loopBounds, pointInPoly } from '../frame/geom/plan.ts'
import type { PlanVertex } from '../frame/geom/types.ts'

export type ScorePattern = 'grid' | 'diagonal' | 'dots'

export interface ScoreSettings {
  /** Distance between score lines (mm). */
  spacing: number
  pattern: ScorePattern
  /** Unscored band inside the cut edge (mm). */
  margin: number
  /** Closer lines toward the centre, wider near the lit edge. */
  gradient: boolean
}

export const DEFAULT_SCORE: ScoreSettings = { spacing: 2, pattern: 'grid', margin: 1.5, gradient: false }

export interface ScoreResult {
  /** x1, y1, x2, y2 per segment (mm). */
  segments: Float32Array
  /** x, y per dot (mm). */
  dots: Float32Array
  dotRadius: number
  lineCount: number
  totalLength: number
}

function rotate(p: PlanVertex, c: number, s: number): PlanVertex {
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c }
}

/** Offsets of the scan lines, symmetric about the centre. */
function linePositions(half: number, spacing: number, gradient: boolean): number[] {
  const out: number[] = [0]
  let pos = 0
  for (let guard = 0; guard < 100000; guard++) {
    const t = half > 1e-9 ? Math.min(1, pos / half) : 0
    const step = gradient ? spacing * (0.75 + 0.9 * t) : spacing
    pos += step
    if (pos > half) break
    out.push(pos, -pos)
  }
  return out.sort((a, b) => a - b)
}

function scanLines(region: PlanVertex[], angle: number, s: ScoreSettings, out: number[]): { count: number; length: number } {
  const c = Math.cos(-angle)
  const sn = Math.sin(-angle)
  const rot = region.map((p) => rotate(p, c, sn))
  const b = loopBounds(rot)
  const cy = (b.minY + b.maxY) / 2
  const half = (b.maxY - b.minY) / 2
  const cb = Math.cos(angle)
  const sb = Math.sin(angle)
  let count = 0
  let length = 0
  const n = rot.length
  for (const off of linePositions(half, s.spacing, s.gradient)) {
    const y = cy + off
    const xs: number[] = []
    for (let i = 0; i < n; i++) {
      const p = rot[i]!
      const q = rot[(i + 1) % n]!
      if (p.y <= y === q.y <= y) continue
      xs.push(p.x + ((y - p.y) / (q.y - p.y)) * (q.x - p.x))
    }
    xs.sort((a, b2) => a - b2)
    let any = false
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const x0 = xs[i]!
      const x1 = xs[i + 1]!
      if (x1 - x0 < 0.2) continue
      const a = rotate({ x: x0, y }, cb, sb)
      const e = rotate({ x: x1, y }, cb, sb)
      out.push(a.x, a.y, e.x, e.y)
      length += x1 - x0
      any = true
    }
    if (any) count++
  }
  return { count, length }
}

/** Region that may be scored: the cut outline pulled in by the margin. */
export function scoreRegion(outline: PlanVertex[], margin: number): PlanVertex[] {
  if (!(margin > 1e-6)) return outline
  const inset = offsetLoop(outline, -margin, {
    maxGrid: 2048,
    cellSize: Math.max(margin / 12, 0.05),
    smoothRouted: false,
    smoothIters: 2,
  })
  return inset && inset.length >= 3 ? inset : outline
}

export function buildScore(outline: PlanVertex[], settings: ScoreSettings): ScoreResult {
  const s: ScoreSettings = { ...settings, spacing: Math.max(0.2, settings.spacing) }
  const region = scoreRegion(outline, Math.max(0, s.margin))
  const seg: number[] = []
  const dots: number[] = []
  let lineCount = 0
  let totalLength = 0
  if (s.pattern === 'dots') {
    const b = loopBounds(region)
    const cx = (b.minX + b.maxX) / 2
    const cy = (b.minY + b.maxY) / 2
    const xs = linePositions((b.maxX - b.minX) / 2, s.spacing, s.gradient)
    const ys = linePositions((b.maxY - b.minY) / 2, s.spacing, s.gradient)
    for (const dy of ys) {
      for (const dx of xs) {
        const p = { x: cx + dx, y: cy + dy }
        if (pointInPoly(p, region)) dots.push(p.x, p.y)
      }
    }
    lineCount = dots.length / 2
    totalLength = lineCount * 2 * Math.PI * 0.25
  } else {
    const angles = s.pattern === 'diagonal' ? [Math.PI / 4, (3 * Math.PI) / 4] : [0, Math.PI / 2]
    for (const a of angles) {
      const r = scanLines(region, a, s, seg)
      lineCount += r.count
      totalLength += r.length
    }
  }
  return {
    segments: new Float32Array(seg),
    dots: new Float32Array(dots),
    dotRadius: 0.25,
    lineCount,
    totalLength,
  }
}
